// RemoteDeviceManager: the pairing lifecycle for ShowTrak Remote devices.
//
// Two secrets with deliberately different lifetimes live in this module, and the
// tests are weighted accordingly:
//
//   The device token is what a paired phone authenticates with forever after. It
//   must never be stored in plaintext, and it must be returned to the caller
//   exactly once; there is no path that can recover it afterwards.
//
//   The pairing code is displayed on a screen anyone in the room can see, so it
//   has to be single-use and short-lived. "Single-use" is the load-bearing half:
//   a photograph of the QR is worthless the moment the first device redeems it.
//
// The devices are kept in a file of the installation, taken over once from the
// show that was open when they moved out of it.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { makeUnreadable } = require('../test-support/unreadable-file');

const MODULE_PATH = path.join(
  __dirname,
  '..',
  'dist',
  'Modules',
  'RemoteDeviceManager',
  'index.js'
);

const loggerStub = {
  CreateLogger: () => ({
    log: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    success: () => {},
    database: () => {},
    databaseError: () => {},
  }),
};

// One installation, with a Storage folder of its own. `rows` are the devices paired
// in the show that is open.
function load(t, { rows = [], Dir = null } = {}) {
  const Storage = Dir || fs.mkdtempSync(path.join(os.tmpdir(), 'st-remote-devices-'));
  t.after(() => fs.rmSync(Storage, { recursive: true, force: true }));
  const File = path.join(Storage, 'remote-devices.json');
  const Mod = loadWithMocks(MODULE_PATH, {
    '../Logger': loggerStub,
    '../AppData': { Manager: { GetStorageDirectory: () => Storage } },
    '../AuditLog/edits': { RecordEdit: () => {} },
    '../DB': {
      Manager: { Ready: async () => {}, All: async () => (rows ? [null, rows] : ['busy', null]) },
    },
    '../UUID': { Manager: { Generate: () => crypto.randomUUID() } },
  });
  return { Mod, File, Dir: Storage, stored: () => JSON.parse(fs.readFileSync(File, 'utf8')) };
}

const hash = (Token) => crypto.createHash('sha256').update(Token, 'utf8').digest('hex');
const device = (Token, DeviceID = 'device-1') => ({
  DeviceID,
  TokenHash: hash(Token),
  DeviceName: 'iPhone',
  Platform: 'ios',
  PairedAt: 1,
  LastSeenAt: null,
});

// --- Kept with the installation ----------------------------------------------

test('a device paired in the show open at the update stays paired in every show', async (t) => {
  const First = load(t, { rows: [device('from-the-show')] });
  await First.Mod.Manager.Init();

  // Restarted with another show, which has devices of its own.
  const Later = load(t, { Dir: First.Dir, rows: [device('other-show', 'device-9')] });
  await Later.Mod.Manager.Init();
  assert.equal((await Later.Mod.Manager.Verify('from-the-show')).DeviceID, 'device-1');
  assert.equal(await Later.Mod.Manager.Verify('other-show'), null);

  // One that was revoked does not come back with a show that still lists it.
  await Later.Mod.Manager.RevokeAll();
  const Again = load(t, { Dir: First.Dir, rows: [device('from-the-show')] });
  assert.equal(await Again.Mod.Manager.Verify('from-the-show'), null);
});

test('devices that cannot be read are not taken for devices that are not paired', async (t) => {
  // "Not paired" makes the app forget its token for good.
  const NoShow = load(t, { rows: null });
  await assert.rejects(NoShow.Mod.Manager.Verify('from-the-show'));
  assert.equal(fs.existsSync(NoShow.File), false, 'the show is asked again the next time');

  const Installed = load(t, { rows: [device('from-the-show')] });
  await Installed.Mod.Manager.Init();
  makeUnreadable(t, Installed.File);
  await assert.rejects(Installed.Mod.Manager.Verify('from-the-show'));
});

// --- Device tokens -----------------------------------------------------------

test('pairing persists only the hash of the token it returns', async (t) => {
  const { Mod, stored } = load(t);
  const [Err, Paired] = await Mod.Manager.Pair('Stage Tablet', 'ios');

  assert.equal(Err, null);
  assert.ok(Paired.DeviceToken, 'no token was handed back');

  const [{ TokenHash }] = stored();
  assert.equal(JSON.stringify(stored()).includes(Paired.DeviceToken), false, 'the plaintext token');
  assert.equal(
    TokenHash,
    crypto.createHash('sha256').update(Paired.DeviceToken, 'utf8').digest('hex')
  );
});

test('a minted token has full entropy, not a truncated or predictable one', async (t) => {
  // 32 bytes = 256 bits, hex-encoded. This is asserted because the token is the
  // ONLY thing standing between a stranger on the show LAN and full control once
  // pairing is over, and because a "tidier" shorter token is an easy, silent
  // regression to introduce.
  const { Mod } = load(t);
  const [, First] = await Mod.Manager.Pair('A', 'ios');
  const [, Second] = await Mod.Manager.Pair('B', 'ios');

  assert.equal(First.DeviceToken.length, 64);
  assert.match(First.DeviceToken, /^[0-9a-f]+$/);
  assert.notEqual(First.DeviceToken, Second.DeviceToken);
});

