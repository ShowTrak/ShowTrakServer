const test = require('node:test');
const assert = require('node:assert/strict');

const { Manager: IPCValidation } = require('../dist/Modules/IPCValidation');

test('IPCValidation.UUID trims and validates non-empty UUID strings', () => {
  assert.equal(IPCValidation.UUID('  abc-123  '), 'abc-123');
  assert.throws(() => IPCValidation.UUID('  '), /at least 2 characters/i);
  assert.throws(() => IPCValidation.UUID(null), /must be a string/i);
});

test('IPCValidation.UUIDList validates arrays, deduplicates, and rejects empty lists', () => {
  assert.deepEqual(IPCValidation.UUIDList(['a1', 'b2', 'a1']), ['a1', 'b2']);
  assert.throws(() => IPCValidation.UUIDList([]), /cannot be empty/i);
  assert.throws(() => IPCValidation.UUIDList('bad'), /must be an array/i);
});

test('IPCValidation.DummyClientCreatePayload validates ID, title, and interval', () => {
  const payload = IPCValidation.DummyClientCreatePayload({
    DummyID: '  DummyClient123456  ',
    Nickname: '  Stage Left  ',
    Interval: 15000,
    GroupID: '3',
  });
  assert.equal(payload.DummyID, 'DummyClient123456');
  assert.equal(payload.Nickname, 'Stage Left');
  assert.equal(payload.Interval, 15000);
  assert.equal(payload.GroupID, 3);

  // IDs with spaces or symbols are rejected at the IPC boundary.
  assert.throws(
    () => IPCValidation.DummyClientCreatePayload({ DummyID: 'has space' }),
    /letters, numbers/i
  );
  assert.throws(
    () => IPCValidation.DummyClientUpdatePayload({ Interval: 'soon' }),
    /must be a number/i
  );
});

test('IPCValidation.ClientUpdatePayload validates supported fields only', () => {
  const payload = IPCValidation.ClientUpdatePayload({
    Nickname: '  Arcade-PC 01  ',
    GroupID: '42',
    Ignored: true,
  });
  assert.equal(payload.Nickname, 'Arcade-PC 01');
  assert.equal(payload.GroupID, 42);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'Ignored'), false);

  assert.throws(() => IPCValidation.ClientUpdatePayload({}), /supported fields/i);
  assert.deepEqual(
    IPCValidation.ClientUpdatePayload({ MultiviewScreen: 2, RemoteDesktopScreen: null }),
    { MultiviewScreen: 2, RemoteDesktopScreen: null }
  );
  for (const Screen of [0, 1.5, 65, 'left']) {
    assert.throws(() => IPCValidation.ClientUpdatePayload({ MultiviewScreen: Screen }), /1 to 64/);
  }
});

test('IPCValidation.CriticalUSBDevicePayload validates and normalizes serials', () => {
  const payload = IPCValidation.CriticalUSBDevicePayload({
    SerialNumber: '  abcd-1234  ',
    ManufacturerName: '  SanDisk  ',
    ProductName: '  Ultra  ',
  });
  assert.equal(payload.SerialNumber, 'ABCD-1234');
  assert.equal(payload.ManufacturerName, 'SanDisk');
  assert.equal(payload.ProductName, 'Ultra');

  assert.throws(() => IPCValidation.CriticalUSBDevicePayload({}), /SerialNumber/i);
  assert.throws(() => IPCValidation.CriticalUSBDevicePayload(null), /must be an object/i);
});

test('IPCValidation.CriticalApplicationPayload validates application names', () => {
  const payload = IPCValidation.CriticalApplicationPayload({
    Name: '  Spotify  ',
  });
  assert.equal(payload.Name, 'Spotify');

  assert.throws(() => IPCValidation.CriticalApplicationPayload({}), /Name/i);
  assert.throws(() => IPCValidation.CriticalApplicationPayload(null), /must be an object/i);
});

test('IPCValidation.SettingUpdatePayload allows primitive setting values', () => {
  assert.deepEqual(IPCValidation.SettingUpdatePayload('SYSTEM_ALLOW_WOL', true), [
    'SYSTEM_ALLOW_WOL',
    true,
  ]);
  assert.deepEqual(IPCValidation.SettingUpdatePayload('AB', 'x'), ['AB', 'x']);
  assert.deepEqual(IPCValidation.SettingUpdatePayload('WEBUI_PASSWORD', '12ab34'), [
    'WEBUI_PASSWORD',
    '1234',
  ]);
  assert.deepEqual(IPCValidation.SettingUpdatePayload('WEBUI_PASSWORD', ''), [
    'WEBUI_PASSWORD',
    '',
  ]);
  assert.throws(
    () => IPCValidation.SettingUpdatePayload('SETTING_X', { bad: true }),
    /must be a boolean, string, or number/i
  );
});

