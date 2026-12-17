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

test('Web UI login rate-limits an IP after repeated failures and blocks even a correct passcode', async () => {
  const { SetupWebUiNamespace, LOGIN_MAX_FAILURES } = loadWebUi({
    WEBUI_ENABLED: true,
    WEBUI_PASSWORD_PROTECTION_ENABLED: true,
    WEBUI_PASSWORD: '1234',
  });
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  // Exhaust the failure budget; every attempt is a wrong passcode.
  let resp;
  for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
    await socket.trigger('auth:login', { password: '0000' }, (r) => (resp = r));
    assert.equal(
      resp.error,
      'invalid_password',
      `attempt ${i + 1} should still be a normal reject`
    );
  }

  // The next attempt is locked out, and crucially, even the CORRECT passcode is
  // refused while the lockout is active (the limiter gates before the compare).
  await socket.trigger('auth:login', { password: '1234' }, (r) => (resp = r));
  assert.equal(resp.error, 'rate_limited');
  assert.ok(resp.retryAfterMs > 0, 'a rate-limited response advertises a retry delay');
  assert.equal(socket.Authed, false, 'a rate-limited login must not authenticate');
});

test('Web UI login lockout is per-IP: a successful login before the threshold clears the count', async () => {
  const { SetupWebUiNamespace, LOGIN_MAX_FAILURES } = loadWebUi({
    WEBUI_ENABLED: true,
    WEBUI_PASSWORD_PROTECTION_ENABLED: true,
    WEBUI_PASSWORD: '1234',
  });
  const io = makeUiIo();
  SetupWebUiNamespace(io, {});
  const socket = await connectUiSocket(io);

  let resp;
  // One shy of the threshold, then a correct login clears the record.
  for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i += 1) {
    await socket.trigger('auth:login', { password: '0000' }, (r) => (resp = r));
  }
  await socket.trigger('auth:login', { password: '1234' }, (r) => (resp = r));
  assert.equal(resp.ok, true);

  // Because the count reset, a fresh batch of failures is judged from zero rather
  // than immediately tripping the lockout.
  await socket.trigger('auth:login', { password: '0000' }, (r) => (resp = r));
  assert.equal(resp.error, 'invalid_password');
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

test('Web UI login lockout releases after the cooldown elapses', () => {
  const {
    LoginRetryAfterMs,
    RecordLoginFailure,
    ClearLoginFailures,
    LOGIN_MAX_FAILURES,
    LOGIN_LOCKOUT_MS,
  } = loadWebUi({ WEBUI_ENABLED: true });

  const t0 = 5_000_000;
  const ip = '10.0.0.9';
  for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) RecordLoginFailure(ip, t0);

  assert.ok(LoginRetryAfterMs(ip, t0) > 0, 'locked immediately after the threshold');
  assert.equal(
    LoginRetryAfterMs(ip, t0 + LOGIN_LOCKOUT_MS + 1),
    0,
    'unlocked once the cooldown elapses'
  );

  // A different IP is unaffected, and clearing resets the offender.
  assert.equal(LoginRetryAfterMs('10.0.0.10', t0), 0);
  for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) RecordLoginFailure(ip, t0 + LOGIN_LOCKOUT_MS + 2);
  ClearLoginFailures(ip);
  assert.equal(LoginRetryAfterMs(ip, t0 + LOGIN_LOCKOUT_MS + 2), 0);
});
