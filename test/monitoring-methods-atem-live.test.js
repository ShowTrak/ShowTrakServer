// atem against a fake switcher: the handshake and state dump, the power,
// streaming and recording checks, lost and junk packets, offline and
// not-an-ATEM answers, and the session manager (reconnects, sessions the
// switcher starts, reaping).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadAtem, startFakeAtem, target, psu } = require('../test-support/atem-harness');

// Load the method and its shared module once, so both see one session manager.
const { atem, shared, Manager, reset } = loadAtem();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 3000, stepMs = 20) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

// --- Live: fake switcher -----------------------------------------------------

const FAST = {
  LostAfterMs: 300,
  HelloTimeoutMs: 200,
  RetryBaseMs: 50,
  RetryMaxMs: 100,
  WatchdogIntervalMs: 25,
};

test('happy path: handshake, multi-packet dump, acks, and one session for repeat runs', async () => {
  reset();
  const server = await startFakeAtem();
  try {
    const r = await atem.Run(target(server.port));
    assert.equal(r.Success, true, r.Error);
    assert.ok(!r.Degraded, r.DegradedReason);
    assert.equal(typeof r.LatencyMs, 'number');
    assert.equal(r.ProductName, 'ATEM 2 M/E Production Studio 4K');
    assert.equal(r.ProtocolVersion, '2.30');
    assert.equal(r.Model, 6);
    assert.deepEqual(r.PowerSupplies, [psu(1, true), psu(2, true)]);
    assert.deepEqual(r.Program, { Id: 1, Name: 'Camera 1', ShortName: 'CAM1' });
    assert.deepEqual(r.Preview, { Id: 2, Name: 'Camera 2', ShortName: 'CAM2' });
    assert.equal(r.Streaming, null);
    assert.equal(r.Recording, null);
    // Every reliable packet acked, with the switcher's post-handshake session id.
    assert.ok(await waitFor(() => server.unackedCount() === 0));
    assert.deepEqual([...server.stats.ackSessions], [server.currentSession()]);
    // Keepalives keep being acked.
    const acks = server.stats.acks.length;
    await sleep(350);
    assert.ok(server.stats.acks.length > acks, 'keepalives acked');
    // A second probe reuses the held session.
    const again = await atem.Run(target(server.port));
    assert.equal(again.Success, true);
    assert.equal(server.stats.hellos, 1);
    assert.equal(Manager.Count(), 1);
  } finally {
    reset();
    await server.close();
  }
});

test('a dual-supply switcher run on one supply is not Degraded', async () => {
  reset();
  const server = await startFakeAtem({ power: 0x01 });
  try {
    const r = await atem.Run(target(server.port));
    assert.equal(r.Success, true);
    assert.ok(!r.Degraded, r.DegradedReason);
    assert.deepEqual(r.PowerSupplies, [psu(1, true), psu(2, false, false)]);
  } finally {
    reset();
    await server.close();
  }
});

test('a supply that dies mid-session is Degraded by default', async () => {
  reset();
  const server = await startFakeAtem({ power: 0x03 });
  try {
    const first = await atem.Run(target(server.port));
    assert.ok(!first.Degraded, first.DegradedReason);
    server.sendPower(0x01);
    assert.ok(
      await waitFor(async () => (await atem.Run(target(server.port))).Degraded === true),
      'failure seen'
    );
    const r = await atem.Run(target(server.port));
    assert.equal(r.DegradedReason, 'Power supply 2 failed');
    assert.deepEqual(r.PowerSupplies, [psu(1, true), psu(2, false, true)]);
    const off = await atem.Run(target(server.port, { CheckPower: false }));
    assert.ok(!off.Degraded);
  } finally {
    reset();
    await server.close();
  }
});

test('a single-supply model never fails the power check', async () => {
  reset();
  const server = await startFakeAtem({ model: 0x0d, product: 'ATEM Mini', power: 0x01 });
  try {
    const r = await atem.Run(target(server.port));
    assert.equal(r.Success, true);
    assert.ok(!r.Degraded);
    assert.deepEqual(r.PowerSupplies, [psu(1, true)]);
  } finally {
    reset();
    await server.close();
  }
});