test('IPCValidation.NetworkDiscoveryScanID validates scan identifiers', () => {
  assert.equal(
    IPCValidation.NetworkDiscoveryScanID('  12345678-1234-1234-1234-123456789abc  '),
    '12345678-1234-1234-1234-123456789abc'
  );
  assert.throws(() => IPCValidation.NetworkDiscoveryScanID('tiny'), /at least 8 characters/i);
});

test('IPCValidation.NetworkDiscoveryScanOptions validates and normalizes options', () => {
  const options = IPCValidation.NetworkDiscoveryScanOptions({
    EnableBonjour: 1,
    EnableProbe: 0,
    TimeoutMs: 15000,
    MaxHostsPerSubnet: 256,
    Concurrency: 24,
    ProbePorts: [80, 443, 443, 8080],
  });

  assert.deepEqual(options, {
    EnableBonjour: true,
    EnableProbe: false,
    TimeoutMs: 15000,
    MaxHostsPerSubnet: 256,
    Concurrency: 24,
    ProbePorts: [80, 443, 8080],
  });

  assert.throws(
    () => IPCValidation.NetworkDiscoveryScanOptions({ ProbePorts: ['abc'] }),
    /valid TCP port numbers/i
  );
  assert.throws(
    () => IPCValidation.NetworkDiscoveryScanOptions({ TimeoutMs: 10 }),
    /between 1000 and 120000/i
  );
});

test('IPCValidation.GroupID and GroupTitle normalize and validate', () => {
  assert.equal(IPCValidation.GroupID(null), null);
  assert.equal(IPCValidation.GroupID('null'), null);
  assert.equal(IPCValidation.GroupID('17'), 17);
  assert.equal(IPCValidation.GroupID(5), 5);
  assert.throws(() => IPCValidation.GroupID('abc'), /must be numeric/i);
  assert.throws(() => IPCValidation.GroupID(-1), /positive integer/i);
  assert.throws(() => IPCValidation.GroupID({}), /is invalid/i);

  assert.equal(IPCValidation.GroupTitle('  My Group  '), 'My Group');
  assert.throws(() => IPCValidation.GroupTitle('ab'), /at least 3 characters/i);
  assert.throws(() => IPCValidation.GroupTitle('x'.repeat(33)), /at most 32 characters/i);
});

test('IPCValidation.ScriptID accepts strings and numbers', () => {
  assert.equal(IPCValidation.ScriptID('deploy'), 'deploy');
  assert.equal(IPCValidation.ScriptID(42), '42');
  assert.throws(() => IPCValidation.ScriptID(''), /at least 1 character/i);
});

test('IPCValidation.ScriptFolderID rejects path-traversal segments', () => {
  assert.equal(IPCValidation.ScriptFolderID('  MyScript  '), 'MyScript');
  assert.throws(() => IPCValidation.ScriptFolderID('..'), /not a valid script ID/i);
  assert.throws(() => IPCValidation.ScriptFolderID('../secrets'), /not a valid script ID/i);
  assert.throws(() => IPCValidation.ScriptFolderID('a/b'), /not a valid script ID/i);
  assert.throws(() => IPCValidation.ScriptFolderID('a\\b'), /not a valid script ID/i);
  assert.throws(() => IPCValidation.ScriptFolderID(''), /must be a string|at least 1 character/i);
  assert.throws(() => IPCValidation.ScriptFolderID(null), /must be a string/i);
});

test('IPCValidation.ScriptSampleID requires a non-empty string', () => {
  assert.equal(IPCValidation.ScriptSampleID('  sample-1  '), 'sample-1');
  assert.throws(() => IPCValidation.ScriptSampleID('   '), /at least 1 character/i);
  assert.throws(() => IPCValidation.ScriptSampleID(7), /must be a string/i);
});

test('IPCValidation.ScriptFieldsPayload requires a plain object', () => {
  assert.deepEqual(IPCValidation.ScriptFieldsPayload({ Name: 'x' }), { Name: 'x' });
  assert.throws(() => IPCValidation.ScriptFieldsPayload(null), /Invalid script fields/i);
  assert.throws(() => IPCValidation.ScriptFieldsPayload([]), /Invalid script fields/i);
  assert.throws(() => IPCValidation.ScriptFieldsPayload('x'), /Invalid script fields/i);
});

