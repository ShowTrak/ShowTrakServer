const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');

const {
  createSdkNamespaceHarness,
  fakeSocket,
  handshake,
} = require('../test-support/sdk-namespace-harness');

// Exercises src/Modules/Server/sdk-namespace.ts: the `/sdk` Socket.IO namespace.
//
// This is the EXTERNAL integration surface: the published @showtrak/server-sdk
// package, the Companion module, and anything else an operator wires up connect
// here to drive a live show. That makes two things worth testing hard.
//
//   1. The handshake is the ONLY gate. Unlike the Web UI namespace there is no
//      second per-command capability check: once a socket is connected it can
//      send `system.shutdownForce`. So every path that reaches `next()` without
//      an error is a path that hands out full control of the instance.
//
//   2. The push allowlist and the command map ARE the published contract. A
//      renamed channel or a dropped command silently breaks every integration
//      out in the field, with no compiler to catch it; the SDK is a separate
//      package on a separate release cycle.
//
// Only the managers, ControlService and the renderer bus are stubbed. The REAL
// serializers run, and the real `PasscodeMatches` from webui-namespace performs
// the constant-time comparison.
//
// This file covers the handshake gate, its throttle, ShowTrak Remote pairing,
// revocation and key generation. The push contract, initial state and Web UI
// parity pushes are in sdk-namespace-push.test.js; the rpc bridge, commands and
// live levels in sdk-namespace-commands.test.js. The stubs all three share are
// in test-support/sdk-namespace-harness.js.

let state;
const { freshState, boot } = createSdkNamespaceHarness(() => state);

test.beforeEach(() => {
  state = freshState();
});

// --- The handshake gate -----------------------------------------------------

test('a correct API key is accepted', async () => {
  const { NS } = boot();
  const Err = await handshake(NS, fakeSocket({ apiKey: 'a'.repeat(48) }));
  assert.equal(Err, null);
});

test('a wrong API key is refused', async () => {
  const { NS } = boot();
  const Err = await handshake(NS, fakeSocket({ apiKey: 'b'.repeat(48) }));
  assert.match(String(Err.message), /Unauthorized/);
});

test('a key of the wrong LENGTH is refused rather than crashing the compare', async () => {
  // timingSafeEqual throws on mismatched buffer lengths. PasscodeMatches hashes
  // both sides first so the lengths always agree; if that ever changes, every
  // handshake with a short key would fall into the catch and return
  // 'Auth failed' instead of a clean rejection.
  const { NS } = boot();
  const Err = await handshake(NS, fakeSocket({ apiKey: 'short' }));
  assert.match(String(Err.message), /Unauthorized/);
});

test('a missing or empty key is refused', async () => {
  for (const Key of [undefined, '', null]) {
    const { NS } = boot();
    const Err = await handshake(NS, fakeSocket({ apiKey: Key }));
    assert.ok(Err, `key ${JSON.stringify(Key)} was accepted`);
  }
});

test('a key that could not be generated refuses every connection', async () => {
  // Fail closed: no usable key must never mean "no auth required". Reached when
  // the first-boot generation cannot persist (locked or read-only settings), so
  // the write failure is what the mock models.
  state = freshState();
  state.settings.SDK_API_KEY = '';
  state.settingsSetThrows = true;
  const { NS } = boot();
  const Err = await handshake(NS, fakeSocket({ apiKey: '' }));
  assert.match(String(Err.message), /not configured/i);
});

test('a whitespace-only configured key counts as not configured', async () => {
  state = freshState();
  state.settings.SDK_API_KEY = '   ';
  state.settingsSetThrows = true;
  const { NS } = boot();
  const Err = await handshake(NS, fakeSocket({ apiKey: '   ' }));
  assert.match(String(Err.message), /not configured/i);
});

test('while the SDK API is off a connection is dropped without an answer', async (t) => {
  // Told that it is refused, an SDK (1.8.1 and earlier) stops for good: Companion
  // stayed dead after the switch was turned off and on again. One whose connection
  // only closes tries again by itself.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  state = freshState();
  state.settings.SDK_API_ENABLED = 0;
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  const { NS } = boot();
  for (const Options of [
    { apiKey: 'a'.repeat(48) },
    { apiKey: 'wrong' },
    { auth: { deviceToken: 'good-token' } },
  ]) {
    const Socket = fakeSocket(Options);
    let Closed = false;
    Socket.conn = { close: () => (Closed = true) };
    let Answered = false;
    void NS.middleware(Socket, () => (Answered = true));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(Closed, false, 'it retries at once if it is dropped at once');
    t.mock.timers.tick(5000);
    assert.equal(Closed, true);
    assert.equal(Answered, false);
  }
});

