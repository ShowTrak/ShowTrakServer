// The versioned schema migrations, attached to the table list in ./schema as
// Schema.Migrations.

export interface SchemaMigration {
  /** Monotonic version recorded in the SchemaMigrations table. Never reuse or reorder. */
  Version: number;
  SQL: string;
}

// Versioned migrations for existing installs. Applied versions are recorded in
// the SchemaMigrations table; only versions above the recorded maximum run.
// Installs that predate the version table are back-filled by probing
// PRAGMA table_info before each ALTER (sqlite has no "ADD COLUMN IF NOT
// EXISTS"), so an already-present column records its version without re-running.
// Append new migrations with the next version; never reuse or reorder.
export const Migrations: SchemaMigration[] = [
  {
    Version: 1,
    SQL: 'ALTER TABLE `MonitoringTargets` ADD COLUMN DegradedThresholdMs INTEGER NOT NULL DEFAULT 0',
  },
  { Version: 2, SQL: 'ALTER TABLE `Clients` ADD COLUMN OperatingSystem TEXT' },
  { Version: 3, SQL: 'ALTER TABLE `DummyClients` ADD COLUMN IP TEXT' },
  { Version: 4, SQL: 'ALTER TABLE `Groups` ADD COLUMN FullWidth INTEGER NOT NULL DEFAULT 1' },
  { Version: 5, SQL: 'ALTER TABLE `Groups` ADD COLUMN KeyBind TEXT' },
  { Version: 6, SQL: 'ALTER TABLE `Clients` ADD COLUMN RunOnLaunchScriptID TEXT' },
  { Version: 7, SQL: 'ALTER TABLE `Clients` ADD COLUMN RunOnLaunchDelaySeconds INTEGER' },
  {
    Version: 8,
    SQL: 'ALTER TABLE `Clients` ADD COLUMN Unassigned INTEGER NOT NULL DEFAULT 0',
  },
  // Indexes for the non-PK lookups the app runs repeatedly. CREATE INDEX IF NOT
  // EXISTS is idempotent (and the migration runner only ALTER-probes; anything
  // else just runs), so these apply cleanly to both new and existing installs.
  {
    Version: 9,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_clients_groupid ON `Clients` (GroupID)',
  },
  {
    Version: 10,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_monitoringchecks_targetid ON `MonitoringChecks` (TargetID)',
  },
  {
    Version: 11,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_alerthistory_ruleid ON `AlertHistory` (RuleID)',
  },
  {
    Version: 12,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_alerthistory_timestamp ON `AlertHistory` (Timestamp)',
  },
  // Slugs: stable, human-friendly, OSC-addressable identifiers. Real clients,
  // monitoring targets and groups gain a Slug column; dummy clients reuse their
  // existing DummyID as their slug. Columns are added nullable and back-filled
  // with generated unique values on first boot (see SlugBackfill); the NOCASE
  // unique indexes are the in-table safety net (the shared client namespace that
  // also spans DummyClients is enforced in the Slug service).
  { Version: 13, SQL: 'ALTER TABLE `Clients` ADD COLUMN Slug TEXT' },
  { Version: 14, SQL: 'ALTER TABLE `MonitoringTargets` ADD COLUMN Slug TEXT' },
  { Version: 15, SQL: 'ALTER TABLE `Groups` ADD COLUMN Slug TEXT' },
  {
    Version: 16,
    SQL: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_slug ON `Clients` (Slug COLLATE NOCASE)',
  },
  {
    Version: 17,
    SQL: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_monitoringtargets_slug ON `MonitoringTargets` (Slug COLLATE NOCASE)',
  },
  {
    Version: 18,
    SQL: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_groups_slug ON `Groups` (Slug COLLATE NOCASE)',
  },
  // Tags: a new sluggable entity type in its own `tags` namespace. The NOCASE
  // unique index is the in-table safety net; app-level uniqueness lives in the
  // Slug service. The Tags table itself is created by the Schema block above on
  // both new and existing installs.
  {
    Version: 19,
    SQL: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_slug ON `Tags` (Slug COLLATE NOCASE)',
  },
  // FOG integration lookups. The tables themselves are created by the Schema blocks
  // above on both new and existing installs; only the indexes need versioning.
  // FogHosts is indexed on FogHostID for the reverse lookup the task poller does
  // (FOG reports tasks by host ID, and we need the owning ShowTrak client).
  {
    Version: 20,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_foghosts_foghostid ON `FogHosts` (FogHostID)',
  },
  {
    Version: 21,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_fogtasks_foghostid ON `FogTasks` (FogHostID)',
  },
  {
    Version: 22,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_fogtasks_uuid ON `FogTasks` (UUID)',
  },
  // Multi-MAC support. The ClientMacAddresses table itself is created by the
  // Schema block above on both new and existing installs; only the index and the
  // back-fill need versioning. The back-fill seeds the new table from the single
  // MAC each client already carried, so upgrading installs keep waking the
  // machines they could wake before. INSERT OR IGNORE makes it a no-op on
  // re-run, and the UPPER/empty guards mirror the normalization the app applies.
  {
    Version: 23,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_clientmacaddresses_uuid ON `ClientMacAddresses` (UUID)',
  },
  {
    Version: 24,
    SQL: "INSERT OR IGNORE INTO `ClientMacAddresses` (UUID, MacAddress, Source, InterfaceName, FirstSeen, LastSeen) \
          SELECT UUID, UPPER(REPLACE(MacAddress, '-', ':')), 'Reported', NULL, Timestamp, Timestamp \
          FROM `Clients` WHERE MacAddress IS NOT NULL AND TRIM(MacAddress) != ''",
  },
  // Per-tag tile presentation. Existing tags all drew their name, so 'name' is
  // both the column default and the upgrade value, so nobody's tiles change
  // appearance on upgrade.
  {
    Version: 25,
    SQL: "ALTER TABLE `Tags` ADD COLUMN Display TEXT NOT NULL DEFAULT 'name'",
  },
  // FreeKiosk terminals. The table itself is created by the Schema block above on
  // both new and existing installs, so only its indexes need versioning. The slug
  // index is the same in-table safety net the other sluggable entities have;
  // note the client slug namespace is shared across Clients, MonitoringTargets,
  // DummyClients and now FreeKioskTerminals, which no single-table constraint can
  // express; that uniqueness is enforced in the Slug service.
  {
    Version: 26,
    SQL: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_freekioskterminals_slug ON `FreeKioskTerminals` (Slug COLLATE NOCASE)',
  },
  {
    Version: 27,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_freekioskterminals_groupid ON `FreeKioskTerminals` (GroupID)',
  },
  // Paired Remote devices. The table is created by the Schema block above on both
  // new and existing installs, so only the index needs versioning. Every
  // handshake looks a device up by token hash, so that lookup (not the DeviceID
  // primary key) is the one on the hot path.
  {
    Version: 28,
    SQL: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_remotedevices_tokenhash ON `RemoteDevices` (TokenHash)',
  },
  // Show Variables. Both tables are created by the Schema blocks above on new
  // and existing installs, so only the indexes need versioning. The NOCASE
  // unique index on Key enforces the single-spelling rule the Windows
  // environment requires; ClientVariables is indexed on UUID because resolving
  // one client's environment (the hot path, hit on every connect and every
  // dispatch) looks up by client, not by variable.
  {
    Version: 29,
    SQL: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_variables_key ON `Variables` (Key COLLATE NOCASE)',
  },
  {
    Version: 30,
    SQL: 'CREATE INDEX IF NOT EXISTS idx_clientvariables_uuid ON `ClientVariables` (UUID)',
  },
  // Starred check actions. The table is created by the Schema block above on both
  // new and existing installs, so only the index needs versioning. The unique
  // index is what makes starring idempotent: a favourite's identity IS its
  // method + action + parameters, so re-starring the same combination updates
  // the existing row instead of growing a duplicate menu entry.
  {
    Version: 31,
    SQL: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_monitoringactionfavourites_identity ON `MonitoringActionFavourites` (Method, ActionID, Params)',
  },
  // How many grid columns a group spans when it is not Full Width. Defaults to 1
  // so every existing narrow group keeps its single-column footprint.
  { Version: 32, SQL: 'ALTER TABLE `Groups` ADD COLUMN ColumnSpan INTEGER NOT NULL DEFAULT 1' },
  // Optional background tint for a group's box: an index into the shared colour
  // palette (SCRIPT_COLOURS). NULL leaves every existing group untinted.
  { Version: 33, SQL: 'ALTER TABLE `Groups` ADD COLUMN Colour INTEGER' },
  // Consecutive failed probes before a check reads offline. NULL means "inherit":
  // a check falls back to its target, a target to the MONITORING_FAILURE_THRESHOLD
  // setting (default 1). Every existing row upgrades to NULL, so behaviour is
  // unchanged until someone raises a threshold.
  { Version: 34, SQL: 'ALTER TABLE `MonitoringTargets` ADD COLUMN FailureThreshold INTEGER' },
  { Version: 35, SQL: 'ALTER TABLE `MonitoringChecks` ADD COLUMN FailureThreshold INTEGER' },
  // Per-condition critical displays. Before these, a critical display was always
  // required to be present and at its captured resolution + refresh rate, and
  // nothing else was judged, so the new columns upgrade to exactly that:
  // presence required, primary not, rotation and position unguarded.
  {
    Version: 36,
    SQL: 'ALTER TABLE `CriticalDisplays` ADD COLUMN RequirePresent INTEGER NOT NULL DEFAULT 1',
  },
  { Version: 37, SQL: 'ALTER TABLE `CriticalDisplays` ADD COLUMN Rotation INTEGER' },
  {
    Version: 38,
    SQL: 'ALTER TABLE `CriticalDisplays` ADD COLUMN RequirePrimary INTEGER NOT NULL DEFAULT 0',
  },
  { Version: 39, SQL: 'ALTER TABLE `CriticalDisplays` ADD COLUMN PositionX INTEGER' },
  { Version: 40, SQL: 'ALTER TABLE `CriticalDisplays` ADD COLUMN PositionY INTEGER' },
  // Rows written before migration 36 hold the resolution in points (the client's
  // reported size) and a ScaleFactor that was captured but never judged. A
  // resolution is now physical pixels, so it is scaled up by that factor, and
  // the factor cleared so scaling stays unguarded, as it was. SQLite evaluates
  // every SET expression against the row as it was, so one statement does both.
  {
    Version: 41,
    SQL: 'UPDATE `CriticalDisplays` SET \
          Width = CASE WHEN Width IS NOT NULL AND ScaleFactor > 0 THEN CAST(ROUND(Width * ScaleFactor) AS INTEGER) ELSE Width END, \
          Height = CASE WHEN Height IS NOT NULL AND ScaleFactor > 0 THEN CAST(ROUND(Height * ScaleFactor) AS INTEGER) ELSE Height END, \
          ScaleFactor = NULL',
  },
  // The address family a critical network interface is monitored under. NULL on
  // rows saved before it, which take it from the address they guard and gain it
  // on their next save.
  { Version: 42, SQL: 'ALTER TABLE `CriticalNetworkInterfaces` ADD COLUMN Family TEXT' },
  // Per-condition critical USB devices, on both the by-serial and by-name tables.
  // Before these a critical USB device was only required to be present, so that
  // is what every existing row upgrades to. RequireNoError also upgrades ON: a
  // Windows device whose driver failed used to drop out of the list and fault as
  // missing, and now stays listed with its error, so it must fault on that
  // instead. It is never judged on a client that cannot report it.
  {
    Version: 43,
    SQL: 'ALTER TABLE `CriticalUSBDevices` ADD COLUMN RequirePresent INTEGER NOT NULL DEFAULT 1',
  },
  { Version: 44, SQL: 'ALTER TABLE `CriticalUSBDevices` ADD COLUMN Location TEXT' },
  { Version: 45, SQL: 'ALTER TABLE `CriticalUSBDevices` ADD COLUMN FirmwareVersion TEXT' },
  {
    Version: 46,
    SQL: 'ALTER TABLE `CriticalUSBDevices` ADD COLUMN RequireNoError INTEGER NOT NULL DEFAULT 1',
  },
  {
    Version: 47,
    SQL: 'ALTER TABLE `CriticalUSBDeviceNames` ADD COLUMN RequirePresent INTEGER NOT NULL DEFAULT 1',
  },
  { Version: 48, SQL: 'ALTER TABLE `CriticalUSBDeviceNames` ADD COLUMN Location TEXT' },
  { Version: 49, SQL: 'ALTER TABLE `CriticalUSBDeviceNames` ADD COLUMN FirmwareVersion TEXT' },
  {
    Version: 50,
    SQL: 'ALTER TABLE `CriticalUSBDeviceNames` ADD COLUMN RequireNoError INTEGER NOT NULL DEFAULT 1',
  },
  // Seconds a client may stay disconnected before it is marked offline. NULL
  // means "inherit" the CLIENT_OFFLINE_GRACE_SECONDS setting (default 0), so
  // every existing client keeps going offline the moment its socket closes.
  { Version: 51, SQL: 'ALTER TABLE `Clients` ADD COLUMN OfflineGraceSeconds INTEGER' },
  // Versions 52-54 added per-client resource-threshold columns to Clients. They
  // were withdrawn before release in favour of CriticalSystemChecks; a
  // development database that applied them keeps three unused columns.
  // A critical application may also be required to hold the focused window.
  // Existing rows only ever required the application to be running.
  {
    Version: 55,
    SQL: 'ALTER TABLE `CriticalApplications` ADD COLUMN RequireForeground INTEGER NOT NULL DEFAULT 0',
  },
  // Version 56 added CriticalApplications.RequireRunning, withdrawn before
  // release: a monitored application is always required to run. A development
  // database that applied it keeps an unused column.
  // A monitored application's responding condition became tickable like the
  // foreground one. On by default: every existing row was already judged when
  // it stopped responding.
  {
    Version: 57,
    SQL: 'ALTER TABLE `CriticalApplications` ADD COLUMN RequireResponding INTEGER NOT NULL DEFAULT 1',
  },
  // The uptime limit is set in days. Before release it was hours (MaxHours); a
  // development database that created the table then keeps that column unused.
  { Version: 58, SQL: 'ALTER TABLE `CriticalSystemChecks` ADD COLUMN MaxDays INTEGER' },
  // A FreeKiosk terminal's uptime check is now only "too long without a
  // restart", set in days rather than seconds. An "above" threshold is
  // converted; any other comparison ("goes backwards", "below", or none stored)
  // has no equivalent, so it is switched off at the new 7-day default rather
  // than left to be judged as "above 0 days" and alert for ever. The operator
  // key goes either way: a single-comparison metric stores none.
  {
    Version: 59,
    SQL: "UPDATE `FreeKioskTerminals` SET Settings = json_remove( \
            CASE WHEN json_extract(Settings, '$.A_device_uptime_Op') = 'above' \
              THEN json_set(Settings, '$.A_device_uptime_V', \
                round(coalesce(json_extract(Settings, '$.A_device_uptime_V'), 0) / 86400.0, 2)) \
              ELSE json_set(Settings, '$.A_device_uptime_On', json('false'), '$.A_device_uptime_V', 7) \
            END, '$.A_device_uptime_Op') \
          WHERE json_valid(Settings) AND ( \
            json_type(Settings, '$.A_device_uptime_On') IS NOT NULL \
            OR json_type(Settings, '$.A_device_uptime_Op') IS NOT NULL \
            OR json_type(Settings, '$.A_device_uptime_V') IS NOT NULL)",
  },
  // Alert history stopped recording RawData (the whole live entity) with each
  // row; see AlertsManager's history projection. Strip it from rows written
  // before, which in a busy show were most of the file. Nothing reads the
  // column back, and an older server opening the file is unaffected.
  {
    Version: 60,
    SQL: "UPDATE `AlertHistory` SET Context = json_remove(Context, '$.RawData') \
          WHERE json_valid(Context) AND json_type(Context, '$.RawData') IS NOT NULL",
  },
  // Whether a client's screen could be seen when it was last here (Remote Desktop):
  // Multiview keeps a place for it while it is offline.
  {
    Version: 61,
    SQL: 'ALTER TABLE `Clients` ADD COLUMN RemoteDesktopSeen INTEGER NOT NULL DEFAULT 0',
  },
  // Which of a client's screens Multiview shows, and which one Remote Desktop opens.
  // Null is its primary one.
  { Version: 62, SQL: 'ALTER TABLE `Clients` ADD COLUMN MultiviewScreen INTEGER' },
  { Version: 63, SQL: 'ALTER TABLE `Clients` ADD COLUMN RemoteDesktopScreen INTEGER' },
];
