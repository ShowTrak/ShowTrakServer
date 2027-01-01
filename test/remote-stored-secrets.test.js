// Passwords, tokens and webhook addresses on the remote surfaces (the Web UI and
// ShowTrak Remote): they leave as a placeholder, and saving keeps, replaces or
// clears the stored value (dist/Modules/RemoteAccess/stored-secrets.js).
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadWithMocks, serverPath, loggerStub } = require('../test-support/server-module-harness');
const { loadWebUi, makeUiIo, connectUiSocket } = require('../test-support/webui-namespace-harness');
const {
  createSdkNamespaceHarness,
  deviceSocket,
  handshake,
} = require('../test-support/sdk-namespace-harness');
const { MaskSecrets, RestoreSecrets } = require('../dist/Modules/RemoteAccess/stored-secrets');
const { Manager: MonitoringMethods } = require('../dist/Modules/MonitoringMethods');
const { Manager: AlertActions } = require('../dist/Modules/AlertActions');

const COMMUNITY = 'S3cret-community';
const HOOK = 'https://hooks.example.test/S3cret-hook';
const TOKEN = '123:S3cret-token';

const Monitor = () => ({
  TargetID: 4,
  Nickname: 'UPS',
  Checks: [{ CheckID: 9, Method: 'snmp-ups', Settings: { Community: COMMUNITY, Port: 161 } }],
});
const Rule = () => ({
  RuleID: 2,
  Title: 'Rule',
  Actions: [
    { Type: 'slack-webhook', Settings: { WebhookURL: HOOK, Username: 'ShowTrak' } },
    { Type: 'telegram-bot', Settings: { BotToken: TOKEN, ChatID: '7' } },
  ],
});

test('a monitor or rule saved as it was given keeps its secrets, in any order', () => {
  const [Shown] = MaskSecrets('GetAllMonitoringTargets', [Monitor()]);
  assert.match(Shown.Checks[0].Settings.Community, /^\[stored, not shown: /);
  assert.equal(Shown.Checks[0].Settings.Port, 161);
  assert.deepEqual(RestoreSecrets('UpdateMonitoringTarget', [4, Shown]), [4, Monitor()]);

  const [, ShownRule] = MaskSecrets('GetAlertRule', [null, Rule()]);
  assert.doesNotMatch(JSON.stringify(ShownRule), /S3cret/);
  ShownRule.Actions.reverse();
  const [, Saved] = RestoreSecrets('UpdateAlertRule', [2, ShownRule]);
  assert.deepEqual(Saved.Actions, Rule().Actions.reverse());
});

test('typing replaces a stored secret, and an empty field clears it', () => {
  const [Shown] = MaskSecrets('GetAllMonitoringTargets', [Monitor()]);
  const Placeholder = Shown.Checks[0].Settings.Community;
  const Save = (Community) => {
    const Sent = { Checks: [{ Method: 'snmp-ups', Settings: { Community } }] };
    return RestoreSecrets('UpdateMonitoringTarget', [4, Sent])[1].Checks[0].Settings.Community;
  };
  assert.equal(Save('new one'), 'new one');
  assert.equal(Save(''), '');
  assert.equal(Save(`${Placeholder}new one`), 'new one', 'typed after the dots');
  assert.throws(() => Save(Placeholder.slice(0, -2)), /clear the field first/);
  assert.throws(() => Save('[stored, not shown: 00000000]'), /was restarted/);
});

test('every secret setting is text, so that a placeholder fits in it', () => {
  const Types = [...MonitoringMethods.GetAll(), ...AlertActions.GetAll()];
  let Checked = 0;
  for (const Type of Types) {
    for (const Field of Type.Settings.filter((Entry) => Entry.Sensitive)) {
      assert.equal(typeof Field.Default, 'string', `${Type.ID}.${Field.Key}`);
      Checked += 1;
    }
  }
  assert.ok(Checked > 10);
  const Unmarked = AlertActions.GetAll().flatMap((Type) =>
    Type.Settings.filter((F) => /token|webhook|password|secret/i.test(F.Key) && !F.Sensitive)
  );
  assert.deepEqual(Unmarked, []);
});

test('the debug panel of a check does not show the community string', async () => {
  const Method = MonitoringMethods.Get('snmp-ups');
  const Html = Method.Debug(
    { Success: false, Error: 'timeout' },
    { Address: '10.0.0.20', Settings: { Community: COMMUNITY } }
  );
  assert.match(Html, /S3cret-community/, 'the desktop shows it');
  const [, Shown] = MaskSecrets('GetMonitoringCheckDebug', [null, { Html }]);
  assert.doesNotMatch(Shown.Html, /S3cret/);
  assert.match(Shown.Html, /stored, not shown/);
});

test('a browser is never sent a secret, and what it saves reaches the handler whole', async () => {
  const sinks = [];
  const saved = [];
  const { SetupWebUiNamespace } = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      WEBUI_ALLOW_MONITORING_MANAGEMENT: true,
    },
    {
      mode: 'EDIT',
      sinks,
      handlers: {
        GetMonitoringTarget: async () => [null, Monitor()],
        UpdateMonitoringTarget: async (_event, ID, Data) => {
          saved.push(Data);
          return [null, Monitor()];
        },
      },
    }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);
  sinks[0]('SetFullMonitoringTargetList', [Monitor()]);
  sinks[0]('MonitoringTargetUpdated', Monitor());
  sinks[0]('SetFullAlertRuleList', [Rule()]);

  const Trigger = (channel, ...args) =>
    new Promise((resolve) => socket.trigger('rpc', channel, args, resolve));
  const Got = await Trigger('GetMonitoringTarget', 4);
  assert.doesNotMatch(JSON.stringify([Got, socket.emitted]), /S3cret/);
  const Answer = await Trigger('UpdateMonitoringTarget', 4, Got.result[1]);
  assert.doesNotMatch(JSON.stringify(Answer), /S3cret/);
  assert.equal(saved[0].Checks[0].Settings.Community, COMMUNITY);

  Got.result[1].Checks[0].Settings.Community = '[stored, not shown: 00000000]';
  const Refused = await Trigger('UpdateMonitoringTarget', 4, Got.result[1]);
  assert.match(Refused.result[0], /was restarted/);
  assert.equal(saved.length, 1);
});