test('IPCValidation.ScriptOrderList validates each entry as a safe folder ID', () => {
  assert.deepEqual(IPCValidation.ScriptOrderList(['a', ' b ']), ['a', 'b']);
  assert.deepEqual(IPCValidation.ScriptOrderList([]), []);
  assert.throws(() => IPCValidation.ScriptOrderList('nope'), /must be an array/i);
  assert.throws(() => IPCValidation.ScriptOrderList(['ok', '../evil']), /not a valid script ID/i);
});

test('IPCValidation.MonitoringTargetID validates numeric identifiers', () => {
  assert.equal(IPCValidation.MonitoringTargetID(3), 3);
  assert.equal(IPCValidation.MonitoringTargetID(' 12 '), 12);
  assert.throws(() => IPCValidation.MonitoringTargetID(0), /positive integer/i);
  assert.throws(() => IPCValidation.MonitoringTargetID('x'), /must be numeric/i);
  assert.throws(() => IPCValidation.MonitoringTargetID(null), /is invalid/i);
});

test('IPCValidation.MonitoringTargetCreatePayload enforces required fields', () => {
  const payload = IPCValidation.MonitoringTargetCreatePayload({
    Nickname: '  Switch  ',
    Interval: 30000,
    GroupID: '4',
    Checks: [
      {
        Name: 'Primary',
        Address: '10.0.0.1',
        Method: 'ping',
        DegradedThresholdMs: 250,
        Settings: { Timeout: 2000 },
      },
    ],
  });
  assert.equal(payload.Nickname, 'Switch');
  assert.equal(payload.Interval, 30000);
  assert.equal(payload.GroupID, 4);
  assert.equal(payload.Checks.length, 1);
  assert.equal(payload.Checks[0].Name, 'Primary');
  assert.equal(payload.Checks[0].Address, '10.0.0.1');
  assert.equal(payload.Checks[0].Method, 'ping');
  assert.equal(payload.Checks[0].DegradedThresholdMs, 250);
  assert.deepEqual(payload.Checks[0].Settings, { Timeout: 2000 });

  assert.throws(() => IPCValidation.MonitoringTargetCreatePayload({}), /Nickname/i);
  assert.throws(
    () =>
      IPCValidation.MonitoringTargetCreatePayload({
        Nickname: 'a',
        Checks: [{ Address: 'b', Method: 'ping' }],
      }),
    /Interval is required/i
  );
  // A target with zero checks is valid (it renders as degraded).
  const emptyChecksPayload = IPCValidation.MonitoringTargetCreatePayload({
    Nickname: 'a',
    Interval: 1,
    Checks: [],
  });
  assert.equal(emptyChecksPayload.Checks.length, 0);
  assert.throws(
    () =>
      IPCValidation.MonitoringTargetCreatePayload({
        Nickname: 'a',
        Interval: 'fast',
        Checks: [{ Address: 'b', Method: 'ping' }],
      }),
    /Interval must be a number/i
  );
  assert.throws(
    () =>
      IPCValidation.MonitoringTargetCreatePayload({
        Nickname: 'a',
        Interval: 1,
        Checks: [{ Address: 'b', Method: 'ping', Settings: 5 }],
      }),
    /Settings must be an object/i
  );

  // Methods that don't use the Address field (network-wide NDI discovery) may be
  // saved without one; the address is coerced to an empty string.
  const ndiPayload = IPCValidation.MonitoringTargetCreatePayload({
    Nickname: 'a',
    Interval: 1,
    Checks: [{ Method: 'ndi-source', Settings: { Match: 'CAM (Program)' } }],
  });
  assert.equal(ndiPayload.Checks[0].Address, '');
  // A normal (address-using) method still requires a non-empty address.
  assert.throws(
    () =>
      IPCValidation.MonitoringTargetCreatePayload({
        Nickname: 'a',
        Interval: 1,
        Checks: [{ Method: 'ping', Settings: {} }],
      }),
    /address/i
  );
});

test('IPCValidation.MonitoringTargetUpdatePayload validates partial updates', () => {
  const payload = IPCValidation.MonitoringTargetUpdatePayload({
    Interval: 5000,
    GroupID: null,
    Checks: [{ CheckID: 3, Address: 'host.local', Method: 'ping' }],
  });
  assert.equal(payload.Interval, 5000);
  assert.equal(payload.GroupID, null);
  assert.equal(payload.Checks[0].CheckID, 3);
  assert.equal(payload.Checks[0].Address, 'host.local');

  assert.throws(
    () => IPCValidation.MonitoringTargetUpdatePayload({ Interval: 'slow' }),
    /Interval must be a number/i
  );
  assert.throws(
    () =>
      IPCValidation.MonitoringTargetUpdatePayload({
        Checks: [{ Address: 'b', Method: 'ping', DegradedThresholdMs: 'x' }],
      }),
    /DegradedThresholdMs must be a number/i
  );
});