test('a device that asks to pair while the SDK API is off is told so', async () => {
  // One attempt, with somebody waiting for the outcome.
  state = freshState();
  state.settings.SDK_API_ENABLED = 0;
  const { NS } = boot();
  const Err = await handshake(NS, fakeSocket({ auth: { pair: true } }));
  assert.match(String(Err.message), /SDK API is disabled/);
});

test('an unset enabled flag defaults to ON', async () => {
  // Existing installs have no SDK_API_ENABLED row; they must keep working.
  state = freshState();
  delete state.settings.SDK_API_ENABLED;
  const { NS } = boot();
  assert.equal(await handshake(NS, fakeSocket({ apiKey: 'a'.repeat(48) })), null);
});

test('settings being unreadable refuses the connection instead of opening it', async () => {
  // GetSdkConfig swallows the error and falls back to Enabled:true with an EMPTY
  // key, which then trips the not-configured guard. Verifying the fallback is
  // closed, not open.
  state = freshState();
  state.settingsGetThrows = true;
  const { NS } = boot();
  const Err = await handshake(NS, fakeSocket({ apiKey: 'a'.repeat(48) }));
  assert.ok(Err);
});

test('a socket with no handshake address is still handled', async () => {
  const { NS } = boot();
  const Socket = fakeSocket({ apiKey: 'a'.repeat(48) });
  Socket.handshake.address = '';
  assert.equal(await handshake(NS, Socket), null);
});

// --- Throttle ---------------------------------------------------------------

test('sustained failures from one IP eventually arm a lockout', async () => {
  const { NS } = boot();

  // The threshold is deliberately generous (the key is 192-bit, so this is an
  // abuse backstop, not a brute-force defence).
  let Locked = null;
  for (let i = 0; i < 120 && !Locked; i++) {
    const Err = await handshake(NS, fakeSocket({ apiKey: 'wrong' }));
    if (/Try again in/.test(String(Err.message))) Locked = Err;
  }

  assert.ok(Locked, 'the throttle never engaged');
  assert.match(String(Locked.message), /Try again in \d+s/);
});

test('the lockout is per IP, not global', async () => {
  // A misconfigured integration on one machine must not lock the operator's
  // Companion box out of the show.
  const { NS } = boot();
  for (let i = 0; i < 120; i++) {
    await handshake(NS, fakeSocket({ address: '10.0.0.5', apiKey: 'wrong' }));
  }

  const Err = await handshake(NS, fakeSocket({ address: '10.0.0.6', apiKey: 'a'.repeat(48) }));
  assert.equal(Err, null, 'a second IP was caught by the first IP’s lockout');
});

test('a successful handshake clears that IP’s failure record', async () => {
  // A client that had the wrong key in its config and then got it right must not
  // stay part-way to a lockout.
  const { NS } = boot();
  for (let i = 0; i < 90; i++) {
    await handshake(NS, fakeSocket({ apiKey: 'wrong' }));
  }
  assert.equal(await handshake(NS, fakeSocket({ apiKey: 'a'.repeat(48) })), null);

  // Another 90 failures must therefore still be under the threshold.
  let Locked = false;
  for (let i = 0; i < 90; i++) {
    const Err = await handshake(NS, fakeSocket({ apiKey: 'wrong' }));
    if (/Try again in/.test(String(Err.message))) Locked = true;
  }
  assert.equal(Locked, false, 'the counter was not reset by the successful handshake');
});

test('a lockout expires on its own and the IP is let back in', async () => {
  // No timer sits behind the throttle: the map is swept lazily on each
  // handshake, which is also what keeps it bounded to currently-active IPs on a
  // long-running server. Time is faked because the cool-off is five minutes.
  const { NS } = boot();

  let Locked = false;
  for (let i = 0; i < 150 && !Locked; i++) {
    const Err = await handshake(NS, fakeSocket({ apiKey: 'wrong' }));
    Locked = /Try again in/.test(String(Err.message));
  }
  assert.ok(Locked);

  // Past both the 5-minute cool-off and the 60s counting window, so the record
  // is evicted rather than merely ignored. Seeded from the real clock, since the
  // lockout that was just armed is stamped in real epoch time.
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 60 * 1000 });
  try {
    assert.equal(
      await handshake(NS, fakeSocket({ apiKey: 'a'.repeat(48) })),
      null,
      'the lockout outlived its cool-off'
    );
  } finally {
    mock.timers.reset();
  }
});

