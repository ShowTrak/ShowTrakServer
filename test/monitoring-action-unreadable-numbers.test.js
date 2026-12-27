// An action value that is given but is not a number is refused: acting on the
// default instead would do something nobody asked for.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { installModuleMocks, matchesModule } = require('./helpers/main-mocks');

test('a LivePremier Take with an unreadable or no screen number is refused, not sent to screen 1', async () => {
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const quiet = new Proxy({}, { get: () => () => {} });
  const restore = installModuleMocks([
    { match: matchesModule('electron'), value: {} },
    { match: matchesModule('electron/main'), value: {} },
    { match: (r) => /(^|\/)Logger$/.test(r), value: { CreateLogger: () => quiet } },
  ]);
  try {
    const { Manager } = require('../dist/Modules/MonitoringMethods');
    const Settings = {};
    for (const F of Manager.Get('analogway-livepremier').Settings || [])
      if (F.Default !== undefined) Settings[F.Key] = F.Default;
    Settings.Port = server.address().port;
    const Run = (ActionID, Params) =>
      Manager.RunAction(
        'analogway-livepremier',
        { CheckID: 1, TargetID: 1, Address: '127.0.0.1', Settings },
        ActionID,
        Params
      );
    for (const Params of [{ Screen: 'S2' }, {}, { Screen: '' }, { Screen: ' ' }, undefined]) {
      const Result = await Run('transition.take', Params);
      assert.deepEqual(asked, [], `a Take was sent for ${JSON.stringify(Params)}`);
      assert.deepEqual(Result, { Success: false, Error: 'Screen must be a number' });
    }
    for (const ActionID of ['memory.preview', 'memory.program']) {
      const Result = await Run(ActionID, { Memory: '5' });
      assert.deepEqual(asked, [], `${ActionID} was sent`);
      assert.deepEqual(Result, { Success: false, Error: 'Screens must be numbers' });
    }
    assert.equal((await Run('transition.take', { Screen: '2' })).Success, true);
    assert.match(asked.at(-1), /screens\/2\/take$/);
  } finally {
    restore();
    server.close();
  }
});