test('ShowTrak Remote is never sent a secret, on connecting or later', async () => {
  let state = {};
  const { freshState, boot } = createSdkNamespaceHarness(() => state);
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.alertRules = [Rule()];
  const { NS, push } = boot();
  const Socket = deviceSocket();
  NS.socketSet.add(Socket);
  await handshake(NS, Socket);
  await NS.connectionHandler(Socket);
  push('SetFullAlertRuleList', [Rule()]);
  push('SetFullMonitoringTargetList', [Monitor()]);
  push('MonitoringTargetUpdated', Monitor());

  const Rules = Socket.emitted.filter(([Event]) => Event === 'SetFullAlertRuleList');
  assert.equal(Rules.length, 2);
  assert.match(Rules[1][1][0].Actions[0].Settings.WebhookURL, /^\[stored, not shown: /);
  assert.doesNotMatch(JSON.stringify(Socket.emitted), /S3cret/);
});

test('what an alert says about a monitor holds no password', async () => {
  const Seen = [];
  const Rules = ['CLIENT_OFFLINE', 'CLIENT_ONLINE', 'CLIENT_DEGRADED'].map((TriggerType, I) => ({
    RuleID: I + 1,
    Title: TriggerType,
    Scope: JSON.stringify({ Workspace: true, Groups: [], Clients: ['check:9'] }),
    TriggerType,
    TriggerConfig: '{}',
    Actions: JSON.stringify([{ Type: 'http-api', Settings: { Route: '/x' } }]),
    Enabled: 1,
  }));
  const { Manager } = loadWithMocks(serverPath('../AlertsManager/index.js'), {
    '../Logger': loggerStub,
    '../DB': {
      Manager: {
        All: async () => [null, Rules],
        Run: async () => [null, { changes: 1 }],
        RunWithoutDirtyTracking: async () => [null, { changes: 1 }],
      },
    },
    '../AlertActions': {
      Manager: {
        GetAll: () => [],
        Execute: async (_Action, Context) => {
          Seen.push(Context);
          return { Success: true };
        },
      },
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../Utils': require('../dist/Modules/Utils'),
  });
  await Manager.Init();
  let LastChecked = 0;
  const State = (Online, Degraded, CheckDegraded = Degraded) => {
    LastChecked += 1;
    const Target = { ...Monitor(), Online, Degraded, LastChecked };
    Target.Checks[0] = { ...Target.Checks[0], Online, Degraded: CheckDegraded, LastChecked };
    return Manager.HandleMonitoringTargetUpdated(Target);
  };
  await State(true, false);
  await State(true, true);
  await State(false, false);
  await State(true, false);
  // Already degraded by another check when this one goes wrong too.
  await State(true, true, false);
  await State(true, true, true);
  assert.ok(Seen.length >= 3, `${Seen.length} alerts`);
  assert.ok(Seen.some((Context) => Context.RawData.Checks));
  assert.ok(Seen.some((Context) => Context.RawData.Settings));
  assert.ok(Seen.some((Context) => Context.CheckName && Context.RawData.Checks));
  assert.doesNotMatch(JSON.stringify(Seen), /S3cret/);
});
