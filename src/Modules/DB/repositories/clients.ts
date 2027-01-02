// Clients-table repository. Receives the DB manager instead of importing it so
// test DB mocks injected into ClientManager propagate through unchanged.
// SQL strings are byte-identical to the historical inline statements; tests
// match on them.
import type { DBManager, DBResult, TxRun } from '../index';
import type { ClientRow } from '../rows';

// The only client columns a setter is permitted to persist. `Column` is string-
// interpolated into the UPDATE (SQLite cannot bind an identifier), so it must be
// constrained to a fixed set here; this allowlist is that guard, not any
// entity-level validation. Mirrors the DB-backed setters in ClientManager/client.ts.
const UPDATABLE_CLIENT_COLUMNS: ReadonlySet<string> = new Set([
  'Nickname',
  'GroupID',
  'Hostname',
  'OperatingSystem',
  'MacAddress',
  'Version',
  'Weight',
  'IP',
  'RunOnLaunchScriptID',
  'RunOnLaunchDelaySeconds',
  'OfflineGraceSeconds',
  'RemoteDesktopSeen',
  'MultiviewScreen',
  'RemoteDesktopScreen',
  'Slug',
]);

// What DeleteClientCascade deletes, in this order: the client's critical-entity
// rows, its MAC addresses, the rows noted below and finally the client itself.
const CLIENT_CASCADE_DELETES: readonly string[] = [
  'DELETE FROM CriticalUSBDevices WHERE UUID = ?',
  'DELETE FROM CriticalUSBDeviceNames WHERE UUID = ?',
  'DELETE FROM CriticalApplications WHERE UUID = ?',
  'DELETE FROM CriticalDisplays WHERE UUID = ?',
  'DELETE FROM CriticalAudioDevices WHERE UUID = ?',
  'DELETE FROM CriticalNetworkInterfaces WHERE UUID = ?',
  'DELETE FROM CriticalStorageVolumes WHERE UUID = ?',
  'DELETE FROM CriticalServices WHERE UUID = ?',
  'DELETE FROM CriticalSystemChecks WHERE UUID = ?',
  'DELETE FROM ClientMacAddresses WHERE UUID = ?',
  // Variable overrides describe this client specifically, so they go with
  // it. The definitions in `Variables` are show-wide and stay put.
  'DELETE FROM ClientVariables WHERE UUID = ?',
  // The FOG host link goes with the client. FogTasks rows are deliberately
  // left behind (their UUID simply dangles) so in-flight and recently
  // finished tasks stay visible in the FOG panel after a client is removed.
  'DELETE FROM FogHosts WHERE UUID = ?',
  'DELETE FROM Clients WHERE UUID = ?',
];

// The critical-entity tables ReplaceClientUUID re-keys, in this order.
const CRITICAL_ENTITY_UUID_UPDATES: readonly string[] = [
  'UPDATE CriticalUSBDevices SET UUID = ? WHERE UUID = ?',
  'UPDATE CriticalUSBDeviceNames SET UUID = ? WHERE UUID = ?',
  'UPDATE CriticalApplications SET UUID = ? WHERE UUID = ?',
  'UPDATE CriticalDisplays SET UUID = ? WHERE UUID = ?',
  'UPDATE CriticalAudioDevices SET UUID = ? WHERE UUID = ?',
  'UPDATE CriticalNetworkInterfaces SET UUID = ? WHERE UUID = ?',
  'UPDATE CriticalStorageVolumes SET UUID = ? WHERE UUID = ?',
  'UPDATE CriticalServices SET UUID = ? WHERE UUID = ?',
  'UPDATE CriticalSystemChecks SET UUID = ? WHERE UUID = ?',
];

// One ReplaceClientUUID call: its transaction's runner and the re-key to apply.
interface RekeyContext {
  DB: DBManager;
  run: TxRun;
  OldUUID: string;
  NewUUID: string;
  rewriteUUID: (value: unknown) => unknown;
}

