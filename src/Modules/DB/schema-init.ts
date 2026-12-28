// Bringing a newly opened connection up to date: the per-connection PRAGMAs,
// then the tables from ./schema, the versioned migrations it has not applied yet
// and the ShowTrak header tag.
import { CreateLogger } from '../Logger';
import type { DBManager, DBResult, TxRun } from './types';
import { SHOWTRAK_APPLICATION_ID } from './show-file';

const Logger = CreateLogger('DB');

// Runs one migration together with its SchemaMigrations row as one transaction.
export type MigrationTransaction = <T>(fn: (run: TxRun) => Promise<T>) => Promise<DBResult<T>>;

// Connection-level tuning applied on every (re)open, before schema init.
// WAL lets readers and a writer proceed concurrently instead of blocking one
// another; synchronous=NORMAL is the safe, durable companion under WAL (a crash
// can lose only the last transaction, never corrupt the DB); busy_timeout makes
// a contended write wait-and-retry rather than fail fast with SQLITE_BUSY. These
// are per-connection PRAGMAs (WAL persists in the file header) and must be set
// on the raw handle, so they intentionally run outside dirty-change tracking.
export async function ConfigureConnection(Manager: DBManager): Promise<void> {
  const Pragmas = ['journal_mode = WAL', 'synchronous = NORMAL', 'busy_timeout = 5000'];
  for (const Pragma of Pragmas) {
    const [Err] = await Manager.Run(`PRAGMA ${Pragma}`, undefined, { markDirty: false });
    if (Err) Logger.databaseError(`Failed to apply PRAGMA ${Pragma}`, Err);
  }
}

// Create every table, apply the pending migrations and tag the header. The
// schema module is required here, when the first connection has opened, rather
// than at load. OnApplied runs after the last step, before the promise settles.
// Resolves with the first table that could not be created, which leaves a
// database this version cannot work with (a failed migration is tried again).
export async function ApplySchema(
  Manager: DBManager,
  InMigrationTransaction: MigrationTransaction,
  OnApplied: () => void
): Promise<unknown> {
  let TableError: unknown = null;
  const Tables = require('./schema') as typeof import('./schema');
  for (const Table of Tables) {
    Logger.database(`Creating table: ${Table.Name}`);
    const [Err] = await Manager.Run(Table.SQL);
    if (Err) {
      Logger.databaseError(`Failed to create table ${Table.Name}:`, Err);
      TableError ??= Err;
    } else {
      Logger.database(`Table ${Table.Name} created successfully.`);
    }
  }
  // Versioned migrations. Applied versions are recorded in SchemaMigrations;
  // only versions above the recorded maximum run. Installs that predate the
  // version table back-fill naturally: the PRAGMA probe skips ALTERs whose
  // column already exists, and the version is recorded either way.
  const [MigTableErr] = await Manager.Run(
    'CREATE TABLE IF NOT EXISTS `SchemaMigrations` ( \
            Version INTEGER PRIMARY KEY, \
            AppliedAt BIGINT(11) NOT NULL \
      )'
  );
  if (MigTableErr) {
    Logger.databaseError('Failed to create SchemaMigrations table:', MigTableErr);
  }
  const [VersionErr, VersionRow] = await Manager.Get<{ MaxVersion: number | null }>(
    'SELECT MAX(Version) AS MaxVersion FROM SchemaMigrations'
  );
  const AppliedVersion =
    !VersionErr && VersionRow && VersionRow.MaxVersion ? VersionRow.MaxVersion : 0;

  // Migrations run strictly in order and stop at the first failure. Only the
  // recorded MAX(Version) is consulted on the next boot, so recording anything
  // above a failed migration would hide it forever; stopping leaves the failed
  // one (and everything after it) to be retried on the next open.
  //
  // Each migration and its SchemaMigrations row commit together. Applied but
  // unrecorded, a data back-fill would run a second time on the next open;
  // recorded but not applied, it would never run at all.
  const Migrations = Array.isArray(Tables.Migrations) ? Tables.Migrations : [];
  for (const Migration of Migrations) {
    if (Migration.Version <= AppliedVersion) continue;
    const SQL = Migration.SQL;
    const [MigrationErr, Applied] = await InMigrationTransaction(async (run) => {
      const Match =
        /ALTER\s+TABLE\s+`?([A-Za-z_][A-Za-z0-9_]*)`?\s+ADD\s+COLUMN\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(
          SQL
        );
      let alreadyApplied = false;
      if (Match) {
        const [, Table, Column] = Match;
        const [PErr, Cols] = await Manager.All<{ name: string }>(`PRAGMA table_info(\`${Table}\`)`);
        if (PErr) throw PErr;
        alreadyApplied = (Cols || []).some((c) => c && c.name === Column);
      }
      if (!alreadyApplied) {
        const [Err] = await run(SQL);
        if (Err) throw Err;
      }
      const [RecordErr] = await run(
        'INSERT OR REPLACE INTO SchemaMigrations (Version, AppliedAt) VALUES (?, ?)',
        [Migration.Version, Date.now()]
      );
      if (RecordErr) throw RecordErr;
      return !alreadyApplied;
    });
    if (MigrationErr) {
      Logger.databaseError(
        `Migration ${Migration.Version} failed and was rolled back; stopping migrations here so it is retried on the next open: ${SQL}`,
        MigrationErr
      );
      break;
    }
    if (Applied) Logger.database(`Applied migration ${Migration.Version}`);
  }
  // Tag the database header so saved .ShowTrak files are positively
  // identifiable as ShowTrak documents (used when validating Open targets).
  const [TagErr] = await Manager.Run(`PRAGMA application_id = ${SHOWTRAK_APPLICATION_ID}`);
  if (TagErr) Logger.databaseError('Failed to set application_id', TagErr);
  OnApplied();
  return TableError;
}
