import path from 'path';
import fs from 'fs';
import { AsyncLocalStorage } from 'async_hooks';

import { CreateLogger } from '../Logger';
import { DB_PENDING_OPERATION_TIMEOUT_MS } from '../Config/constants';
import { Manager as AppDataManager } from '../AppData';
import type { ShowFileInfo } from '@showtrak/protocol';
import type {
  CompactOptions,
  DBManager,
  DBResult,
  DefaultRow,
  RunOptions,
  RunResult,
  SqliteConnection,
  TxRun,
} from './types';
import {
  BringBack,
  DropAside,
  MakeWritable,
  ReadShowFileInfo,
  RecoverAside,
  RenameWithRetry,
  SetAside,
  SyncDirectory,
  SyncFile,
  ValidateDatabaseFile,
  WithIncomingCopy,
} from './show-file';
import { ApplySchema, ConfigureConnection } from './schema-init';

const Logger = CreateLogger('DB');

import { Database as SqliteDatabase, verbose as EnableSqliteVerboseMode } from 'sqlite3';
// Verbose mode adds long stack traces to every query at a measurable cost;
// opt in via env when debugging instead of paying for it in production.
if (process.env.SHOWTRAK_SQLITE_VERBOSE === '1') EnableSqliteVerboseMode();
// Note: On macOS/ARM64, ensure prebuilt sqlite3 is available or rebuild during packaging.

const DatabasePath = AppDataManager.GetStorageDirectory();
const DatabaseFileName = 'DB.sqlite';

const dbPath = path.join(DatabasePath, DatabaseFileName);

// The live connection is mutable so a .ShowTrak file can be swapped in at
// runtime (Open) by closing the connection, replacing the file on disk, and
// reconnecting. Consumers always read `DB` at call time via the wrappers below.
let DB: SqliteConnection | null = null;
let schemaInitialized = false;
let schemaInitializationPromise: Promise<void> | null = null;
let readyPromise: Promise<void> | null = null;
// True from the start of OpenConnection until readyPromise settles.
let connectionOpening = false;
// The last OpenConnection could not open the file at all.
let connectionFailed = false;
// The last OpenConnection could not create the tables.
let schemaError: unknown = null;
let hasUnsavedChanges = false;
// Bumped by every write that marks the show unsaved. A snapshot records it once
// VACUUM INTO has finished, so MarkClean after a save can tell whether a write
// landed while the snapshot was being moved into place and so is not in it.
let dirtyGeneration = 0;
let snapshotGeneration: number | null = null;
let isShuttingDown = false;
// True while a connection swap holds the exclusive section, so the schema
// migrations it triggers open their transactions without queueing for it.
let swapHoldsExclusive = false;
let shutdownPromise: Promise<void> | null = null;
let pendingOperations = 0;
let pendingDrainResolvers: Array<() => void> = [];

// ---- Transaction serialisation ----------------------------------------------
// There is one shared sqlite3 connection, and a transaction belongs to the
// connection, not to whoever issued BEGIN. Left unguarded, two overlapping
// transactions collide on BEGIN, and any unrelated statement issued while one
// is open silently joins it (and is thrown away if it rolls back). So:
//  - exclusive sections (transactions, plus the connection swaps in
//    ReplaceWithFile/ResetToEmpty) queue on `exclusiveChain` and run one at a time;
//  - while a transaction is open, statements from outside it wait until it
//    finishes, and the transaction lets already-issued outside statements drain
//    before its BEGIN so none of them can land inside it;
//  - statements issued from inside the transaction go straight through (via
//    its `run`, or a direct Manager.Run/Get/All made within `fn` (recognised
//    through AsyncLocalStorage)), so `fn` can never deadlock on its own gate.
interface OpenTransactionState {
  Done: Promise<void>;
}
const TransactionContext = new AsyncLocalStorage<OpenTransactionState>();
let exclusiveChain: Promise<void> = Promise.resolve();
let openTransaction: OpenTransactionState | null = null;
let outsideOperations = 0;
let outsideDrainResolvers: Array<() => void> = [];