const NoExtraParams = (): unknown[] => [];
const StampUpdatedAt = (): unknown[] => [Date.now()];

// Rewrite one JSON Scope column ({ Workspace, Groups[], Clients[], Tags[] })
// for every row whose scope names the old UUID. An unparseable scope is
// left exactly as it was rather than clobbered. Table/column names are
// fixed literals from the two call sites below, never input.
async function RewriteScopeColumn(
  Ctx: RekeyContext,
  SelectSQL: string,
  UpdateSQL: string,
  extraParams: () => unknown[]
): Promise<void> {
  const { DB, run, OldUUID, rewriteUUID } = Ctx;
  const [readErr, Rows] = await DB.All<{ RowKey: string | number; Scope: string | null }>(
    SelectSQL,
    []
  );
  if (readErr) throw readErr;
  for (const Row of Rows || []) {
    if (!Row || typeof Row.Scope !== 'string' || !Row.Scope.includes(OldUUID)) continue;
    let Parsed: unknown;
    try {
      Parsed = JSON.parse(Row.Scope);
    } catch {
      continue;
    }
    const Next = rewriteUUID(Parsed);
    const NextText = JSON.stringify(Next);
    if (NextText === JSON.stringify(Parsed)) continue;
    const [updateErr] = await run(UpdateSQL, [NextText, ...extraParams(), Row.RowKey]);
    if (updateErr) throw updateErr;
  }
}

// Re-key the client inside every alert rule's Scope and Actions (JSON). A rule
// is written only when one of them changes; an unparseable column is kept as stored.
async function RewriteAlertRules(Ctx: RekeyContext): Promise<void> {
  const { DB, run, rewriteUUID } = Ctx;
  const [rulesErr, RuleRows] = await DB.All<{
    RuleID: number;
    Scope: string | null;
    Actions: string | null;
  }>('SELECT RuleID, Scope, Actions FROM AlertRules', []);
  if (rulesErr) throw rulesErr;

  for (const Row of RuleRows || []) {
    const RuleID = Number(Row && Row.RuleID);
    if (!Number.isFinite(RuleID)) continue;

    let ParsedScope: unknown = null;
    let ParsedActions: unknown = null;

    try {
      ParsedScope = JSON.parse(Row && Row.Scope ? Row.Scope : '{}');
    } catch {
      ParsedScope = null;
    }
    try {
      ParsedActions = JSON.parse(Row && Row.Actions ? Row.Actions : '[]');
    } catch {
      ParsedActions = null;
    }

    const NextScope = ParsedScope ? rewriteUUID(ParsedScope) : ParsedScope;
    const NextActions = ParsedActions ? rewriteUUID(ParsedActions) : ParsedActions;

    const ScopeChanged =
      ParsedScope != null && JSON.stringify(NextScope) !== JSON.stringify(ParsedScope);
    const ActionsChanged =
      ParsedActions != null && JSON.stringify(NextActions) !== JSON.stringify(ParsedActions);

    if (!ScopeChanged && !ActionsChanged) continue;

    const [ruleUpdateErr] = await run(
      'UPDATE AlertRules SET Scope = ?, Actions = ?, UpdatedAt = ? WHERE RuleID = ?',
      [
        ScopeChanged ? JSON.stringify(NextScope) : Row.Scope,
        ActionsChanged ? JSON.stringify(NextActions) : Row.Actions,
        Date.now(),
        RuleID,
      ]
    );
    if (ruleUpdateErr) throw ruleUpdateErr;
  }
}

