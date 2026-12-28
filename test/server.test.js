// The Web UI namespace's authentication: data gated behind a login, live
// sessions re-prompted or ejected when the settings change, the master toggle
// and login hardening. The rest of the original file is split by topic:
//   server-webui-permissions.test.js  what an authenticated session may do
//   server-webui-push.test.js         pushes, settings and the initial state
//   server-client-namespace.test.js   the client namespace agents connect to
//   server-client-deltas.test.js      incremental telemetry on that namespace
//   server-manager.test.js            the Server Manager and its HTTP API
// Their shared helpers are in test-support/server-module-harness.js and
// test-support/webui-namespace-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { makeSocket } = require('../test-support/server-module-harness');
const { loadWebUi, makeUiIo, connectUiSocket } = require('../test-support/webui-namespace-harness');

test('Web UI namespace gates data behind authentication', async () => {
  const handlers = {
    GetClient: async (_e, uuid) => (uuid === 'u1' ? [null, { UUID: 'u1' }] : ['not_found', null]),
  };
  const { SetupWebUiNamespace } = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: true,
      WEBUI_PASSWORD: 'secret',
      WEBUI_ALLOW_REMOTE_SCRIPT_EXECUTION: true,
      SYSTEM_ALLOW_WOL: true,
    },
    { handlers }
  );

  const io = makeUiIo();
  SetupWebUiNamespace(io, {});

  // Run the auth middleware with no token -> not authed.
  const socket = makeSocket({ auth: {}, query: {}, address: '127.0.0.1' });
  io._ns.sockets.set(socket.id, socket);
  await new Promise((resolve) => io._ns.middlewares[0](socket, resolve));
  assert.equal(socket.Authed, false);

  await io._ns._connection(socket);
  // hello is always emitted; initial state is withheld until authed.
  assert.ok(socket.emitted.some((e) => e.event === 'hello'));
  assert.equal(
    socket.emitted.some((e) => e.event === 'SetFullClientList'),
    false
  );

  // Unauthed rpc is rejected.
  let resp;
  await socket.trigger('rpc', 'GetClient', ['u1'], (r) => (resp = r));
  assert.deepEqual(resp, { error: 'unauthorized' });

  // Wrong password is rejected.
  await socket.trigger('auth:login', { password: 'nope' }, (r) => (resp = r));
  assert.deepEqual(resp, { error: 'invalid_password' });

  // Correct password authenticates and pushes initial state.
  await socket.trigger('auth:login', { password: 'secret' }, (r) => (resp = r));
  assert.equal(resp.ok, true);
  assert.equal(typeof resp.token, 'string');
  assert.ok(socket.emitted.some((e) => e.event === 'SetFullClientList'));

  // Now authed: a read rpc dispatches to the shared handler.
  await socket.trigger('rpc', 'GetClient', ['u1'], (r) => (resp = r));
  assert.deepEqual(resp, { result: [null, { UUID: 'u1' }] });

  // A channel outside the allowlist is denied.
  await socket.trigger('rpc', 'Settings:Get', [], (r) => (resp = r));
  assert.equal(resp.error, 'forbidden');

  // Logout clears the session.
  await socket.trigger('auth:logout', (r) => (resp = r));
  assert.deepEqual(resp, { ok: true });
});

// Regression: changing the passcode / protection / enabled settings must eject
// or re-prompt live sessions instead of leaving them silently authenticated.
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

test('Web UI namespace re-prompts live sessions when the passcode changes', async () => {
  const settings = {
    WEBUI_ENABLED: true,
    WEBUI_PASSWORD_PROTECTION_ENABLED: true,
    WEBUI_PASSWORD: 'secret',
  };
  const { SetupWebUiNamespace, __broadcast } = loadWebUi(settings);
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});

  // Establish an authenticated live session.
  const socket = await connectUiSocket(io);
  let resp;
  await socket.trigger('auth:login', { password: 'secret' }, (r) => (resp = r));
  assert.equal(resp.ok, true);
  assert.equal(socket.Authed, true);
  socket.emitted.length = 0;

  // Operator changes the passcode -> the settings-change event fires.
  settings.WEBUI_PASSWORD = '1234';
  __broadcast.emit('WebUiSettingsChanged');
  await flush();

  // The live session is dropped and re-greeted so the client re-prompts.
  assert.equal(socket.Authed, false);
  assert.equal(socket.SessionToken, null);
  const hello = socket.emitted.find((e) => e.event === 'hello');
  assert.ok(hello, 'socket was re-greeted with hello');
  assert.equal(hello.args[0].Authed, false);
  assert.equal(hello.args[0].PasswordProtection, true);

  // The previously-issued token is now worthless: reads are unauthorized, and
  // the stale (old) passcode is rejected on re-auth.
  await socket.trigger('rpc', 'GetClient', ['u1'], (r) => (resp = r));
  assert.deepEqual(resp, { error: 'unauthorized' });
  await socket.trigger('auth:login', { password: 'secret' }, (r) => (resp = r));
  assert.deepEqual(resp, { error: 'invalid_password' });
  await socket.trigger('auth:login', { password: '1234' }, (r) => (resp = r));
  assert.equal(resp.ok, true);
});

