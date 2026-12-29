const test = require('node:test');
const assert = require('node:assert/strict');
const { installModuleMocks, matchesModule } = require('./helpers/main-mocks');

// rpc.ts wraps Electron's ipcMain. Its single invariant: every RPC.handle(...)
// both (a) registers the handler with ipcMain.handle for the desktop surface
// AND (b) mirrors it into the shared handler-registry so the WebUI /ui
// namespace dispatches to the same function. We stub only `electron/main`.
test('RPC.handle mirrors into the handler registry and forwards to ipcMain', async () => {
  const ipcCalls = [];
  const electronStub = { ipcMain: { handle: (channel, fn) => ipcCalls.push({ channel, fn }) } };
  const restore = installModuleMocks([
    { match: matchesModule('electron/main'), value: electronStub },
    { match: matchesModule('electron'), value: electronStub },
  ]);
  try {
    const { RPC } = require('../dist/main/rpc');
    const { GetHandler, HasHandler } = require('../dist/main/handler-registry');

    const channel = 'GetAllGroups'; // a real InvokeChannel
    const fn = async () => [null, 'value'];
    RPC.handle(channel, fn);

    // (b) mirrored into the registry for the web surface
    assert.equal(HasHandler(channel), true);
    assert.equal(GetHandler(channel), fn);

    // (a) forwarded to ipcMain for the desktop surface, same channel. The
    // desktop gets the handler wrapped so its edits are labelled "Desktop" in
    // the audit log; the registry keeps the bare one (the Web UI and SDK label
    // their own).
    assert.equal(ipcCalls.length, 1);
    assert.equal(ipcCalls[0].channel, channel);
    assert.deepEqual(await ipcCalls[0].fn({}, 'arg'), [null, 'value']);

    const { CurrentAuditSource } = require('../dist/Modules/AuditLog/source');
    let Seen;
    RPC.handle('GetClient', async (_event, Arg) => {
      Seen = [CurrentAuditSource(), Arg];
      return null;
    });
    await ipcCalls[1].fn({}, 'uuid-1');
    assert.deepEqual(Seen, ['Desktop', 'uuid-1']);
    await GetHandler('GetClient')(null, 'uuid-2');
    assert.deepEqual(Seen, [null, 'uuid-2'], 'the registry handler carries no source of its own');
  } finally {
    restore();
  }
});

// RPC.on is for what a window sends many times a second. It answers nothing, so a
// handler that throws has nobody to tell; and it is for windows alone, so nothing
// of it reaches the registry the Web UI dispatches from.
test('RPC.on listens on ipcMain alone, and survives a handler that throws', () => {
  const listeners = {};
  const electronStub = {
    ipcMain: { handle() {}, on: (channel, fn) => (listeners[channel] = fn) },
  };
  const restore = installModuleMocks([
    { match: matchesModule('electron/main'), value: electronStub },
    { match: matchesModule('electron'), value: electronStub },
    {
      match: matchesModule('/Modules/Logger'),
      value: { CreateLogger: () => new Proxy({}, { get: () => () => {} }) },
    },
  ]);
  try {
    delete require.cache[require.resolve('../dist/main/rpc')];
    const { RPC } = require('../dist/main/rpc');
    const { HasHandler } = require('../dist/main/handler-registry');
    const seen = [];
    RPC.on('RemoteDesktop:Ack', (event, ...args) => {
      seen.push([event.sender, ...args]);
      if (args[1] === 'bad') throw new Error('no');
    });
    assert.equal(HasHandler('RemoteDesktop:Ack'), false);
    const listener = listeners['RemoteDesktop:Ack'];
    assert.doesNotThrow(() => listener({ sender: 1 }, 'r1', 'bad'));
    assert.equal(listener({ sender: 1 }, 'r1', 5), undefined);
    assert.deepEqual(seen, [
      [1, 'r1', 'bad'],
      [1, 'r1', 5],
    ]);
  } finally {
    restore();
  }
});