// The body of ReplaceClientUUID's transaction, table by table.
async function RekeyClient(Ctx: RekeyContext): Promise<void> {
  const { run, OldUUID, NewUUID } = Ctx;
  // Clearing Unassigned here is what "fills" a reserved slot: the row
  // stops being a placeholder the moment real hardware takes its UUID.
  // It rides the same transaction so a slot can never be left flagged
  // against a device that has already claimed it.
  const [clientUpdateErr] = await run(
    'UPDATE Clients SET UUID = ?, Unassigned = 0 WHERE UUID = ?',
    [NewUUID, OldUUID]
  );
  if (clientUpdateErr) throw clientUpdateErr;

  for (const SQL of CRITICAL_ENTITY_UUID_UPDATES) {
    const [criticalErr] = await run(SQL, [NewUUID, OldUUID]);
    if (criticalErr) throw criticalErr;
  }

  // Replacing a client means real hardware took over the slot, so the old
  // slot's observed MACs describe a different machine and must not be
  // inherited; the replacement's own report repopulates them. Manual
  // entries are kept: an operator who typed a MAC against a reserved slot
  // did so precisely so the arriving machine could be woken.
  const [macDeleteErr] = await run(
    "DELETE FROM ClientMacAddresses WHERE UUID = ? AND Source = 'Reported'",
    [OldUUID]
  );
  if (macDeleteErr) throw macDeleteErr;
  // OR REPLACE rather than a plain UPDATE: unlike the critical-entity
  // tables, the replacement machine has very likely already reported this
  // same MAC under its own UUID, so re-keying would collide with the
  // (UUID, MacAddress) primary key. Letting the manual row win is correct.
  const [macErr] = await run('UPDATE OR REPLACE ClientMacAddresses SET UUID = ? WHERE UUID = ?', [
    NewUUID,
    OldUUID,
  ]);
  if (macErr) throw macErr;

  // Variable overrides follow the slot, not the hardware: they are
  // configuration an operator typed against this position in the show
  // (GAME_VERSION for the machine driving screen 3), so the replacement
  // machine should inherit them exactly as it inherits the nickname and
  // group. OR REPLACE because the arriving client may already carry its
  // own rows for the same variables; the slot's values win, since that is
  // what the operator configured for this position.
  const [variableErr] = await run('UPDATE OR REPLACE ClientVariables SET UUID = ? WHERE UUID = ?', [
    NewUUID,
    OldUUID,
  ]);
  if (variableErr) throw variableErr;

  await RewriteAlertRules(Ctx);

  // Tags and script whitelists list clients by UUID in the same scope
  // shape, so a slot that was tagged, or allowed to run a restricted
  // script, keeps that when real hardware takes it over.
  await RewriteScopeColumn(
    Ctx,
    'SELECT TagID AS RowKey, Scope FROM Tags',
    'UPDATE Tags SET Scope = ? WHERE TagID = ?',
    NoExtraParams
  );
  await RewriteScopeColumn(
    Ctx,
    'SELECT ScriptID AS RowKey, Scope FROM ScriptWhitelists',
    'UPDATE ScriptWhitelists SET Scope = ?, UpdatedAt = ? WHERE ScriptID = ?',
    StampUpdatedAt
  );

  // The FOG host link does not follow the slot: it names the old machine in FOG,
  // and a task scheduled on the new one would image the old one. The task history
  // does move, so the FOG panel keeps labelling those tasks with the client.
  const [fogLinkErr] = await run('DELETE FROM FogHosts WHERE UUID = ?', [OldUUID]);
  if (fogLinkErr) throw fogLinkErr;
  const [fogTaskErr] = await run('UPDATE FogTasks SET UUID = ? WHERE UUID = ?', [NewUUID, OldUUID]);
  if (fogTaskErr) throw fogTaskErr;
}

