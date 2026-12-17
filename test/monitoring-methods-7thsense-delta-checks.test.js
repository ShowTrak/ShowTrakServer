// 7thsense-delta's optional checks against a fake Delta server: playing, show,
// role, licence and frame advance, and the GPU temperatures read from a fake
// DeltaMonitor.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  load,
  STATUS_FIELDS,
  statusBlock,
  startDelta,
  startMonitor,
  freePort,
  runAgainst,
} = require('../test-support/7thsense-delta-harness');

// --- Assertions ----------------------------------------------------------------------

test('7thsense-delta CheckPlaying flags Stopped and Preparing to Play, passes Playing', async () => {
  const stopped = await runAgainst({}, { CheckPlaying: true });
  assert.equal(stopped.result.DegradedReason, 'Not playing (Stopped)');

  const preparing = await runAgainst(
    { fields: { ...STATUS_FIELDS, 'MODE   ': 'Preparing to Play' } },
    { CheckPlaying: true }
  );
  assert.equal(preparing.result.DegradedReason, 'Preparing to play, not playing');

  const playing = await runAgainst(
    { fields: { ...STATUS_FIELDS, 'MODE   ': 'Playing' } },
    { CheckPlaying: true }
  );
  assert.ok(!playing.result.Degraded, playing.result.DegradedReason);
});

test('7thsense-delta CheckShow ignores case and the .xml extension', async () => {
  const match = await runAgainst({}, { CheckShow: true, ExpectedShow: 'main show' });
  assert.ok(!match.result.Degraded, match.result.DegradedReason);

  const exact = await runAgainst({}, { CheckShow: true, ExpectedShow: 'MAIN SHOW.XML' });
  assert.ok(!exact.result.Degraded, exact.result.DegradedReason);

  const wrong = await runAgainst({}, { CheckShow: true, ExpectedShow: 'Rehearsal' });
  assert.equal(wrong.result.DegradedReason, 'Show "Main Show.xml" loaded, expected "Rehearsal"');

  const unset = await runAgainst({}, { CheckShow: true, ExpectedShow: '  ' });
  assert.equal(unset.result.DegradedReason, 'No expected show set');
});

test('7thsense-delta CheckRole catches a leader change', async () => {
  const ok = await runAgainst({}, { CheckRole: true, ExpectedRole: 'leader' });
  assert.ok(!ok.result.Degraded, ok.result.DegradedReason);

  const wrong = await runAgainst({}, { CheckRole: true, ExpectedRole: 'follower' });
  assert.equal(wrong.result.DegradedReason, 'Server is Leader, expected Follower');

  const noRole = await runAgainst(
    { fields: { ...STATUS_FIELDS, 'SERVER  ': 'ServerNode1' } },
    { CheckRole: true }
  );
  assert.equal(noRole.result.DegradedReason, 'Failed to read the server role');
});

test('7thsense-delta CheckLicence flags a past date, warns ahead, passes Permanent', async () => {
  const m = load();
  const now = new Date(2026, 9, 16, 12, 0, 0).getTime();
  const { AssessLicence } = m._internal;
  assert.equal(AssessLicence('Permanent', now, 7), null);
  assert.equal(AssessLicence('permanent', now, 7), null);
  assert.equal(AssessLicence('30.12.2006', now, 7), 'Licence expired 30.12.2006');
  assert.equal(AssessLicence('16.10.2026', now, 0), 'Licence expires today (16.10.2026)');
  assert.equal(AssessLicence('19.10.2026', now, 7), 'Licence expires 19.10.2026 (in 3 days)');
  assert.equal(AssessLicence('17.10.2026', now, 7), 'Licence expires 17.10.2026 (in 1 day)');
  assert.equal(AssessLicence('30.12.2026', now, 7), null);
  assert.equal(AssessLicence('Demo', now, 7), 'Licence: Demo (neither Permanent nor a date)');
  assert.equal(AssessLicence(null, now, 7), 'Failed to read the licence');

  // Through Run, with the clock pinned.
  const loaded = load();
  loaded._internal.ResetState();
  loaded._internal.SetClock(() => now);
  const server = await startDelta({ fields: { ...STATUS_FIELDS, 'LICENCE ': '30.12.2006' } });
  try {
    const result = await loaded.Run({
      Address: '127.0.0.1',
      Settings: { Port: server.port, Timeout: 2000, CheckLicence: true },
    });
    assert.equal(result.DegradedReason, 'Licence expired 30.12.2006');
    const off = await loaded.Run({
      Address: '127.0.0.1',
      Settings: { Port: server.port, Timeout: 2000 },
    });
    assert.ok(!off.Degraded, 'licence is not checked unless enabled');
  } finally {
    loaded._internal.SetClock(null);
    await server.close();
  }
});

