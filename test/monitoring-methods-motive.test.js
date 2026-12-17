// motive against a fake Motive: identity and settings, the command session
// (re-sends, late duplicates, unsupported commands), the mode and frame rate
// checks, junk and offline answers, Debug, and the pure health evaluation. The
// rigid body check and the NatNet codec have their own files.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  loadMotive,
  NAT,
  packet,
  startMotive,
  freeUdpPort,
  run,
} = require('../test-support/natnet-motive-harness');

test('motive exposes its identity and read-only defaults', () => {
  const m = loadMotive();
  assert.equal(m.ID, 'motive');
  assert.equal(m.Name, 'OptiTrack Motive');
  assert.equal(typeof m.Run, 'function');
  assert.equal(typeof m.Debug, 'function');
  const byKey = Object.fromEntries(m.Settings.map((s) => [s.Key, s]));
  assert.equal(byKey.Port.Default, 1510);
  assert.equal(byKey.Port.Required, true);
  assert.equal(byKey.CheckLiveMode.Default, true);
  assert.equal(byKey.CheckFrameRate.Default, false);
  assert.deepEqual(byKey.ExpectedFrameRate.VisibleWhen, { Key: 'CheckFrameRate', Equals: true });
  assert.equal(byKey.CheckRigidBodies.Default, false);
  assert.equal(byKey.TrackedRigidBodies.Type, 'list');
  assert.deepEqual(byKey.TrackedRigidBodies.VisibleWhen, { Key: 'CheckRigidBodies', Equals: true });
  assert.equal(byKey.Timeout.Default, 4000);
  assert.equal(byKey.Timeout.Advanced, true);
  assert.ok(!m.Actions, 'checks are read-only');
  // Absent toggle = on; explicit false = off.
  assert.equal(m._internal.ParseHealthOptions({ Settings: {} }).CheckLiveMode, true);
  assert.equal(
    m._internal.ParseHealthOptions({ Settings: { CheckLiveMode: false } }).CheckLiveMode,
    false
  );
});

test('motive happy path reads versions, mode, rate, units and session', async () => {
  const m = loadMotive();
  const server = await startMotive();
  try {
    const result = await run(m, server);
    assert.equal(result.Success, true);
    assert.ok(!result.Degraded, result.DegradedReason);
    assert.equal(result.AppName, 'Motive');
    assert.equal(result.AppVersion, '3.1');
    assert.equal(result.NatNetVersion, '4.1');
    assert.equal(result.IsMotive, true);
    assert.equal(result.Mode, 0);
    assert.equal(result.ModeName, 'Live');
    assert.equal(result.FrameRate, 120);
    assert.equal(result.UnitsToMillimeters, 1000);
    assert.equal(result.SessionPath, 'C:/Users/Public/Documents/OptiTrack/Session 2026-10-16/');
    assert.deepEqual(result.Streaming, {
      Multicast: false,
      Group: '239.255.42.99',
      DataPort: 1511,
    });
    assert.equal(typeof result.LatencyMs, 'number');
    // Commands go one at a time, in the shape-alternating order.
    assert.deepEqual(server.commands(), [
      'CurrentMode',
      'FrameRate',
      'CurrentSessionPath',
      'UnitsToMillimeters',
    ]);
    // The connect is PacketClient's 273-byte payload; no model list without
    // the rigid body check.
    assert.equal(server.received[0].id, NAT.CONNECT);
    assert.equal(server.received[0].size, 273);
    assert.ok(!server.has(NAT.REQUEST_MODELDEF));
  } finally {
    await server.close();
  }
});

test('motive re-sends a lost connect and a lost command', async () => {
  const m = loadMotive();
  // Drop the first NAT_CONNECT and the first CurrentMode.
  let droppedMode = false;
  const server = await startMotive({
    dropFirst: 1,
    raw: (id, _p, text) => {
      if (text === 'CurrentMode' && !droppedMode) {
        droppedMode = true;
        return [];
      }
      return null;
    },
  });
  try {
    const result = await run(m, server, { Timeout: 3000 });
    assert.equal(result.Success, true);
    assert.ok(!result.Degraded, result.DegradedReason);
    assert.equal(result.Mode, 0);
    assert.ok(server.commands().filter((c) => c === 'CurrentMode').length >= 2);
  } finally {
    await server.close();
  }
});

test('motive ignores a late duplicate answer instead of taking it for the next command', async () => {
  const m = loadMotive();
  const server = await startMotive({ duplicateReplies: true, mode: 0, frameRate: 240, units: 10 });
  try {
    const result = await run(m, server);
    assert.equal(result.Mode, 0);
    assert.equal(result.FrameRate, 240);
    assert.equal(result.UnitsToMillimeters, 10);
    assert.ok(result.SessionPath);
  } finally {
    await server.close();
  }
});

test('motive degrades when a different NatNet server answers, without sending commands', async () => {
  const m = loadMotive();
  const server = await startMotive({ name: 'Arena' });
  try {
    const result = await run(m, server);
    assert.equal(result.Success, true);
    assert.equal(result.Degraded, true);
    assert.equal(result.DegradedReason, 'NatNet server is "Arena", not Motive');
    assert.deepEqual(server.commands(), []);
  } finally {
    await server.close();
  }
});

