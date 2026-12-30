const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The Server's own ping program, showtrak-ping (native/ping): how the ping method uses
// it, against small stand-ins for it and for `ping`, and the real one where it has been
// built (`npm run build:native`, which CI does).

const METHODS = path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods');
const { PingHelperClient, NativeHelperCommand } = require(path.join(METHODS, '_ping-helper.js'));
const PING = path.join(METHODS, 'ping.js');

const Real = NativeHelperCommand();
const posix = { skip: process.platform === 'win32' ? 'the stand-ins are shell scripts' : false };

/** The ping method with these programs for showtrak-ping and `ping`. */
function load(t, { Native, Ping, Platform = 'linux' }) {
  const Folder = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-ping-'));
  const Program = path.join(Folder, 'showtrak-ping');
  const Log = path.join(Folder, 'pinged');
  fs.writeFileSync(Program, `#!/bin/sh\n${Native}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(Folder, 'ping'), `#!/bin/sh\necho x >> '${Log}'\n${Ping}\n`, {
    mode: 0o755,
  });
  const Started = [];
  const Spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (File, ...Rest) => {
    Started.push(path.basename(File));
    return Spawn(/^ping6?$/.test(File) ? path.join(Folder, 'ping') : File, ...Rest);
  });
  t.mock.method(os, 'platform', () => Platform);
  const Resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  Object.defineProperty(process, 'resourcesPath', { value: Folder, configurable: true });
  delete require.cache[PING];
  const Method = require(PING);
  delete require.cache[PING];
  t.after(() => {
    if (Resources) Object.defineProperty(process, 'resourcesPath', Resources);
    else delete process.resourcesPath;
    fs.rmSync(Folder, { recursive: true, force: true });
  });
  return { Method, Started };
}

const target = (Address) => ({ Address, Settings: { Timeout: 500 } });
const PING_UP = "echo 'time=5.5 ms'";
const answering = (Answer) =>
  `echo READY 1; while read -r id timeout host; do echo "$id ${Answer}"; done`;

test('one process answers every ping, with fractions of a millisecond', posix, async (t) => {
  const { Method, Started } = load(t, { Native: answering('OK 0.043'), Ping: PING_UP });
  assert.equal(Method.UsesSharedHelper, true);
  const Results = await Promise.all(['a', 'b', 'c'].map((Name) => Method.Run(target(Name))));
  for (const Result of Results) assert.deepEqual(Result, { Success: true, LatencyMs: 0.043 });
  assert.deepEqual(Started, ['showtrak-ping']);
});

test('what it cannot ask is left to ping', posix, async (t) => {
  const { Method, Started } = load(t, {
    Native: answering('ERR Network is unreachable (os error 101)'),
    Ping: 'exit 2',
  });
  assert.deepEqual(await Method.Run(target('a')), { Success: false, Error: 'Host unreachable' });
  assert.deepEqual(Started, ['showtrak-ping', 'ping']);
});

test('where it is not allowed to ping it is not started again', posix, async (t) => {
  const { Method, Started } = load(t, {
    Native: "echo 'UNAVAILABLE Permission denied (os error 13)'",
    Ping: PING_UP,
  });
  for (let Round = 0; Round < 3; Round += 1) {
    assert.deepEqual(await Method.Run(target('a')), { Success: true, LatencyMs: 5.5 });
  }
  assert.deepEqual(Started, ['showtrak-ping', 'ping', 'ping', 'ping']);
});

test('a program for another system is no reason to call a device down', posix, async (t) => {
  const { Method } = load(t, { Native: 'exit 127', Ping: PING_UP });
  for (let Round = 0; Round < 5; Round += 1) {
    assert.deepEqual(await Method.Run(target('a')), { Success: true, LatencyMs: 5.5 });
  }
});

test('on a Mac an IPv6 address it has no answer for goes to ping6', posix, async (t) => {
  const { Method, Started } = load(t, {
    Platform: 'darwin',
    Native: answering('ERR No route to host (os error 65)'),
    Ping: PING_UP,
  });
  for (const Address of ['::1', 'fe80::1%en0', '127.0.0.1', 'a']) {
    assert.deepEqual(await Method.Run(target(Address)), { Success: true, LatencyMs: 5.5 });
  }
  assert.deepEqual(Started, ['showtrak-ping', 'ping6', 'ping6', 'ping', 'ping']);
});

test('on a Mac its "no" is believed as it is elsewhere', posix, async (t) => {
  const { Method, Started } = load(t, {
    Platform: 'darwin',
    Native: answering('FAIL TimedOut'),
    Ping: PING_UP,
  });
  assert.deepEqual(await Method.Run(target('a')), { Success: false, Error: 'Host unreachable' });
  assert.deepEqual(Started, ['showtrak-ping']);
});

test('the real program', { skip: Real ? false : 'it has not been built' }, async (t) => {
  const Client = new PingHelperClient(Real, { ResponseGraceMs: 5000 });
  t.after(() => Client.Shutdown());
  const First = await Client.Ping('127.0.0.1', 2000);
  if (First === null && !Client.Available()) return t.skip('programs may not ping here');
  assert.equal(First.Success, true);
  assert.ok(First.LatencyMs > 0 && First.LatencyMs < 1000, String(First.LatencyMs));

  const Many = await Promise.all(Array.from({ length: 300 }, () => Client.Ping('127.0.0.1', 5000)));
  assert.equal(Many.filter((Result) => Result?.Success).length, 300);
  assert.equal((await Client.Ping('localhost', 2000)).Success, true);
  // One that never answers (RFC 5737) takes its own time and holds up no other.
  const Silent = Client.Ping('192.0.2.1', 400);
  assert.equal((await Client.Ping('127.0.0.1', 2000)).Success, true);
  // Without a route there it cannot be asked at all, which is null: `ping` is next.
  assert.notEqual((await Silent)?.Success, true);
  const Nobody = await Client.Ping('no-such-name.invalid', 2000);
  assert.deepEqual(Nobody, { Success: false, Error: 'Host unreachable' });
  assert.equal(Client.Running, true);
});