test('7thsense-delta ParseLicenceDate reads dotted, ISO and slash dates', () => {
  const { ParseLicenceDate } = load()._internal;
  assert.deepEqual(ParseLicenceDate('30.12.2006'), { Year: 2006, Month: 12, Day: 30 });
  assert.deepEqual(ParseLicenceDate('2026-12-30'), { Year: 2026, Month: 12, Day: 30 });
  assert.deepEqual(ParseLicenceDate('30/12/2026'), { Year: 2026, Month: 12, Day: 30 });
  assert.deepEqual(ParseLicenceDate('12/30/2026'), { Year: 2026, Month: 12, Day: 30 });
  assert.deepEqual(ParseLicenceDate('Expires 01.02.2027'), { Year: 2027, Month: 2, Day: 1 });
  assert.equal(ParseLicenceDate('31.02.2026'), null);
  assert.equal(ParseLicenceDate('Permanent'), null);
});

test('7thsense-delta AdvanceFrame gives no verdict on first sample, show change, short window or stop', () => {
  const { AdvanceFrame, MIN_ADVANCE_WINDOW_MS: W } = load()._internal;
  const cur = (frame, at, extra = {}) => ({
    ShowFile: 'a.xml',
    Frame: frame,
    Playing: true,
    At: at,
    ...extra,
  });

  const first = AdvanceFrame(null, cur(10, 0));
  assert.equal(first.Verdict, null);
  assert.equal(first.Next.Frame, 10);

  const stalled = AdvanceFrame(first.Next, cur(10, W));
  assert.equal(stalled.Verdict, 'stalled');

  const moving = AdvanceFrame(first.Next, cur(40, W));
  assert.equal(moving.Verdict, 'advancing');

  const looped = AdvanceFrame(first.Next, cur(2, W));
  assert.equal(looped.Verdict, 'advancing');

  // Too soon: the older sample is kept so it is not compared with itself.
  const soon = AdvanceFrame(first.Next, cur(10, W - 1));
  assert.equal(soon.Verdict, null);
  assert.equal(soon.Next, first.Next);

  const showChange = AdvanceFrame(first.Next, cur(10, W, { ShowFile: 'b.xml' }));
  assert.equal(showChange.Verdict, null);
  assert.equal(showChange.Next.ShowFile, 'b.xml');

  const stopped = AdvanceFrame(first.Next, cur(10, W, { Playing: false }));
  assert.equal(stopped.Verdict, null);

  const fromStopped = AdvanceFrame({ ...first.Next, Playing: false }, cur(10, W));
  assert.equal(fromStopped.Verdict, null);

  const noFrame = AdvanceFrame(first.Next, cur(null, W));
  assert.deepEqual(noFrame, { Verdict: null, Next: null });
});

test('7thsense-delta CheckAdvancing through Run keys per check and ignores cached replays', async () => {
  const m = load();
  m._internal.ResetState();
  let clock = 1_000_000;
  m._internal.SetClock(() => clock);
  let frame = 100;
  const server = await startDelta({
    reply: () =>
      statusBlock({ ...STATUS_FIELDS, 'MODE   ': 'Playing', CURRENTFRAME: String(frame) }),
  });
  const run = (checkId) =>
    m.Run({
      Address: '127.0.0.1',
      CheckID: checkId,
      Settings: { Port: server.port, Timeout: 2000, CheckAdvancing: true },
    });
  try {
    const first = await run(7);
    assert.ok(!first.Degraded, 'no verdict on the first probe');
    assert.equal(first.FrameAdvancing, null);

    // A replay of the cached snapshot (same TakenAt) is never compared with itself.
    const replay = await run(7);
    assert.ok(!replay.Degraded, replay.DegradedReason);

    m._internal.ClearCaches();
    clock += 5000;
    frame = 250;
    const moving = await run(7);
    assert.ok(!moving.Degraded, moving.DegradedReason);
    assert.equal(moving.FrameAdvancing, true);

    m._internal.ClearCaches();
    clock += 5000;
    const stuck = await run(7);
    assert.equal(stuck.Degraded, true);
    assert.equal(
      stuck.DegradedReason,
      'Playing, but the frame has not advanced since the previous check (frame 250)'
    );
    assert.equal(stuck.FrameAdvancing, false);

    // Another check on the same server has its own (empty) history.
    const other = await run(8);
    assert.ok(!other.Degraded, other.DegradedReason);
    assert.equal(m._internal.Samples.has('check:7'), true);
    assert.equal(m._internal.Samples.has('check:8'), true);

    assert.equal(m.GetRunCacheKeyExtra({ CheckID: 7 }), 7);
    assert.equal(m.GetRunCacheKeyExtra({}), null);
    assert.equal(m._internal.SampleKey({}, { Address: 'Delta-1', Port: 23 }), 'addr:delta-1:23');
  } finally {
    m._internal.SetClock(null);
    await server.close();
  }
});