test('motive degrades in Edit mode only while the toggle is on', async () => {
  const m = loadMotive();
  const server = await startMotive({ mode: 1 });
  try {
    const on = await run(m, server);
    assert.equal(on.Degraded, true);
    assert.equal(on.DegradedReason, 'Motive is in Edit mode');
    assert.equal(on.ModeName, 'Edit');
    const off = await run(m, server, { CheckLiveMode: false });
    assert.ok(!off.Degraded, off.DegradedReason);
  } finally {
    await server.close();
  }
});

test('motive flags a frame rate outside ±0.5 Hz', async () => {
  const m = loadMotive();
  const slow = await startMotive({ frameRate: 100 });
  const close = await startMotive({ frameRate: 120.4 });
  try {
    const bad = await run(m, slow, { CheckFrameRate: true, ExpectedFrameRate: 120 });
    assert.equal(bad.Degraded, true);
    assert.equal(bad.DegradedReason, 'Frame rate 100 Hz (expected 120)');
    const ok = await run(m, close, { CheckFrameRate: true, ExpectedFrameRate: 120 });
    assert.ok(!ok.Degraded, ok.DegradedReason);
    const ignored = await run(m, slow, { ExpectedFrameRate: 120 });
    assert.ok(!ignored.Degraded, 'rate is not checked while the toggle is off');
  } finally {
    await slow.close();
    await close.close();
  }
});

test('motive reports an unsupported command instead of hanging on it', async () => {
  const m = loadMotive();
  const server = await startMotive({ unrecognised: ['CurrentMode'] });
  try {
    const result = await run(m, server);
    assert.equal(result.Success, true);
    assert.equal(result.Degraded, true);
    assert.equal(result.DegradedReason, 'Failed to read Motive’s mode');
    assert.deepEqual(result.Unsupported, ['CurrentMode']);
    assert.equal(result.FrameRate, 120, 'later commands still run');
  } finally {
    await server.close();
  }
});

// A slow Motive that does not know `command`: the first send goes unanswered
// until the re-send, then BOTH sends are answered "unrecognised", the second
// arriving 30 ms later, while the next request (whose own reply takes 100 ms)
// is in flight.
function slowUnrecognised(command) {
  let sends = 0;
  return (id, _payload, text, reply) => {
    if (text !== command) return null;
    sends++;
    if (sends === 2) {
      reply(packet(NAT.UNRECOGNIZED));
      setTimeout(() => reply(packet(NAT.UNRECOGNIZED)), 30);
    }
    return [];
  };
}

test('motive does not pin a slow duplicate "unrecognised" reply on the next command', async () => {
  const m = loadMotive();
  const server = await startMotive({ raw: slowUnrecognised('CurrentMode'), replyDelay: 100 });
  try {
    const result = await run(m, server, {
      Timeout: 1200,
      CheckLiveMode: false,
      CheckFrameRate: true,
      ExpectedFrameRate: 120,
    });
    assert.equal(result.FrameRate, 120);
    assert.deepEqual(result.Unsupported, ['CurrentMode']);
    assert.ok(!result.Degraded, result.DegradedReason);
  } finally {
    await server.close();
  }
});

test('motive does not pin a slow duplicate "unrecognised" reply on the model list', async () => {
  const m = loadMotive();
  const server = await startMotive({
    raw: slowUnrecognised('UnitsToMillimeters'),
    replyDelay: 100,
    bodies: [{ id: 1, name: 'Actor_Head', tracked: true }],
  });
  try {
    const result = await run(m, server, {
      Timeout: 2000,
      CheckRigidBodies: true,
      TrackedRigidBodies: ['Actor_Head'],
    });
    assert.deepEqual(result.Unsupported, ['UnitsToMillimeters']);
    assert.ok(!result.Degraded, result.DegradedReason);
    assert.equal(result.RigidBodies[0].State, 'tracked');
  } finally {
    await server.close();
  }
});

test('motive survives short, truncated and junk datagrams', async () => {
  const m = loadMotive();
  const server = await startMotive({
    raw: (id) =>
      id === NAT.CONNECT
        ? [
            Buffer.from([1, 0]),
            Buffer.from([1, 0, 0x10, 0x01, 1, 2, 3]), // claims 272 bytes, has 3
            packet(NAT.SERVERINFO, Buffer.alloc(100)), // too short for sSender
            Buffer.from('HTTP/1.1 400 Bad Request\r\n'),
            packet(NAT.FRAMEOFDATA, Buffer.from([0xff, 0xff, 0xff])),
          ]
        : null,
  });
  try {
    const result = await run(m, server, { Timeout: 600 });
    assert.equal(result.Success, true);
    assert.equal(result.Degraded, true);
    assert.equal(result.DegradedReason, 'Responded, but not with NatNet server info');
  } finally {
    await server.close();
  }
});