// Methods are assigned below in definition order; the assertion is safe because
// every member is populated at module scope before the module exports.
const Manager = {} as DBManager;

// Consumed by the repository factories in ./repositories/* (they receive the
// DB manager as an argument rather than importing it, so test DB mocks
// injected into managers propagate through them unchanged).
export type { CompactOptions, DBManager, DBResult, RunOptions, ShowFileInfo, TxRun };

function ResolvePendingDrainWaiters(): void {
  if (pendingOperations !== 0) return;
  const Waiters = pendingDrainResolvers;
  pendingDrainResolvers = [];
  for (const Resolve of Waiters) {
    try {
      Resolve();
    } catch {
      /* intentional: one drain waiter's callback must not block resolving the rest */
    }
  }
}

// InTx marks a statement belonging to the open transaction. Once shutdown has
// begun only those are still accepted, so a transaction already under way can
// COMMIT or ROLLBACK instead of being cut off half-way.
function BeginOperation(InTx = false): boolean {
  if (!DB) return false;
  if (isShuttingDown && !InTx) return false;
  pendingOperations += 1;
  if (!InTx) outsideOperations += 1;
  return true;
}

function EndOperation(InTx = false): void {
  pendingOperations = Math.max(0, pendingOperations - 1);
  if (!InTx) {
    outsideOperations = Math.max(0, outsideOperations - 1);
    if (outsideOperations === 0) {
      const Waiters = outsideDrainResolvers;
      outsideDrainResolvers = [];
      for (const Resolve of Waiters) Resolve();
    }
  }
  ResolvePendingDrainWaiters();
}

function InsideOpenTransaction(): boolean {
  return openTransaction !== null && TransactionContext.getStore() === openTransaction;
}

// Queue behind every earlier exclusive section. Resolves with the release
// function once this caller is at the front; it must always be called.
async function AcquireExclusive(): Promise<() => void> {
  const Previous = exclusiveChain;
  let Release!: () => void;
  exclusiveChain = new Promise<void>((resolve) => {
    Release = resolve;
  });
  await Previous;
  return Release;
}

// Hold an outside statement while a transaction it is not part of is open.
// Loops because the next queued transaction may open as soon as this one ends.
async function WaitForOpenTransaction(): Promise<void> {
  while (openTransaction && !InsideOpenTransaction()) {
    await openTransaction.Done;
  }
}

// Resolve once every outside statement already handed to sqlite has finished.
function WaitForOutsideOperations(): Promise<void> {
  if (outsideOperations === 0) return Promise.resolve();
  return new Promise((resolve) => outsideDrainResolvers.push(resolve));
}

// Resolve when `Pending` does, or after TimeoutMs (logging what was abandoned).
function WaitWithTimeout(Pending: Promise<void>, TimeoutMs: number, Label: string): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      Logger.warn(`Timed out waiting for ${Label} to finish during shutdown`);
      resolve();
    }, TimeoutMs);
    void Pending.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function WaitForPendingOperations(TimeoutMs = DB_PENDING_OPERATION_TIMEOUT_MS): Promise<void> {
  if (pendingOperations === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      Logger.warn(
        `Timed out waiting for ${pendingOperations} SQLite operation(s) to finish during shutdown`
      );
      done();
    }, TimeoutMs);
    pendingDrainResolvers.push(done);
  });
}