test('a device name is clamped and stripped of control characters', async (t) => {
  // Attacker-controlled text that gets rendered in the settings device list. The
  // ANSI escape matters as much as the tab: the pane is not the only place this
  // string is written; it also reaches the log.
  const { Mod, stored } = load(t);
  await Mod.Manager.Pair('Stage\tTablet\u001b[31m', 'ios');
  assert.equal(stored()[0].DeviceName, 'StageTablet[31m');

  await Mod.Manager.Pair('x'.repeat(500), 'ios');
  assert.equal(stored()[1].DeviceName.length, 64);
});

test('a blank device name still yields something identifiable in the revoke list', async (t) => {
  // A blank row would be unrevokable in practice: the operator could not tell
  // which device they were removing.
  const { Mod, stored } = load(t);
  await Mod.Manager.Pair('   ', 'ios');
  assert.equal(stored()[0].DeviceName, 'Unnamed Device');
});

test('an unrecognised platform is discarded rather than stored', async (t) => {
  const { Mod, stored } = load(t);
  await Mod.Manager.Pair('Phone', 'ios');
  await Mod.Manager.Pair('Phone', 'WINDOWS');
  assert.equal(stored()[0].Platform, 'ios');
  assert.equal(stored()[1].Platform, null);
});

test('a failed write reports a failure instead of a token that authenticates nothing', async (t) => {
  const { Mod, Dir } = load(t);
  await Mod.Manager.Init();
  fs.rmSync(Dir, { recursive: true });
  fs.writeFileSync(Dir, 'not a folder');
  const [Err, Paired] = await Mod.Manager.Pair('Phone', 'ios');
  assert.match(String(Err), /Failed to pair/);
  assert.equal(Paired, null);
});

test('verify resolves a token by its hash and touches LastSeenAt', async (t) => {
  const { Mod, stored } = load(t, { rows: [device('a'.repeat(64))] });
  const Device = await Mod.Manager.Verify('a'.repeat(64));
  assert.equal(Device.DeviceID, 'device-1');
  assert.ok(stored()[0].LastSeenAt > 0);
});

test('an unknown token resolves to null rather than throwing', async (t) => {
  const { Mod } = load(t);
  assert.equal(await Mod.Manager.Verify('nope'), null);
  assert.equal(await Mod.Manager.Verify(''), null);
  assert.equal(await Mod.Manager.Verify(undefined), null);
});

// --- Pairing codes -----------------------------------------------------------

test('a pairing code is redeemable exactly once', async (t) => {
  const { Mod } = load(t);
  const { Code } = Mod.Manager.IssuePairingCode();

  assert.equal(Mod.Manager.RedeemPairingCode(Code), true);
  assert.equal(
    Mod.Manager.RedeemPairingCode(Code),
    false,
    'a photographed QR stayed valid after being used'
  );
});

test('issuing a new code invalidates the previous one', async (t) => {
  // The settings pane only ever shows one QR. Leaving older codes live would
  // widen the window for no benefit.
  const { Mod } = load(t);
  const { Code: First } = Mod.Manager.IssuePairingCode();
  Mod.Manager.IssuePairingCode();

  assert.equal(Mod.Manager.RedeemPairingCode(First), false);
});

test('a pairing code expires on its own', async (t) => {
  const { Mod } = load(t);
  const { Code } = Mod.Manager.IssuePairingCode();

  mock.timers.enable({ apis: ['Date'], now: Date.now() + Mod.PAIRING_CODE_TTL_MS + 1000 });
  try {
    assert.equal(Mod.Manager.RedeemPairingCode(Code), false);
  } finally {
    mock.timers.reset();
  }
});

test('clearing codes makes a displayed QR immediately worthless', async (t) => {
  const { Mod } = load(t);
  const { Code } = Mod.Manager.IssuePairingCode();
  Mod.Manager.ClearPairingCodes();

  assert.equal(Mod.Manager.RedeemPairingCode(Code), false);
});

test('a junk pairing code is rejected without throwing', async (t) => {
  const { Mod } = load(t);
  Mod.Manager.IssuePairingCode();

  assert.equal(Mod.Manager.RedeemPairingCode(''), false);
  assert.equal(Mod.Manager.RedeemPairingCode(undefined), false);
  assert.equal(Mod.Manager.RedeemPairingCode({}), false);
});

// --- Listing and revocation --------------------------------------------------

test('the device list never carries a token or its hash', async (t) => {
  const Rows = [
    {
      DeviceID: 'device-1',
      TokenHash: 'deadbeef',
      DeviceName: 'iPhone',
      Platform: 'ios',
      PairedAt: 10,
      LastSeenAt: 20,
    },
  ];
  const { Mod } = load(t, { rows: Rows });

  const [Err, Devices] = await Mod.Manager.GetAll();
  assert.equal(Err, null);
  assert.deepEqual(Object.keys(Devices[0]).sort(), [
    'DeviceID',
    'DeviceName',
    'LastSeenAt',
    'PairedAt',
    'Platform',
  ]);
});

test('revoke refuses a blank device id, and returns the id it removed so that session can be ejected', async (t) => {
  const { Mod, stored } = load(t, { rows: [device('one'), device('two', 'device-2')] });
  assert.match(String((await Mod.Manager.Revoke(''))[0]), /No device specified/);
  assert.deepEqual(await Mod.Manager.Revoke('device-1'), [null, 'device-1']);
  assert.deepEqual(
    stored().map((Row) => Row.DeviceID),
    ['device-2']
  );
  assert.equal(await Mod.Manager.Verify('one'), null);
});