test('IPCValidation monitoring payloads accept failure thresholds of 1-10 or inherit', () => {
  const create = IPCValidation.MonitoringTargetCreatePayload({
    Nickname: 'Projector',
    Interval: 5000,
    FailureThreshold: 3,
    Checks: [{ Address: 'a', Method: 'ping', FailureThreshold: 10 }],
  });
  assert.equal(create.FailureThreshold, 3);
  assert.equal(create.Checks[0].FailureThreshold, 10);

  // null / '' clear an override back to inherit.
  const update = IPCValidation.MonitoringTargetUpdatePayload({
    FailureThreshold: null,
    Checks: [{ Address: 'a', Method: 'ping', FailureThreshold: '' }],
  });
  assert.equal(update.FailureThreshold, null);
  assert.equal(update.Checks[0].FailureThreshold, null);

  // Absent stays absent, so a partial update never clears the stored value.
  const partial = IPCValidation.MonitoringTargetUpdatePayload({ Interval: 5000 });
  assert.equal(Object.prototype.hasOwnProperty.call(partial, 'FailureThreshold'), false);

  for (const Bad of [0, 11, 2.5, 'three']) {
    assert.throws(
      () => IPCValidation.MonitoringTargetUpdatePayload({ FailureThreshold: Bad }),
      /FailureThreshold must be a whole number from 1 to 10/
    );
  }
  assert.throws(
    () =>
      IPCValidation.MonitoringTargetUpdatePayload({
        Checks: [{ Address: 'a', Method: 'ping', FailureThreshold: 0 }],
      }),
    /Check 1 FailureThreshold/
  );
});

test('IPCValidation.AlertRuleID validates numeric rule identifiers', () => {
  assert.equal(IPCValidation.AlertRuleID(8), 8);
  assert.equal(IPCValidation.AlertRuleID(' 9 '), 9);
  assert.throws(() => IPCValidation.AlertRuleID(-2), /positive integer/i);
  assert.throws(() => IPCValidation.AlertRuleID('zz'), /must be numeric/i);
  assert.throws(() => IPCValidation.AlertRuleID(null), /is invalid/i);
});

test('IPCValidation.AlertRuleCreatePayload normalizes scope, trigger, and actions', () => {
  const payload = IPCValidation.AlertRuleCreatePayload({
    Title: 'Offline alert',
    Scope: {
      Workspace: true,
      Groups: ['1', 2, 2],
      Clients: ['abc', 'monitor:5', '  '],
    },
    TriggerType: 'CLIENT_OFFLINE',
    TriggerConfig: { Threshold: 3 },
    Actions: [{ Type: 'discord-webhook', Title: 'Notify', Settings: { WebhookURL: 'x' } }],
    Enabled: 0,
  });
  assert.equal(payload.Title, 'Offline alert');
  assert.equal(payload.Scope.Workspace, true);
  assert.deepEqual(payload.Scope.Groups, [1, 2]);
  assert.deepEqual(payload.Scope.Clients, ['abc', 'monitor:5']);
  assert.deepEqual(payload.TriggerTypes, ['CLIENT_OFFLINE']);
  assert.deepEqual(payload.TriggerConfig, { Threshold: 3 });
  assert.equal(payload.Actions.length, 1);
  assert.equal(payload.Actions[0].Type, 'discord-webhook');
  assert.equal(payload.Enabled, false);

  assert.throws(
    () =>
      IPCValidation.AlertRuleCreatePayload({
        Title: 'x',
        Scope: {},
        TriggerType: 'NOPE',
        Actions: [],
      }),
    /at least 2 characters|Unsupported TriggerType/i
  );
  assert.throws(
    () =>
      IPCValidation.AlertRuleCreatePayload({
        Title: 'Valid title',
        Scope: {},
        TriggerType: 'UNKNOWN_TRIGGER',
        Actions: [],
      }),
    /Unsupported TriggerType/i
  );
  assert.throws(
    () =>
      IPCValidation.AlertRuleCreatePayload({
        Title: 'Valid title',
        Scope: { Clients: ['monitor:abc'] },
        TriggerType: 'CLIENT_ONLINE',
        Actions: [],
      }),
    /monitor:<TargetID>/i
  );
  assert.throws(
    () =>
      IPCValidation.AlertRuleCreatePayload({
        Title: 'Valid title',
        Scope: {},
        TriggerType: 'CLIENT_ONLINE',
        Actions: 'not-an-array',
      }),
    /Actions must be an array/i
  );
});