test('streaming and recording checks read StRS / RTMS', async () => {
  reset();
  const server = await startFakeAtem({
    model: 0x0e,
    product: 'ATEM Mini Pro',
    power: 0x01,
    streaming: 0x0001,
    recording: 0x0003,
  });
  try {
    const r = await atem.Run(target(server.port, { CheckStreaming: true, CheckRecording: true }));
    assert.equal(r.Success, true);
    assert.equal(r.Degraded, true);
    assert.equal(r.DegradedReason, 'Not streaming');
    assert.deepEqual(r.Streaming, { State: 'Idle', Error: 'None' });
    assert.deepEqual(r.Recording, { State: 'Recording', Error: 'None' });
  } finally {
    reset();
    await server.close();
  }
});

test('a lost packet mid-dump is recovered from the switcher’s resend', async () => {
  reset();
  const server = await startFakeAtem({ dropOnce: [2], packets: 4 });
  try {
    const r = await atem.Run(target(server.port));
    assert.equal(r.Success, true, r.Error);
    assert.equal(r.ProductName, 'ATEM 2 M/E Production Studio 4K');
    assert.deepEqual(r.Program, { Id: 1, Name: 'Camera 1', ShortName: 'CAM1' });
  } finally {
    reset();
    await server.close();
  }
});

test('malformed and short datagrams in a live session are ignored', async () => {
  reset(FAST);
  const server = await startFakeAtem({ junkAfterHandshake: true, pingMs: 50 });
  try {
    const r = await atem.Run(target(server.port));
    assert.equal(r.Success, true, r.Error);
    assert.ok(!r.Degraded);
    // Junk seen inside a session must not later read as "not an ATEM".
    server.silence();
    const key = `127.0.0.1|${server.port}`;
    assert.ok(await waitFor(() => !Manager.Snapshot(key).Connected), 'loss detected');
    const down = await atem.Run(target(server.port, { Timeout: 500 }));
    assert.equal(down.Success, false);
    assert.ok(!down.Degraded);
  } finally {
    reset();
    await server.close();
  }
});

test('no reply within the timeout is Offline', async () => {
  reset();
  const server = await startFakeAtem({ mode: 'silent' });
  try {
    const started = Date.now();
    const r = await atem.Run(target(server.port, { Timeout: 600 }));
    assert.equal(r.Success, false);
    assert.equal(r.Error, 'No reply from the switcher');
    assert.ok(Date.now() - started < 1500);
  } finally {
    reset();
    await server.close();
  }
});

test('an echo of our hello is Degraded as not an ATEM', async () => {
  reset();
  const server = await startFakeAtem({ mode: 'echo' });
  try {
    const r = await atem.Run(target(server.port, { Timeout: 1000 }));
    assert.equal(r.Success, true);
    assert.equal(r.Degraded, true);
    assert.match(r.DegradedReason, /not an ATEM switcher/);
  } finally {
    reset();
    await server.close();
  }
});

test('a non-ATEM UDP reply is Degraded as not an ATEM', async () => {
  reset();
  const server = await startFakeAtem({ mode: 'junk' });
  try {
    const r = await atem.Run(target(server.port, { Timeout: 600 }));
    assert.equal(r.Success, true);
    assert.equal(r.Degraded, true);
    assert.match(r.DegradedReason, /not an ATEM switcher/);
  } finally {
    reset();
    await server.close();
  }
});

test('a switcher with no free client slots is Degraded', async () => {
  reset();
  const server = await startFakeAtem({ helloStatus: 0x03 });
  try {
    const r = await atem.Run(target(server.port));
    assert.equal(r.Success, true);
    assert.equal(r.Degraded, true);
    assert.match(r.DegradedReason, /no free connections/);
  } finally {
    reset();
    await server.close();
  }
});