test('Web UI namespace ejects live sessions when the Web UI is disabled', async () => {
  const settings = {
    WEBUI_ENABLED: true,
    WEBUI_PASSWORD_PROTECTION_ENABLED: false,
  };
  const { SetupWebUiNamespace, __broadcast } = loadWebUi(settings);
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});

  // No passcode -> implicitly authed live session receiving pushes.
  const socket = await connectUiSocket(io);
  assert.equal(socket.Authed, true);
  socket.emitted.length = 0;

  // Operator disables the Web UI entirely.
  settings.WEBUI_ENABLED = false;
  __broadcast.emit('WebUiSettingsChanged');
  await flush();

  // The session is de-authed (so the renderer sink stops pushing to it) and
  // re-greeted with Enabled=false so the client shows the disabled notice.
  assert.equal(socket.Authed, false);
  const hello = socket.emitted.find((e) => e.event === 'hello');
  assert.ok(hello, 'socket was re-greeted with hello');
  assert.equal(hello.args[0].Enabled, false);

  // Nothing works while disabled, even reads.
  let resp;
  await socket.trigger('rpc', 'GetClient', ['u1'], (r) => (resp = r));
  assert.deepEqual(resp, { error: 'unauthorized' });
});

// The browser answers `hello` at once (rpc Settings:Get, or auth:login with a
// stored passcode). Socket.IO drops an event that arrives before its listener
// exists, so a listener attached after the initial-state reads left the browser
// waiting on an ack that never came, stuck on "Connecting...".
test('Web UI listeners are attached before the connection handler awaits anything', async () => {
  const { SetupWebUiNamespace } = loadWebUi({
    WEBUI_ENABLED: true,
    WEBUI_PASSWORD_PROTECTION_ENABLED: true,
    WEBUI_PASSWORD: '1234',
  });
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = makeSocket({ auth: {}, query: {}, address: '127.0.0.1' });
  io._ns.sockets.set(socket.id, socket);
  await new Promise((resolve) => io._ns.middlewares[0](socket, resolve));

  const Greeting = io._ns._connection(socket);
  for (const Event of ['auth:login', 'auth:logout', 'config:get', 'bootstrap:get', 'rpc']) {
    assert.ok(socket.hasHandler(Event), `"${Event}" was not listening when the socket connected`);
  }
  assert.equal(
    socket.emitted.some((e) => e.event === 'hello'),
    false,
    'hello must not go out synchronously before the auth decision'
  );
  await Greeting;
  assert.ok(socket.emitted.some((e) => e.event === 'hello'));
});

test('Web UI namespace disables access when the master toggle is off', async () => {
  const { SetupWebUiNamespace } = loadWebUi(
    {
      WEBUI_ENABLED: false,
      WEBUI_PASSWORD_PROTECTION_ENABLED: false,
      WEBUI_ALLOW_REMOTE_SCRIPT_EXECUTION: true,
      SYSTEM_ALLOW_WOL: true,
    },
    {}
  );

  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  const hello = socket.emitted.find((e) => e.event === 'hello');
  assert.equal(hello.args[0].Enabled, false);
  assert.equal(
    socket.emitted.some((e) => e.event === 'SetFullClientList'),
    false
  );

  let resp;
  await socket.trigger('auth:login', { password: '1234' }, (r) => (resp = r));
  assert.deepEqual(resp, { error: 'disabled' });

  await socket.trigger('rpc', 'GetClient', ['u1'], (r) => (resp = r));
  assert.deepEqual(resp, { error: 'unauthorized' });
});

// --- Web UI auth hardening -------------------------------------------------