test('a refused connection never runs the throttle for a disabled or unconfigured API', async () => {
  // Neither is the caller's fault, so neither should count toward a lockout;
  // otherwise turning the feature on would leave clients locked out.
  state = freshState();
  state.settings.SDK_API_KEY = '';
  state.settingsSetThrows = true;
  const { NS } = boot();
  for (let i = 0; i < 150; i++) {
    const Err = await handshake(NS, fakeSocket({ apiKey: 'anything' }));
    assert.match(String(Err.message), /not configured/i);
  }
});

// --- ShowTrak Remote pairing -------------------------------------------------
//
// The second credential this namespace accepts. Unlike the API key (which is
// copied into a config file once and never typed), a device pairs against the
// 4-digit workspace PIN, so the tests below care as much about what is REFUSED,
// and how fast, as about what succeeds.

test('a device pairs with the correct workspace PIN and is handed a token', async () => {
  state = freshState();
  state.settings.WEBUI_PASSWORD_PROTECTION_ENABLED = 1;
  state.settings.WEBUI_PASSWORD = '4321';
  const { NS } = boot();

  const Socket = fakeSocket({
    auth: { pair: true, pin: '4321', deviceName: "Tom's iPhone", platform: 'ios' },
  });
  assert.equal(await handshake(NS, Socket), null);
  assert.equal(Socket.AuthMode, 'device');
  assert.deepEqual(state.pairCalls, [["Tom's iPhone", 'ios']]);

  // The plaintext token exists in exactly one place, for exactly one moment: it
  // is emitted on connection and cleared. Only its hash was persisted, so if this
  // emit is lost the device can never authenticate again.
  await NS.connectionHandler(Socket);
  const Paired = Socket.emitted.find(([Event]) => Event === 'paired');
  assert.ok(Paired, 'the minted token was never handed to the device');
  assert.deepEqual(Paired[1], { deviceId: 'device-1', deviceToken: 'minted-token' });
  assert.equal(Socket.PendingDeviceToken, null, 'the token outlived its emit');
});

test('a device pairing with the wrong PIN is refused and never reaches the manager', async () => {
  state = freshState();
  state.settings.WEBUI_PASSWORD_PROTECTION_ENABLED = 1;
  state.settings.WEBUI_PASSWORD = '4321';
  const { NS } = boot();

  const Err = await handshake(NS, fakeSocket({ auth: { pair: true, pin: '0000' } }));
  assert.match(String(Err.message), /Unauthorized/);
  assert.deepEqual(state.pairCalls, [], 'a device was paired despite a wrong PIN');
});

test('a device pairs with no PIN when passcode protection is off', async () => {
  // Mirrors the Web UI, which lets a browser straight in under the same setting.
  // The operator has chosen an open workspace; Remote must not invent a second
  // rule the rest of the product does not enforce.
  state = freshState();
  state.settings.WEBUI_PASSWORD_PROTECTION_ENABLED = 0;
  const { NS } = boot();

  const Socket = fakeSocket({ auth: { pair: true, deviceName: 'Stage Tablet' } });
  assert.equal(await handshake(NS, Socket), null);
  assert.equal(Socket.AuthMode, 'device');
});

test('protection enabled with a blank passcode is not protection', async () => {
  // The Web UI applies exactly this rule (RequireAuth = enabled && length > 0).
  // Diverging would mean prompting for a PIN the server never checks.
  state = freshState();
  state.settings.WEBUI_PASSWORD_PROTECTION_ENABLED = 1;
  state.settings.WEBUI_PASSWORD = '   ';
  const { NS } = boot();

  assert.equal(await handshake(NS, fakeSocket({ auth: { pair: true } })), null);
});

