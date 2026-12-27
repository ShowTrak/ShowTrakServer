// An action value that is given but is not a number is refused: acting on the
// default instead would do something nobody asked for.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { installModuleMocks, matchesModule } = require('./helpers/main-mocks');

test('a LivePremier Take with an unreadable screen number is refused, not sent to screen 1', async () => {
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
    const Result = await Manager.RunAction(
      'analogway-livepremier',
      { CheckID: 1, TargetID: 1, Address: '127.0.0.1', Settings },
      'transition.take',
      { Screen: 'S2' }
    );
    assert.deepEqual(asked, [], 'a Take was sent');
    assert.equal(Result.Success, false);
  } finally {
    restore();
    server.close();
  }
});
