// Alerts while the list of clients changes underneath them: a show is opened, a
// client is deleted or adopted again.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const { boot, settle } = require('../test-support/client-alerts-harness');
const RULES = ['CLIENT_OFFLINE', 'CLIENT_ONLINE', 'APPLICATION_NOT_RESPONDING'];
test.afterEach(() => mock.timers.reset());

// Opening a show while a client is connected: what ReinitializeSystem does, in
// its order, with the client's heartbeat landing between two of its steps.
for (const encrypted of [true, false]) {
  test(`opening a show raises no offline alert for a connected ${encrypted ? 'encrypted' : 'plain'} client`, async () => {
    const H = await boot({ rules: RULES });
    await H.Clients.Create('c1');
    // The namespace puts back what the connection said once (RestoreConnections).
    H.bus.on('ClientListLoaded', () => {
      void H.Clients.SetTransport('c1', { Encrypted: encrypted, Block: null });
    });
    await H.beat('c1');
    await settle();
    H.fired.length = 0;

    await H.Alerts.Reload();
    await H.beat('c1'); // clients beat once a second
    await settle();
    const Forget = (List) => {
      // what the bridge's fix does; absent in the shipped build
      if (H.Alerts.ForgetClient) for (const C of List) H.Alerts.ForgetClient(C.UUID);
    };
    await H.Clients.ClearCache();
    await H.beat('c1'); // read back from the database before the list is loaded
    const [, List] = await H.Clients.GetAll();
    await settle();
    Forget(List);
    await H.beat('c1');
    await settle();
    assert.deepEqual(H.fired, [], 'the client never went away');
  });
}