test('wrong PINs from any address lock pairing out, and only that', async () => {
  state = freshState();
  state.settings.WEBUI_PASSWORD_PROTECTION_ENABLED = 1;
  state.settings.WEBUI_PASSWORD = '4321';
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  state.validPairingCodes.add('scanned');
  const { NS } = boot();
  const Pair = (auth, address = '10.0.0.5') =>
    handshake(NS, fakeSocket({ address, auth: { pair: true, ...auth } }));

  // A workspace that may have no PIN is asked without one: not a guess.
  for (let i = 0; i < 12; i++) assert.match((await Pair({})).message, /Unauthorized/);
  for (let i = 0; i < 10; i++) {
    assert.match((await Pair({ pin: `000${i}` }, `10.0.1.${i}`)).message, /Unauthorized/);
  }
  assert.match((await Pair({ pin: '4321' }, '10.0.2.1')).message, /Try again in \d+s/);
  assert.equal(state.audited.length, 10);

  assert.equal(await Pair({ pairingCode: 'scanned' }), null, 'a scanned code');
  assert.equal(await handshake(NS, fakeSocket({ apiKey: 'a'.repeat(48) })), null, 'an API key');
  const Paired = fakeSocket({ auth: { deviceToken: 'good-token' } });
  assert.equal(await handshake(NS, Paired), null, 'a paired device');
});

test('a paired device reconnects with its token', async () => {
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1', DeviceName: 'iPhone' };
  const { NS } = boot();

  const Socket = fakeSocket({ auth: { deviceToken: 'good-token' } });
  assert.equal(await handshake(NS, Socket), null);
  assert.equal(Socket.AuthMode, 'device');
  assert.equal(Socket.DeviceID, 'device-1');
  assert.deepEqual(state.verifyCalls, ['good-token']);
});

test('a revoked token is refused with a reason the app can act on', async () => {
  // Distinct from 'Unauthorized' on purpose: the app has to be able to tell
  // "forget this credential and re-pair" from "the server refused me", or it
  // retries a dead token forever.
  const { NS } = boot();
  const Err = await handshake(NS, fakeSocket({ auth: { deviceToken: 'revoked' } }));
  assert.match(String(Err.message), /Device revoked/);
});

test('a valid pairing code stands in for the PIN, and is only good once', async () => {
  state = freshState();
  state.settings.WEBUI_PASSWORD_PROTECTION_ENABLED = 1;
  state.settings.WEBUI_PASSWORD = '4321';
  state.validPairingCodes.add('scanned-code');
  const { NS } = boot();

  assert.equal(
    await handshake(NS, fakeSocket({ auth: { pair: true, pairingCode: 'scanned-code' } })),
    null
  );

  // The manager consumes the code on redemption; a photograph of the QR is
  // therefore worthless the moment the first device uses it.
  state.validPairingCodes.delete('scanned-code');
  const Err = await handshake(
    NS,
    fakeSocket({ auth: { pair: true, pairingCode: 'scanned-code' } })
  );
  assert.match(String(Err.message), /Invalid or expired pairing code/);
});

test('pairing can be disabled without affecting integrations', async () => {
  // The point of the switch: an operator turning off phone pairing must not take
  // Companion down with it.
  state = freshState();
  state.settings.SDK_ALLOW_REMOTE_PAIRING = 0;
  const { NS } = boot();

  const Err = await handshake(NS, fakeSocket({ auth: { pair: true } }));
  assert.match(String(Err.message), /pairing is disabled/i);
  assert.equal(await handshake(NS, fakeSocket({ apiKey: 'a'.repeat(48) })), null);
});

test('an already-paired device keeps working after pairing is disabled', async () => {
  // "Allow pairing" means new pairings. A setting that also silently kicked out
  // every paired phone would do more than its name says; Revoke is the tool for
  // that, and it is per device.
  state = freshState();
  state.settings.SDK_ALLOW_REMOTE_PAIRING = 0;
  state.devicesByToken['good-token'] = { DeviceID: 'device-1', DeviceName: 'iPhone' };
  const { NS } = boot();

  assert.equal(await handshake(NS, fakeSocket({ auth: { deviceToken: 'good-token' } })), null);
});

test('a handshake presenting both a token and an API key is resolved as a device', async () => {
  // Fixed precedence, so a socket carrying more than one credential cannot shop
  // for whichever the server treats most generously.
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  const { NS } = boot();

  const Socket = fakeSocket({
    auth: { deviceToken: 'good-token', apiKey: 'a'.repeat(48) },
  });
  assert.equal(await handshake(NS, Socket), null);
  assert.equal(Socket.AuthMode, 'device');
});