test('ten different wrong passcodes, from any address, lock the login out for a minute', async (t) => {
  const audited = [];
  const { SetupWebUiNamespace, IssueToken, __broadcast } = loadWebUi(
    {
      WEBUI_ENABLED: true,
      WEBUI_PASSWORD_PROTECTION_ENABLED: true,
      WEBUI_PASSWORD: '123456',
    },
    { audited }
  );
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);
  const Try = async (password, address = '10.0.0.5') => {
    let resp;
    socket.handshake.address = address;
    await socket.trigger('auth:login', { password }, (r) => (resp = r));
    return resp;
  };
  const Hello = socket.emitted.find((e) => e.event === 'hello').args[0];
  assert.equal(Hello.PasscodeLength, 6, 'the keypad knows when the passcode is complete');

  // A room of tablets that remember the old passcode is one wrong passcode.
  for (let i = 0; i < 15; i += 1) {
    assert.equal((await Try('9999', `::ffff:10.0.1.${i}`)).error, 'invalid_password');
  }
  for (let i = 0; i < 9; i += 1) {
    assert.equal((await Try(`000${i}`, `10.0.2.${i}`)).error, 'invalid_password');
  }
  const Refused = await Try('123456', '10.0.3.1');
  assert.equal(Refused.error, 'rate_limited');
  assert.ok(Refused.retryAfterMs > 0 && Refused.retryAfterMs <= 60_000);
  assert.equal(socket.Authed, false);

  assert.equal(audited.length, 24, 'every wrong try is in the audit log, once per address');
  assert.match(audited[0].Summary.map((S) => S.T).join(''), /^Wrong passcode from 10\.0\.1\.0/);
  assert.doesNotMatch(JSON.stringify(audited), /9999|0001/, 'the tried codes are not');
  assert.match(audited[23].Details[0], /none is accepted for a minute/);

  // A browser that is signed in reconnects during the lockout.
  const SignedIn = makeSocket({ auth: { token: IssueToken(Date.now()) }, query: {} });
  await new Promise((resolve) => io._ns.middlewares[0](SignedIn, resolve));
  assert.equal(SignedIn.Authed, true);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  assert.equal((await Try('123456')).ok, true);
  t.mock.timers.reset();

  // Opening a show or changing the settings signs everybody in again.
  for (let i = 0; i < 10; i += 1) await Try(`100${i}`);
  assert.equal((await Try('123456')).error, 'rate_limited');
  __broadcast.emit('WebUiSettingsChanged');
  assert.equal((await Try('123456')).ok, true);
});

test('Web UI session tokens expire after their TTL (sliding) and are swept', () => {
  const mod = loadWebUi({ WEBUI_ENABLED: true });
  const { IssueToken, IsValidToken, SweepExpiredSessions, SESSION_TTL_MS } = mod;

  const t0 = 1_000_000;
  const token = IssueToken(t0);

  // Valid within its lifetime; validating renews it (sliding expiry).
  assert.equal(IsValidToken(token, t0 + SESSION_TTL_MS - 1), true);
  // Renewed at t0 + TTL - 1, so it now survives until (t0 + TTL - 1) + TTL.
  assert.equal(IsValidToken(token, t0 + SESSION_TTL_MS + 1), true);

  // Fresh token left untouched past its TTL is invalid and gets evicted.
  const stale = IssueToken(t0);
  assert.equal(IsValidToken(stale, t0 + SESSION_TTL_MS + 1), false);
  assert.equal(
    IsValidToken(stale, t0 + 1),
    false,
    'an expired token is evicted, not merely lapsed'
  );

  // Sweep removes lapsed tokens without touching live ones.
  const live = IssueToken(t0 + SESSION_TTL_MS);
  const dead = IssueToken(t0);
  SweepExpiredSessions(t0 + SESSION_TTL_MS + 5);
  assert.equal(IsValidToken(live, t0 + SESSION_TTL_MS + 6), true);
  assert.equal(IsValidToken(dead, t0 + SESSION_TTL_MS + 6), false);
});

test('Web UI passcode comparison is length-agnostic and correct', () => {
  const { PasscodeMatches } = loadWebUi({ WEBUI_ENABLED: true });
  assert.equal(PasscodeMatches('1234', '1234'), true);
  assert.equal(PasscodeMatches('1234', '1235'), false);
  // Differing lengths must return false, not throw (timingSafeEqual would throw
  // on unequal buffers; the hash step guards against that).
  assert.equal(PasscodeMatches('1', '123456'), false);
  assert.equal(PasscodeMatches('', ''), true);
});