test('motive is offline when nothing answers', async () => {
  const m = loadMotive();
  const port = await freeUdpPort();
  const started = Date.now();
  const result = await m.Run({ Address: '127.0.0.1', Settings: { Port: port, Timeout: 600 } });
  assert.equal(result.Success, false);
  // The deadline, or an ICMP reset surfaced as a socket error (Windows).
  assert.ok(result.Error);
  assert.ok(Date.now() - started < 1500);
});

test('motive rejects a missing address, a bad port and IPv6 without probing', async () => {
  const m = loadMotive();
  assert.deepEqual(await m.Run({ Address: '', Settings: {} }), {
    Success: false,
    Error: 'No address configured',
  });
  const bad = await m.Run({ Address: '127.0.0.1', Settings: { Port: 70000 } });
  assert.match(bad.Error, /Invalid port/);
  const v6 = await m.Run({ Address: '::1', Settings: { Timeout: 600 } });
  assert.equal(v6.Success, false);
  assert.match(v6.Error, /IPv4 only/);
});

test('motive Debug escapes device-supplied strings', async () => {
  const m = loadMotive();
  const server = await startMotive({
    name: 'Motive<script>alert(1)</script>',
    sessionPath: 'C:/<img src=x onerror=alert(2)>/',
    bodies: [{ id: 1, name: '<b>Head</b>', tracked: false }],
  });
  try {
    const target = {
      Address: '127.0.0.1',
      Settings: {
        Port: server.port,
        Timeout: 2000,
        CheckRigidBodies: true,
        TrackedRigidBodies: ['<b>Head</b>'],
      },
    };
    const result = await m.Run(target);
    assert.equal(result.IsMotive, true);
    const html = m.Debug(result, target);
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<b>Head'));
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(html.includes('&lt;b&gt;Head&lt;/b&gt;'));
    assert.ok(html.includes('Not tracked'));
    const offline = m.Debug({ Success: false, Error: '<x>' }, target);
    assert.ok(offline.includes('&lt;x&gt;'));
    assert.match(offline, /Settings → Streaming/);
    assert.match(offline, /Local Interface/);
  } finally {
    await server.close();
  }
});

test('motive EvaluateHealth is pure and gated by its toggles', () => {
  const { EvaluateHealth } = loadMotive()._internal;
  const snap = {
    IsNatNet: true,
    IsMotive: true,
    AppName: 'Motive',
    NatNetVersion: '4.1',
    Mode: 1,
    FrameRate: 60,
    RigidBodyDefs: [{ Id: 1, Name: 'A' }],
    ModelDefComplete: true,
    FramesSampled: 10,
    FrameBodies: [{ Id: 1, Frames: 10, TrackedFrames: 0 }],
    FrameError: null,
  };
  const off = {
    CheckLiveMode: false,
    CheckFrameRate: false,
    ExpectedFrameRate: 120,
    CheckRigidBodies: false,
    RigidBodies: ['A'],
  };
  assert.deepEqual(EvaluateHealth(snap, off), []);
  assert.deepEqual(EvaluateHealth(snap, { ...off, CheckLiveMode: true }), [
    'Motive is in Edit mode',
  ]);
  assert.deepEqual(EvaluateHealth({ ...snap, Mode: 3 }, { ...off, CheckLiveMode: true }), [
    'Motive reports an unknown mode (3)',
  ]);
  assert.deepEqual(EvaluateHealth(snap, { ...off, CheckFrameRate: true }), [
    'Frame rate 60 Hz (expected 120)',
  ]);
  assert.deepEqual(EvaluateHealth({ ...snap, FrameRate: null }, { ...off, CheckFrameRate: true }), [
    'Failed to read the frame rate',
  ]);
  assert.deepEqual(EvaluateHealth(snap, { ...off, CheckRigidBodies: true }), [
    'Rigid body A: not tracked',
  ]);
  assert.deepEqual(
    EvaluateHealth(
      { ...snap, RigidBodyDefs: null },
      { ...off, CheckRigidBodies: true, RigidBodies: ['A', '1'] }
    ),
    ['Failed to read Motive’s rigid body list', 'Rigid body 1: not tracked']
  );
  assert.deepEqual(EvaluateHealth({ ...snap, IsNatNet: false }, off), [
    'Responded, but not with NatNet server info',
  ]);
});

test('motive ResolveRigidBodies prefers a name over a numeric id', () => {
  const { ResolveRigidBodies, ParseRigidBodyList } = loadMotive()._internal;
  const evidence = {
    RigidBodyDefs: [
      { Id: 7, Name: '3' },
      { Id: 3, Name: 'Other' },
    ],
    ModelDefComplete: true,
    FramesSampled: 1,
    FrameBodies: [
      { Id: 7, Frames: 1, TrackedFrames: 1 },
      { Id: 3, Frames: 1, TrackedFrames: 0 },
    ],
  };
  const [byName] = ResolveRigidBodies(['3'], evidence);
  assert.equal(byName.Id, 7);
  assert.equal(byName.State, 'tracked');
  assert.deepEqual(ParseRigidBodyList([' A ', 'a', '', null, 'B']), ['A', 'B']);
  assert.deepEqual(ParseRigidBodyList('Solo'), ['Solo']);
  assert.deepEqual(ParseRigidBodyList(undefined), []);
});