test('an API key session is stamped as an integration, not a device', async () => {
  // Phase 0b gates the management bridge on this stamp. A Companion install
  // wants to fire cues, not delete groups, and must never inherit privileges its
  // holder never asked for.
  const { NS } = boot();
  const Socket = fakeSocket({ apiKey: 'a'.repeat(48) });
  assert.equal(await handshake(NS, Socket), null);
  assert.equal(Socket.AuthMode, 'apikey');
  assert.equal(Socket.DeviceID, null);
});

test('a socket presenting nothing at all is refused', async () => {
  const { NS } = boot();
  const Err = await handshake(NS, fakeSocket({ auth: {} }));
  assert.match(String(Err.message), /Unauthorized/);
});

// --- Revocation --------------------------------------------------------------

test('revoking a device ejects its live socket, not just its next handshake', async () => {
  // The reason an operator revokes is usually a phone that is out of their hands
  // RIGHT NOW. A connected socket never re-presents its credential, so without
  // this it would keep full control until it happened to reconnect.
  state = freshState();
  state.devicesByToken['good-token'] = { DeviceID: 'device-1' };
  const { NS, broadcast } = boot();

  const Device = fakeSocket({ id: 'device-sock', auth: { deviceToken: 'good-token' } });
  await handshake(NS, Device);
  const Integration = fakeSocket({ id: 'api-sock', apiKey: 'a'.repeat(48) });
  await handshake(NS, Integration);
  NS.socketSet.add(Device);
  NS.socketSet.add(Integration);

  broadcast.emit('RemoteDeviceRevoked', 'device-1');

  assert.equal(Device.disconnected, true, 'the revoked device kept its session');
  assert.ok(Device.emitted.some(([Event]) => Event === 'revoked'));
  assert.equal(Integration.disconnected, false, 'an integration was caught by a device revoke');
});

test('revoking every device leaves integrations connected', async () => {
  state = freshState();
  state.devicesByToken['t1'] = { DeviceID: 'device-1' };
  state.devicesByToken['t2'] = { DeviceID: 'device-2' };
  const { NS, broadcast } = boot();

  const A = fakeSocket({ id: 'a', auth: { deviceToken: 't1' } });
  const B = fakeSocket({ id: 'b', auth: { deviceToken: 't2' } });
  const Api = fakeSocket({ id: 'c', apiKey: 'a'.repeat(48) });
  for (const S of [A, B, Api]) {
    await handshake(NS, S);
    NS.socketSet.add(S);
  }

  // A null target is "revoke all", not "one unnamed device".
  broadcast.emit('RemoteDeviceRevoked', null);

  assert.equal(A.disconnected, true);
  assert.equal(B.disconnected, true);
  assert.equal(Api.disconnected, false);
});

test('one dead socket does not block ejecting the rest', async () => {
  state = freshState();
  state.devicesByToken['t1'] = { DeviceID: 'device-1' };
  state.devicesByToken['t2'] = { DeviceID: 'device-2' };
  const { NS, broadcast } = boot();

  const Dead = fakeSocket({ id: 'dead', auth: { deviceToken: 't1' }, emitThrows: true });
  const Live = fakeSocket({ id: 'live', auth: { deviceToken: 't2' } });
  for (const S of [Dead, Live]) {
    await handshake(NS, S);
    NS.socketSet.add(S);
  }

  broadcast.emit('RemoteDeviceRevoked', null);

  assert.equal(Live.disconnected, true, 'a throwing socket stopped the sweep');
});

// --- Key generation ---------------------------------------------------------

test('a key is generated and persisted on first boot', async () => {
  state = freshState();
  state.settings.SDK_API_KEY = '';
  boot();
  await new Promise((R) => setImmediate(R));

  assert.equal(state.settingsSet.length, 1);
  const [Key, Value] = state.settingsSet[0];
  assert.equal(Key, 'SDK_API_KEY');
  assert.match(Value, /^[0-9a-f]{48}$/, '24 random bytes, hex encoded');
});

test('an existing key is never regenerated', async () => {
  // Regenerating would silently break every deployed integration.
  boot();
  await new Promise((R) => setImmediate(R));
  assert.deepEqual(state.settingsSet, []);
});

test('a settings failure during key generation does not stop the namespace booting', async () => {
  state = freshState();
  state.settingsGetThrows = true;
  const { NS } = boot();
  await new Promise((R) => setImmediate(R));
  assert.equal(typeof NS.middleware, 'function');
  assert.equal(typeof NS.connectionHandler, 'function');
});