test('IPCValidation.AlertRuleUpdatePayload validates partial alert updates', () => {
  const payload = IPCValidation.AlertRuleUpdatePayload({
    Title: 'Renamed rule',
    Enabled: true,
    TriggerType: 'CLIENT_DEGRADED',
  });
  assert.equal(payload.Title, 'Renamed rule');
  assert.equal(payload.Enabled, true);
  assert.deepEqual(payload.TriggerTypes, ['CLIENT_DEGRADED']);

  assert.throws(
    () => IPCValidation.AlertRuleUpdatePayload({ TriggerType: 'BOGUS' }),
    /Unsupported TriggerType/i
  );
  assert.throws(() => IPCValidation.AlertRuleUpdatePayload('nope'), /must be an object/i);
});

test('IPCValidation alert payloads accept multiple trigger types', () => {
  const created = IPCValidation.AlertRuleCreatePayload({
    Title: 'Online or offline',
    Scope: {},
    TriggerTypes: ['CLIENT_ONLINE', 'CLIENT_OFFLINE', 'CLIENT_ONLINE'],
    Actions: [{ Type: 'http-api', Settings: {} }],
    Enabled: true,
  });
  // Duplicates are collapsed, order preserved.
  assert.deepEqual(created.TriggerTypes, ['CLIENT_ONLINE', 'CLIENT_OFFLINE']);

  const updated = IPCValidation.AlertRuleUpdatePayload({
    TriggerTypes: ['APPLICATION_STARTED', 'APPLICATION_STOPPED'],
  });
  assert.deepEqual(updated.TriggerTypes, ['APPLICATION_STARTED', 'APPLICATION_STOPPED']);

  // An empty selection is rejected, as is a bad entry within an otherwise-valid list.
  assert.throws(
    () =>
      IPCValidation.AlertRuleCreatePayload({
        Title: 'Empty triggers',
        Scope: {},
        TriggerTypes: [],
        Actions: [{ Type: 'http-api', Settings: {} }],
      }),
    /At least one TriggerType is required/i
  );
  assert.throws(
    () => IPCValidation.AlertRuleUpdatePayload({ TriggerTypes: ['CLIENT_ONLINE', 'NOPE'] }),
    /Unsupported TriggerType/i
  );
});

test('IPCValidation alert payloads accept critical USB trigger types', () => {
  const created = IPCValidation.AlertRuleCreatePayload({
    Title: 'Critical USB connected',
    Scope: {},
    TriggerType: 'CRITICAL_USB_DEVICE_CONNECTED',
    Actions: [{ Type: 'http-api', Settings: {} }],
    Enabled: true,
  });
  assert.deepEqual(created.TriggerTypes, ['CRITICAL_USB_DEVICE_CONNECTED']);

  const updated = IPCValidation.AlertRuleUpdatePayload({
    TriggerType: 'CRITICAL_USB_DEVICE_DISCONNECTED',
  });
  assert.deepEqual(updated.TriggerTypes, ['CRITICAL_USB_DEVICE_DISCONNECTED']);
});

test('IPCValidation alert payloads accept non-critical USB trigger types', () => {
  const created = IPCValidation.AlertRuleCreatePayload({
    Title: 'Non-critical USB connected',
    Scope: {},
    TriggerType: 'NON_CRITICAL_USB_DEVICE_CONNECTED',
    Actions: [{ Type: 'http-api', Settings: {} }],
    Enabled: true,
  });
  assert.deepEqual(created.TriggerTypes, ['NON_CRITICAL_USB_DEVICE_CONNECTED']);

  const updated = IPCValidation.AlertRuleUpdatePayload({
    TriggerType: 'NON_CRITICAL_USB_DEVICE_DISCONNECTED',
  });
  assert.deepEqual(updated.TriggerTypes, ['NON_CRITICAL_USB_DEVICE_DISCONNECTED']);
});

test('IPCValidation alert payloads accept application trigger types', () => {
  const created = IPCValidation.AlertRuleCreatePayload({
    Title: 'Application started',
    Scope: {},
    TriggerType: 'APPLICATION_STARTED',
    Actions: [{ Type: 'http-api', Settings: {} }],
    Enabled: true,
  });
  assert.deepEqual(created.TriggerTypes, ['APPLICATION_STARTED']);

  const updated = IPCValidation.AlertRuleUpdatePayload({
    TriggerType: 'CRITICAL_APPLICATION_STOPPED',
  });
  assert.deepEqual(updated.TriggerTypes, ['CRITICAL_APPLICATION_STOPPED']);
});
