// The DB module's types: its public surface (DBManager and the shapes it
// takes and returns), and the slice of the sqlite3 connection it uses.

// What a .ShowTrak file records about itself in its ShowFileInfo table is the
// protocol's ShowFileInfo (a persisted format later releases read). Both stamps
// are null for a file saved before the table existed; this server writes no
// SchemaVersion (ShowTrak Timers' files carry one).
import type { ShowFileInfo } from '@showtrak/protocol';

// Minimal shape of the callback-style sqlite3 connection we use: exactly the
// surface this module touches.
export interface SqliteConnection {
  get(sql: string, params: unknown, cb: (err: Error | null, row: unknown) => void): void;
  all(sql: string, params: unknown, cb: (err: Error | null, rows: unknown[]) => void): void;
  run(sql: string, params: unknown, cb: (this: RunResult, err: Error | null) => void): void;
  close(cb: (err: Error | null) => void): void;
}

// The `this` context sqlite3 binds inside a `run` callback: the row id of the
// last inserted row and the number of rows affected by the statement.
export interface RunResult {
  lastID: number;
  changes: number;
}

// Row shape for a query that doesn't pass an explicit type argument. Every
// caller supplies its own row type (the repositories use ./rows), so the default
// is `unknown`: a new untyped call site has to say what it reads rather than
// silently getting a string map.
export type DefaultRow = unknown;

export type DBResult<T> = [unknown, T | null];

// A statement runner scoped to an open transaction, handed to WithTransaction's
// callback. Repositories accept it as an optional trailing arg so their writes
// can enlist in a caller-owned transaction instead of autocommitting each one.
export type TxRun = (Query: string, Params?: unknown) => Promise<DBResult<RunResult>>;

export interface RunOptions {
  // Pass false for writes that must not flip the "unsaved changes" flag
  // (schema bookkeeping, telemetry-driven cache refreshes, snapshot plumbing).
  markDirty?: boolean;
}

// The typed public surface of the DB module.
export interface DBManager {
  InitializeSchema(): Promise<void>;
  Ready(): Promise<void>;
  Get<T = DefaultRow>(Query: string, Params?: unknown): Promise<DBResult<T>>;
  All<T = DefaultRow>(Query: string, Params?: unknown): Promise<DBResult<T[]>>;
  Run(Query: string, Params?: unknown, options?: RunOptions): Promise<DBResult<RunResult>>;
  WithTransaction<T>(fn: (run: TxRun) => Promise<T>, options?: RunOptions): Promise<DBResult<T>>;
  Shutdown(Options?: { TimeoutMs?: number }): Promise<void>;
  RunWithoutDirtyTracking(Query: string, Params?: unknown): Promise<DBResult<RunResult>>;
  HasUnsavedChanges(): Promise<boolean>;
  MarkClean(): void;
  SnapshotTo(TargetPath: string): Promise<DBResult<string>>;
  ReplaceWithFile(SourcePath: string): Promise<DBResult<string>>;
  ReadFileInfo(SourcePath: string): Promise<DBResult<ShowFileInfo>>;
  ResetToEmpty(): Promise<DBResult<string>>;
  HasData(): Promise<boolean>;
  CompactIfFragmented(Options?: CompactOptions): Promise<DBResult<boolean>>;
}

// When the working database is worth compacting: at least this share of its
// pages, and this many bytes, are free.
export interface CompactOptions {
  MinFreeRatio?: number;
  MinFreeBytes?: number;
}