function CloseLiveConnection(): Promise<void> {
  if (!DB) return Promise.resolve();
  const Connection = DB;
  DB = null;
  return new Promise((resolve, reject) => {
    Connection.close((err: Error | null) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function ShouldMarkAsUnsaved(Query: unknown): boolean {
  return /^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(String(Query || '').trim());
}

// markDirty: false; a migration is schema maintenance, never a user edit,
// so applying one must not leave a freshly opened workspace looking unsaved.
function InMigrationTransaction<T>(fn: (run: TxRun) => Promise<T>): Promise<DBResult<T>> {
  return swapHoldsExclusive
    ? RunHeldTransaction(fn, false)
    : Manager.WithTransaction(fn, { markDirty: false });
}

function MarkSchemaInitialized(): void {
  schemaInitialized = true;
}

// Create tables idempotently using schema.js definitions
Manager.InitializeSchema = async (): Promise<void> => {
  if (schemaInitialized) return;
  if (schemaInitializationPromise) return schemaInitializationPromise;

  schemaInitializationPromise = ApplySchema(
    Manager,
    InMigrationTransaction,
    MarkSchemaInitialized
  ).then((Err) => {
    schemaError = Err;
  });

  return schemaInitializationPromise;
};

// Open (or reopen) the SQLite connection and ensure the schema exists before
// the returned promise resolves. Resets the schema-init state so migrations are
// re-applied against whatever file is now on disk (e.g. a just-opened .ShowTrak).
// Deliberately leaves isShuttingDown alone: a connection swap that was already
// under way when shutdown began must not re-open the gate shutdown just closed.
function OpenConnection(): Promise<void> {
  schemaInitialized = false;
  schemaInitializationPromise = null;
  hasUnsavedChanges = false;
  connectionOpening = true;
  connectionFailed = false;
  schemaError = null;
  MakeWritable(dbPath);
  readyPromise = new Promise((resolve, reject) => {
    DB = new SqliteDatabase(dbPath, async (err: Error | null) => {
      if (err) {
        Logger.error('Failed to connect to database:', err);
        connectionOpening = false;
        connectionFailed = true;
        return reject(err);
      }
      Logger.success('Connected to SQLite database.');
      try {
        await ConfigureConnection(Manager);
        await Manager.InitializeSchema();
        resolve();
      } catch (schemaError) {
        Logger.databaseError('Schema initialization failed:', schemaError);
        reject(schemaError);
      } finally {
        connectionOpening = false;
      }
    });
  });
  return readyPromise;
}

Manager.Ready = async (): Promise<void> => {
  await readyPromise;
};

// Raw statement executors. InTx is true for statements that belong to the open
// transaction; the public wrappers below decide that and apply the gate. Once
// shutdown has begun an outside statement skips the wait and is refused at
// once by BeginOperation rather than queueing behind a transaction.
function ExecGet<T>(Query: string, Params: unknown, InTx: boolean): Promise<DBResult<T>> {
  return new Promise((resolve) => {
    if (!BeginOperation(InTx) || !DB) {
      return resolve([new Error('Database is closing'), null]);
    }
    DB.get(Query, Params, (err, row) => {
      EndOperation(InTx);
      if (err) {
        Logger.databaseError('Error fetching data:', err);
        return resolve([err, null]);
      }
      resolve([null, row as T]);
    });
  });
}

function ExecAll<T>(Query: string, Params: unknown, InTx: boolean): Promise<DBResult<T[]>> {
  return new Promise((resolve) => {
    if (!BeginOperation(InTx) || !DB) {
      return resolve([new Error('Database is closing'), null]);
    }
    DB.all(Query, Params, (err, rows) => {
      EndOperation(InTx);
      if (err) {
        Logger.databaseError('Error fetching data:', err);
        return resolve([err, null]);
      }
      resolve([null, rows as T[]]);
    });
  });
}

function ExecRun(
  Query: string,
  Params: unknown,
  markDirty: boolean,
  InTx: boolean
): Promise<DBResult<RunResult>> {
  return new Promise((resolve) => {
    if (!BeginOperation(InTx) || !DB) {
      return resolve([new Error('Database is closing'), null]);
    }
    DB.run(Query, Params, function (this: RunResult, err: Error | null) {
      if (err) {
        Logger.databaseError('Error running query:', err);
        EndOperation(InTx);
        return resolve([err, null]);
      }
      if (markDirty && ShouldMarkAsUnsaved(Query)) {
        hasUnsavedChanges = true;
        dirtyGeneration++;
      }
      EndOperation(InTx);
      resolve([null, this]);
    });
  });
}

// Wrapper returning [err, row] for single-row queries. Callers pass the row
// type (repositories use ./rows); see DefaultRow.
Manager.Get = async <T = DefaultRow>(Query: string, Params?: unknown): Promise<DBResult<T>> => {
  const InTx = InsideOpenTransaction();
  if (!InTx && openTransaction && !isShuttingDown) await WaitForOpenTransaction();
  return ExecGet<T>(Query, Params, InTx);
};

// Wrapper returning [err, rows] for multi-row queries
Manager.All = async <T = DefaultRow>(Query: string, Params?: unknown): Promise<DBResult<T[]>> => {
  const InTx = InsideOpenTransaction();
  if (!InTx && openTransaction && !isShuttingDown) await WaitForOpenTransaction();
  return ExecAll<T>(Query, Params, InTx);
};

// Wrapper returning [err, stmt] for INSERT/UPDATE/DELETE/DDL
Manager.Run = async (
  Query: string,
  Params?: unknown,
  { markDirty = true }: RunOptions = {}
): Promise<DBResult<RunResult>> => {
  const InTx = InsideOpenTransaction();
  if (!InTx && openTransaction && !isShuttingDown) await WaitForOpenTransaction();
  return ExecRun(Query, Params, markDirty, InTx);
};

// Run a series of statements atomically. `fn` receives a `run` bound to the
// transaction's dirty-tracking options; any throw (or returned [Err, ...]
// surfaced as a throw by the caller) rolls the transaction back. Transactions
// are serialised (see "Transaction serialisation" above): this waits its turn,
// and outside statements wait for it.
Manager.WithTransaction = async <T>(
  fn: (run: TxRun) => Promise<T>,
  { markDirty = true }: RunOptions = {}
): Promise<DBResult<T>> => {
  // SQLite has no nested BEGIN, and queueing behind ourselves would deadlock,
  // so a nested call fails fast exactly as a nested BEGIN always did.
  if (InsideOpenTransaction()) {
    return [new Error('Cannot start a transaction inside another transaction'), null];
  }
  const Release = await AcquireExclusive();
  try {
    if (isShuttingDown || !DB) return [new Error('Database is closing'), null];
    return await RunHeldTransaction(fn, markDirty);
  } finally {
    Release();
  }
};

// The body of WithTransaction, for a caller that already holds the exclusive
// section. Opening a connection inside a file swap is the case that needs it:
// the swap owns the section, so queueing for it again would wait on itself.
async function RunHeldTransaction<T>(
  fn: (run: TxRun) => Promise<T>,
  markDirty: boolean
): Promise<DBResult<T>> {
  let Finish!: () => void;
  const State: OpenTransactionState = {
    Done: new Promise<void>((resolve) => {
      Finish = resolve;
    }),
  };
  openTransaction = State;
  // `run` only bypasses the gate while this transaction is the open one; a
  // reference kept past the end behaves like any other outside write.
  const run: TxRun = (Query, Params) =>
    openTransaction === State
      ? ExecRun(Query, Params, markDirty, true)
      : Manager.Run(Query, Params, { markDirty });
  try {
    await WaitForOutsideOperations();
    return await TransactionContext.run(State, async (): Promise<DBResult<T>> => {
      const [beginErr] = await run('BEGIN IMMEDIATE TRANSACTION');
      if (beginErr) return [beginErr, null];
      try {
        const value = await fn(run);
        const [commitErr] = await run('COMMIT');
        if (commitErr) throw commitErr;
        return [null, value];
      } catch (err) {
        await run('ROLLBACK');
        return [err instanceof Error ? err : new Error(String(err)), null];
      }
    });
  } finally {
    openTransaction = null;
    Finish();
  }
}

Manager.Shutdown = async (Options: { TimeoutMs?: number } = {}): Promise<void> => {
  const TimeoutMs = Number(Options.TimeoutMs) || DB_PENDING_OPERATION_TIMEOUT_MS;
  if (shutdownPromise) return shutdownPromise;

  shutdownPromise = (async () => {
    // A quit can arrive while the database is still being opened (Quit at the
    // port prompt does: on macOS that prompt holds up everything else). Let it
    // finish, or every table and migration still to come would be refused.
    if (connectionOpening && readyPromise) {
      await WaitWithTimeout(
        readyPromise.catch(() => undefined),
        TimeoutMs,
        'the database to open'
      );
    }
    isShuttingDown = true;
    // sqlite3 never answers on a connection that did not open, not even to
    // close it, so there is nothing to wait for.
    if (connectionFailed) {
      DB = null;
      return;
    }
    // Never close mid-transaction: let an open transaction COMMIT or ROLLBACK,
    // and an in-progress connection swap finish, first. Transactions still
    // queued behind them see isShuttingDown when they reach the front and bail.
    await WaitWithTimeout(
      AcquireExclusive().then((Release) => Release()),
      TimeoutMs,
      'an open transaction'
    );
    await WaitForPendingOperations(TimeoutMs);
    // Let SQLite refresh the planner statistics this session's queries showed
    // were missing or stale (the documented "run before closing" call; on a
    // small database it does nothing measurable). Best-effort: a failure here
    // must never stand in the way of closing, and it is skipped when a
    // transaction outlived the wait above rather than run inside it.
    if (DB && !openTransaction) {
      const [OptimizeErr] = await ExecRun('PRAGMA optimize', undefined, false, true);
      if (OptimizeErr) Logger.warn('PRAGMA optimize failed during shutdown', OptimizeErr);
    }
    try {
      await CloseLiveConnection();
      Logger.log('SQLite connection closed cleanly');
    } catch (err) {
      Logger.databaseError('Failed to close SQLite connection during shutdown:', err);
      throw err;
    }
  })();

  return shutdownPromise;
};

Manager.RunWithoutDirtyTracking = async (
  Query: string,
  Params?: unknown
): Promise<DBResult<RunResult>> => {
  return Manager.Run(Query, Params, { markDirty: false });
};

Manager.HasUnsavedChanges = async (): Promise<boolean> => hasUnsavedChanges;

// After a save this keeps the show unsaved when a write arrived after the
// snapshot was taken (the rename into place yields, for up to ~1.5 s while a
// busy file is retried on Windows); otherwise that edit would be in neither the
// show file nor any later autosave.
Manager.MarkClean = (): void => {
  hasUnsavedChanges = snapshotGeneration !== null && dirtyGeneration !== snapshotGeneration;
  snapshotGeneration = null;
};

// Write a consistent, compacted snapshot of the entire database to TargetPath.
// Used by "Save As" to produce a portable .ShowTrak file. VACUUM INTO requires
// the destination to not already exist.
Manager.SnapshotTo = async (TargetPath: string): Promise<DBResult<string>> => {
  // VACUUM INTO requires its destination to not already exist, so we cannot
  // point it directly at an existing TargetPath. Rather than unlink() the
  // existing file first (which fails with EPERM under a dev/unpackaged run,
  // where the process lacks the installed app's entitlement to delete a file
  // the OS tags with another provenance), we VACUUM into a fresh temp file in
  // the same directory and rename() it over the target. rename() replaces the
  // file in place using the write grant the save dialog already provided and
  // never needs a separate delete permission on the existing file. Keeping the
  // temp file in the same directory ensures the rename is atomic (same volume).
  let TempPath: string | null = null;
  try {
    const Dir = path.dirname(TargetPath);
    if (!fs.existsSync(Dir)) fs.mkdirSync(Dir, { recursive: true });
    TempPath = path.join(Dir, `.${path.basename(TargetPath)}.snapshot-${process.pid}.tmp`);
    if (fs.existsSync(TempPath)) fs.unlinkSync(TempPath);
    // VACUUM INTO does not accept bound parameters on all SQLite builds, so the
    // path is inlined as a quoted string literal with single quotes escaped.
    const Escaped = TempPath.replace(/'/g, "''");
    snapshotGeneration = null;
    const [Err] = await Manager.Run(`VACUUM INTO '${Escaped}'`);
    if (Err) return [Err, null];
    const Generation = dirtyGeneration;
    await SyncFile(TempPath);
    await RenameWithRetry(TempPath, TargetPath);
    TempPath = null;
    await SyncDirectory(Dir);
    snapshotGeneration = Generation;
    return [null, TargetPath];
  } catch (err) {
    Logger.databaseError('Failed to snapshot database:', err);
    return [err, null];
  } finally {
    if (TempPath) {
      try {
        if (fs.existsSync(TempPath)) fs.unlinkSync(TempPath);
      } catch (cleanupErr) {
        Logger.databaseError('Failed to remove temp snapshot file:', cleanupErr);
      }
    }
  }
};

// Replace the live working database with SourcePath: validate it, close the
// current connection, swap the file (clearing any stale sidecar journals), then
// reconnect and re-run schema migrations. Used by "Open".
// Run a connection swap as an exclusive section: it waits for any open or
// queued transaction to finish first (closing the connection mid-transaction
// would silently discard it), and no transaction can open against the
// half-swapped connection. Refused once shutdown has begun.
async function WithExclusiveConnection(
  Swap: () => Promise<DBResult<string>>
): Promise<DBResult<string>> {
  if (InsideOpenTransaction()) {
    return [new Error('Cannot replace the database from inside a transaction'), null];
  }
  const Release = await AcquireExclusive();
  swapHoldsExclusive = true;
  try {
    if (isShuttingDown) return [new Error('Database is closing'), null];
    return await Swap();
  } finally {
    swapHoldsExclusive = false;
    Release();
  }
}

Manager.ReplaceWithFile = async (SourcePath: string): Promise<DBResult<string>> => {
  const [ValidationErr] = await ValidateDatabaseFile(SourcePath);
  if (ValidationErr) return [ValidationErr, null];
  return WithIncomingCopy(SourcePath, dbPath, (Incoming) =>
    WithExclusiveConnection(() =>
      ReopenAfter(() => RenameWithRetry(Incoming, dbPath), 'Failed to swap database file:')
    )
  );
};

Manager.ReadFileInfo = ReadShowFileInfo;

// Close the connection, put another database file in place of the working one
// (moved aside first), then reconnect. When any of it fails, the last step
// included, it goes back to the database that was open and reports the error,
// logged with the message for the step that failed.
async function ReopenAfter(
  ChangeFile: () => void | Promise<void>,
  ChangeFailedMessage: string
): Promise<DBResult<string>> {
  // Going back to the open show does not save what was unsaved in it.
  const WasUnsaved = hasUnsavedChanges;
  const Reconnect = async () => {
    await OpenConnection().catch(() => {});
    hasUnsavedChanges = WasUnsaved;
  };
  try {
    await CloseLiveConnection();
  } catch (err) {
    Logger.databaseError('Failed to close database before changing it:', err);
    // Reconnect to the existing file so the app is not left without a DB.
    await Reconnect();
    return [err, null];
  }

  let Changed = false;
  try {
    await SetAside(dbPath);
    await ChangeFile();
    Changed = true;
    await OpenConnection();
    if (schemaError) throw schemaError;
    DropAside(dbPath);
    return [null, dbPath];
  } catch (err) {
    Logger.databaseError(
      Changed ? 'Failed to open the new database, going back:' : ChangeFailedMessage,
      err
    );
    // sqlite3 never answers on a connection that did not open, not even to close it.
    if (connectionFailed) DB = null;
    await CloseLiveConnection().catch(() => {});
    await BringBack(dbPath).catch((BackErr: unknown) =>
      Logger.databaseError('Failed to bring back the working database:', BackErr)
    );
    await Reconnect();
    return [err, null];
  }
}

// Reset the working database to an empty state: close the connection, take the
// database file and any sidecars away, then reconnect (which recreates the
// schema fresh). Used by "New".
Manager.ResetToEmpty = async (): Promise<DBResult<string>> => {
  // Moved aside by ReopenAfter: nothing left there is a clean, empty database.
  return WithExclusiveConnection(() =>
    ReopenAfter(() => {}, 'Failed to move the database file away during reset:')
  );
};

// Run one statement with the connection to itself. It queues behind open and
// queued transactions like one, holds statements from outside until it ends,
// and lets those already handed to sqlite finish first: SQLite refuses VACUUM
// while any other statement is in progress on the connection.
async function RunAlone(Query: string): Promise<DBResult<RunResult>> {
  if (InsideOpenTransaction()) {
    return [new Error('Cannot run this statement inside a transaction'), null];
  }
  const Release = await AcquireExclusive();
  let Finish!: () => void;
  const State: OpenTransactionState = {
    Done: new Promise<void>((resolve) => {
      Finish = resolve;
    }),
  };
  try {
    if (isShuttingDown || !DB) return [new Error('Database is closing'), null];
    openTransaction = State;
    await WaitForOutsideOperations();
    return await ExecRun(Query, undefined, false, true);
  } finally {
    if (openTransaction === State) openTransaction = null;
    Finish();
    Release();
  }
}

// Give back the space a long session leaves free in the working database.
//
// Deleted rows (alert history retention, mostly) leave free pages SQLite keeps
// for reuse rather than returning, so a working database that once held a big
// history stays that size: one was 25 MB with 98% of its pages free. Saved show
// files are unaffected (VACUUM INTO writes them compacted), but every open,
// checkpoint and backup of the working file pays for the dead space. VACUUM
// rewrites it at the size of its live data. It is only run when most of the file
// is free, which also keeps it cheap: the cost is the live data, not the file.
//
// Resolves [null, true] when it compacted, [null, false] when there was nothing
// worth doing. The working file is not the show, so this never marks it unsaved.
Manager.CompactIfFragmented = async ({
  MinFreeRatio = 0.5,
  MinFreeBytes = 4 * 1024 * 1024,
}: CompactOptions = {}): Promise<DBResult<boolean>> => {
  const [StatsErr, Stats] = await Manager.Get<{
    PageCount: number;
    FreePages: number;
    PageSize: number;
  }>(
    'SELECT p.page_count AS PageCount, f.freelist_count AS FreePages, s.page_size AS PageSize FROM pragma_page_count() AS p, pragma_freelist_count() AS f, pragma_page_size() AS s'
  );
  if (StatsErr || !Stats) return [StatsErr || new Error('No page statistics'), null];
  const { PageCount, FreePages, PageSize } = Stats;
  if (!PageCount || FreePages / PageCount < MinFreeRatio || FreePages * PageSize < MinFreeBytes) {
    return [null, false];
  }
  const StartedAt = Date.now();
  const [Err] = await RunAlone('VACUUM');
  if (Err) return [Err, null];
  Logger.database(
    `Compacted the working database: ${FreePages} of ${PageCount} pages were free (${Date.now() - StartedAt} ms)`
  );
  return [null, true];
};

// Returns true if any core table holds rows, i.e. the working database contains
// user data. Used to detect data carried over from a previous boot (e.g. when
// upgrading from a pre-show-file version that wrote straight to the DB).
//
// The SDK API key does not count: up to 3.38.1-beta06 the server made one for
// itself in this table as it started, before the operator had done anything. It
// is kept with the installation now (see SettingsManager).
Manager.HasData = async (): Promise<boolean> => {
  const Tables = [
    'Groups',
    'Clients',
    'MonitoringTargets',
    'FreeKioskTerminals',
    'AlertRules',
    'AlertHistory',
    'CriticalUSBDevices',
    'CriticalApplications',
    'Settings',
  ];
  for (const Table of Tables) {
    const Where = Table === 'Settings' ? " WHERE `Key` <> 'SDK_API_KEY'" : '';
    const [Err, Row] = await Manager.Get(`SELECT 1 FROM \`${Table}\`${Where} LIMIT 1`);
    if (Err) continue; // Table may not exist on a fresh/partial schema; skip it.
    if (Row) return true;
  }
  return false;
};

// Establish the initial connection on module load.
RecoverAside(dbPath);
OpenConnection();

export { Manager };