export function CreateClientsRepository(DB: DBManager) {
  return {
    GetByUUID(UUID: string): Promise<DBResult<ClientRow>> {
      return DB.Get<ClientRow>('SELECT * FROM Clients WHERE UUID = ?', [UUID]);
    },

    GetAll(): Promise<DBResult<ClientRow[]>> {
      return DB.All<ClientRow>('SELECT * FROM Clients');
    },

    Insert(UUID: string, Timestamp: number): Promise<DBResult<unknown>> {
      return DB.Run(
        'INSERT INTO Clients (UUID, Hostname, OperatingSystem, Version, IP, Timestamp) VALUES (?, ?, ?, ?, ?, ?)',
        [UUID, 'ShowTrak Client', null, null, null, Timestamp]
      );
    },

    // Insert a reserved slot for hardware that does not exist yet. Unlike
    // Insert (which describes a real machine mid-adoption), every descriptive
    // column here is filler the operator is expected to overwrite, either by
    // editing the client or by replacing it with a real device, which clears
    // the Unassigned flag.
    InsertUnassigned(
      UUID: string,
      Nickname: string,
      OperatingSystem: string,
      Timestamp: number
    ): Promise<DBResult<unknown>> {
      return DB.Run(
        'INSERT INTO Clients (UUID, Nickname, Hostname, OperatingSystem, Version, IP, Unassigned, Timestamp) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
        [UUID, Nickname, Nickname, OperatingSystem, 'X.X.X', null, Timestamp]
      );
    },

    Delete(UUID: string): Promise<DBResult<unknown>> {
      return DB.Run('DELETE FROM Clients WHERE UUID = ?', [UUID]);
    },

    MoveGroupToNoGroup(GroupID: number): Promise<DBResult<unknown>> {
      return DB.Run('UPDATE Clients SET GroupID = NULL WHERE GroupID = ?', [GroupID]);
    },

    // Persist a single column of a client row. `Column` is interpolated (not
    // bindable), so it is checked against UPDATABLE_CLIENT_COLUMNS first; an
    // unknown name is refused rather than concatenated into the SQL.
    UpdateColumn(
      UUID: string,
      Column: string,
      Value: unknown,
      { markUnsaved = true }: { markUnsaved?: boolean } = {}
    ): Promise<DBResult<unknown>> {
      if (!UPDATABLE_CLIENT_COLUMNS.has(Column)) {
        return Promise.resolve([`Refusing to update unknown client column: ${Column}`, null]);
      }
      const Run =
        markUnsaved === false && typeof DB.RunWithoutDirtyTracking === 'function'
          ? DB.RunWithoutDirtyTracking.bind(DB)
          : DB.Run.bind(DB);
      return Run(`UPDATE Clients SET ${Column} = ? WHERE UUID = ?`, [Value, UUID]);
    },

    // Delete a client and every critical-entity row keyed to it, atomically.
    // The statements ride one transaction so a partial failure can never
    // leave the client row gone but its critical rows orphaned (or vice versa).
    // Table SQL lives in this file (CLIENT_CASCADE_DELETES, matching the
    // ReplaceClientUUID precedent) because cross-table transactions are owned
    // by this repository. Returns [Err].
    DeleteClientCascade(UUID: string): Promise<DBResult<void>> {
      return DB.WithTransaction(async (run) => {
        for (const SQL of CLIENT_CASCADE_DELETES) {
          const [Err] = await run(SQL, [UUID]);
          if (Err) throw Err;
        }
      });
    },

    // Atomically re-key a client from OldUUID to NewUUID across the clients row,
    // the critical-entity tables, its FOG link, and every JSON scope that names
    // it: AlertRules (Scope and Actions), Tags and ScriptWhitelists. The whole
    // change runs in one transaction so a partial rename can never persist.
    // `rewriteUUID` rewrites one parsed JSON value; ClientManager owns the
    // recursive UUID-swap logic; this repository owns the multi-table SQL.
    // Returns [Err].
    ReplaceClientUUID(
      OldUUID: string,
      NewUUID: string,
      rewriteUUID: (value: unknown) => unknown
    ): Promise<DBResult<void>> {
      return DB.WithTransaction((run) => RekeyClient({ DB, run, OldUUID, NewUUID, rewriteUUID }));
    },
  };
}