// --- GPU temperature (DeltaMonitor) -----------------------------------------------------

async function runWithGpu(monitorOpts, settings = {}) {
  const m = load();
  m._internal.ResetState();
  const delta = await startDelta({});
  const monitor = monitorOpts ? await startMonitor(monitorOpts) : null;
  const httpPort = monitor ? monitor.port : await freePort();
  try {
    const result = await m.Run({
      Address: '127.0.0.1',
      Settings: {
        Port: delta.port,
        Timeout: 2000,
        CheckGpuTemp: true,
        HttpPort: httpPort,
        ...settings,
      },
    });
    return { m, result, requests: monitor ? monitor.requests : [], delta };
  } finally {
    await delta.close();
    if (monitor) await monitor.close();
  }
}

test('7thsense-delta GPU temperatures under the limit pass and are reported', async () => {
  const { result, requests } = await runWithGpu({
    body: {
      GPUS: [
        { GPU_Id: 0, Temperature: 50 },
        { GPU_Id: 1, Temperature: 49 },
      ],
    },
  });
  assert.equal(result.Success, true);
  assert.ok(!result.Degraded, result.DegradedReason);
  assert.deepEqual(result.Gpus, [
    { Id: '0', TemperatureC: 50 },
    { Id: '1', TemperatureC: 49 },
  ]);
  assert.deepEqual(requests, ['GET /api/deltamonitor/server/gputemp']);
});

test('7thsense-delta a GPU over the limit is Degraded per GPU', async () => {
  const { result } = await runWithGpu(
    {
      body: {
        GPUS: [
          { GPU_Id: 0, Temperature: 70 },
          { GPU_Id: 1, Temperature: 91 },
        ],
      },
    },
    { MaxGpuTempC: 85 }
  );
  assert.equal(result.Success, true);
  assert.equal(result.Degraded, true);
  assert.equal(result.DegradedReason, 'GPU 1: 91 °C (limit 85 °C)');
});

test('7thsense-delta missing DeltaMonitor (404, refused, not JSON) is Degraded, never Offline', async () => {
  const { GPU_MISSING } = load()._internal;
  for (const opts of [{ status: 404 }, null, { body: '<html>Stack</html>' }]) {
    const { result } = await runWithGpu(opts);
    assert.equal(result.Success, true, JSON.stringify(opts));
    assert.equal(result.Degraded, true);
    assert.equal(result.DegradedReason, GPU_MISSING);
    assert.equal(result.ServerName, 'ServerNode1');
  }
  assert.match(GPU_MISSING, /R-Series \/ P-Series/);
});

test('7thsense-delta GPU fetch is skipped unless enabled', async () => {
  const { result, requests } = await runWithGpu({}, { CheckGpuTemp: false });
  assert.ok(!result.Degraded, result.DegradedReason);
  assert.equal(result.Gpus, null);
  assert.deepEqual(requests, []);
});

test('7thsense-delta ParseGpuTemps accepts a data wrapper, string temps and any key case', () => {
  const { ParseGpuTemps } = load()._internal;
  assert.deepEqual(ParseGpuTemps({ data: { gpus: [{ gpu_id: 2, temperature: '61' }] } }), [
    { Id: '2', TemperatureC: 61 },
  ]);
  assert.deepEqual(ParseGpuTemps({ GPUS: [{ Temperature: 'n/a' }] }), [
    { Id: '0', TemperatureC: null },
  ]);
  assert.equal(ParseGpuTemps({ data: { status: {} } }), null);
  assert.equal(ParseGpuTemps([1, 2]), null);
  assert.equal(ParseGpuTemps(null), null);
});