// "No free slots" is an answer, so it must not outlive the switcher giving it:
// one that was full and has since gone silent (powered off, cable pulled) has to
// read Offline, not stay Online-but-Degraded and mask the outage.
test('a full switcher that then goes silent reads Offline, not Degraded', async () => {
  reset(FAST);
  const server = await startFakeAtem({ helloStatus: 0x03 });
  try {
    const First = await atem.Run(target(server.port, { Timeout: 1000 }));
    assert.equal(First.Degraded, true);
    assert.match(First.DegradedReason, /no free connections/);

    server.silence();
    // Let several unanswered retry hellos go out.
    await sleep(600);
    const Second = await atem.Run(target(server.port, { Timeout: 1000 }));
    assert.equal(Second.Success, false);
    assert.doesNotMatch(String(Second.DegradedReason || ''), /no free connections/);
  } finally {
    reset();
    await server.close();
  }
});

// A session is only kept alive by its check's own Run(), so the reap window must
// outlast the longest interval a target can have. Shorter, and a slow check
// reaps its own session between runs, losing the power-supply memory each time.
test('the session reap window outlasts the longest monitoring interval', () => {
  const { MAX_MONITORING_INTERVAL_MS } = require(
    path.join(__dirname, '..', 'dist', 'Modules', 'Config', 'constants.js')
  );
  assert.ok(shared._internal.DEFAULT_TIMINGS.InterestTtlMs > MAX_MONITORING_INTERVAL_MS);
});

test('silence drops the session; a rebooted switcher is reconnected with fresh state', async () => {
  reset(FAST);
  const server = await startFakeAtem({ pingMs: 50 });
  try {
    const first = await atem.Run(target(server.port));
    assert.equal(first.Success, true, first.Error);
    assert.equal(first.Program.Id, 1);

    server.silence();
    const key = `127.0.0.1|${server.port}`;
    assert.ok(await waitFor(() => !Manager.Snapshot(key).Connected), 'loss detected');
    const down = await atem.Run(target(server.port, { Timeout: 500 }));
    assert.equal(down.Success, false);

    // It comes back with supply 2 down: remembered as seen OK, so it has failed.
    server.reboot({ program: 2, power: 0x01 });
    const back = await atem.Run(target(server.port, { Timeout: 2000 }));
    assert.equal(back.Success, true, back.Error);
    assert.equal(back.Program.Id, 2);
    assert.equal(back.DegradedReason, 'Power supply 2 failed');
    assert.ok(server.stats.hellos >= 2);
  } finally {
    reset();
    await server.close();
  }
});

test('a new session started by the switcher mid-session resets and reloads state', async () => {
  reset();
  const server = await startFakeAtem();
  try {
    const first = await atem.Run(target(server.port));
    assert.equal(first.Program.Id, 1);
    server.newSessionMidway({ program: 2, power: 0x01 });
    assert.ok(
      await waitFor(async () => {
        const r = await atem.Run(target(server.port));
        return r.Success && r.Program && r.Program.Id === 2;
      })
    );
    const r = await atem.Run(target(server.port));
    assert.equal(r.DegradedReason, 'Power supply 2 failed');
    assert.equal(server.stats.hellos, 1); // no reconnect needed
    assert.equal(server.stats.dumps, 2);
  } finally {
    reset();
    await server.close();
  }
});

test('a session nobody asks about is reaped and stops acking', async () => {
  reset({ InterestTtlMs: 150, SweepIntervalMs: 40 });
  const server = await startFakeAtem({ pingMs: 30 });
  try {
    const r = await atem.Run(target(server.port));
    assert.equal(r.Success, true, r.Error);
    assert.ok(await waitFor(() => Manager.Count() === 0, 2000), 'reaped');
    await sleep(100);
    const acks = server.stats.acks.length;
    await sleep(200);
    assert.equal(server.stats.acks.length, acks, 'no acks after reaping');
    // Reaping forgets which supplies were seen OK: a fresh watch of the same
    // address treats a dead supply 2 as never connected.
    server.opts.power = 0x01;
    const fresh = await atem.Run(target(server.port));
    assert.equal(fresh.Success, true, fresh.Error);
    assert.ok(!fresh.Degraded, fresh.DegradedReason);
    assert.deepEqual(fresh.PowerSupplies, [psu(1, true), psu(2, false, false)]);
  } finally {
    reset();
    await server.close();
  }
});

test.after(() => {
  reset();
});
