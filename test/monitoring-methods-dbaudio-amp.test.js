// dbaudio-amp's probe against a fake amplifier: the pure helpers, model and
// port detection, the power, channel, device state and name checks, framing,
// offline and not-AES70 answers, and the Debug panels. Actions are in
// monitoring-methods-dbaudio-amp-actions.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { load, ono, ampObjects, startAmp, runWith } = require('../test-support/dbaudio-amp-harness');

// --- Pure helpers ------------------------------------------------------------------

test('object numbers follow the NanoOcp layout', () => {
  const { _internal } = load();
  assert.equal(_internal.AmpONo(0, 0x100), 0x10000100);
  assert.equal(_internal.AmpONo(1, 0x205), 0x10008205);
  assert.equal(_internal.AmpONo(4, 0x402), 0x10020402);
});

test('model detection picks the 5D layout only for a 5D', () => {
  const { _internal } = load();
  assert.equal(_internal.DetectFamily('5D'), '5d');
  assert.equal(_internal.DetectFamily('d&b 5D'), '5d');
  assert.equal(_internal.DetectFamily('D80'), 'dxdy');
  assert.equal(_internal.DetectFamily('D40'), 'dxdy');
  assert.equal(_internal.DetectFamily('15D'), 'dxdy');
  assert.equal(_internal.DetectFamily(null), 'dxdy');
  assert.equal(_internal.FamilyFor('5d', 'D80'), '5d');
  assert.equal(_internal.FamilyFor('dx', '5D'), 'dxdy');
});

test('ports follow the model unless one is set', () => {
  const { _internal } = load();
  const ports = (s) => _internal.PortsFor(_internal.ParseConfig({ Address: 'x', Settings: s }));
  assert.deepEqual(ports({}), [30013, 50014]);
  assert.deepEqual(ports({ Model: 'dx' }), [30013]);
  assert.deepEqual(ports({ Model: 'dy' }), [50014]);
  assert.deepEqual(ports({ Model: '5d' }), [50014]);
  assert.deepEqual(ports({ Model: 'dx', Port: 1234 }), [1234]);
  assert.deepEqual(ports({ Model: 'bogus' }), [30013, 50014]);
});

test('channel list accepts letters and falls back to all four', () => {
  const { _internal } = load();
  assert.deepEqual(_internal.ParseChannels(['b', ' A ', 'x', 'B']), [1, 2]);
  assert.deepEqual(_internal.ParseChannels([]), [1, 2, 3, 4]);
  assert.deepEqual(_internal.ParseChannels(undefined), [1, 2, 3, 4]);
});

// --- Probes against the fake amplifier ---------------------------------------------

test('healthy D80 reads model, power and channels', async () => {
  const amp = await startAmp();
  try {
    const r = await runWith(amp);
    assert.equal(r.Success, true);
    assert.equal(r.Degraded, undefined, r.DegradedReason);
    assert.equal(r.Model, 'D80');
    assert.equal(r.Manufacturer, 'd&b audiotechnik');
    assert.equal(r.FirmwareVersion, '2.10.4');
    assert.equal(r.DeviceName, 'Stage Left');
    assert.equal(r.SerialNumber, 'SN-12345');
    assert.deepEqual(r.DeviceStateFlags, ['Operational']);
    assert.equal(r.PowerOn, true);
    assert.equal(r.Family, 'dxdy');
    assert.equal(r.Port, amp.port);
    assert.equal(r.Channels.length, 4);
    assert.deepEqual(
      r.Channels.map((c) => [c.Channel, c.Muted, c.SignalPresent, c.Overload]),
      [
        ['A', false, true, false],
        ['B', false, true, false],
        ['C', false, true, false],
        ['D', false, true, false],
      ]
    );
    assert.ok(typeof r.LatencyMs === 'number');
    // Only reads went out, as CommandResponseRequired, protocol version 1.
    assert.ok(amp.received.every((c) => c.type === 1 && c.version === 1));
    const methods = new Set(amp.received.map((c) => c.key.split(':')[1]));
    for (const m of methods) assert.ok(['3.6', '3.4', '3.3', '3.13', '4.1', '5.1'].includes(m), m);
    assert.ok(amp.received.some((c) => c.key === `${0x10000100}:4.1`));
  } finally {
    await amp.close();
  }
});

test('a 5D is detected and read with its own object numbers', async () => {
  const amp = await startAmp({ objects: ampObjects({ model: '5D', family: '5d' }) });
  try {
    const r = await runWith(amp);
    assert.equal(r.Family, '5d');
    assert.equal(r.PowerOn, true);
    assert.equal(r.Degraded, undefined, r.DegradedReason);
    assert.ok(amp.received.some((c) => c.key === `${0x10000101}:4.1`));
  } finally {
    await amp.close();
  }
});

test('the model setting overrides detection', async () => {
  // A 5D layout named like a D80: only the explicit 5D setting reads it right.
  const amp = await startAmp({ objects: ampObjects({ model: 'D80', family: '5d' }) });
  try {
    const wrong = await runWith(amp);
    assert.equal(wrong.Degraded, true);
    assert.match(
      wrong.DegradedReason,
      /Power state not readable \(object not found on this amplifier; check the amplifier model setting\)/
    );
    const right = await runWith(amp, { Model: '5d' });
    assert.equal(right.Degraded, undefined, right.DegradedReason);
  } finally {
    await amp.close();
  }
});

test('standby is degraded and suppresses the signal check', async () => {
  const amp = await startAmp({
    objects: ampObjects({ power: 0, isp: [false, false, false, false] }),
  });
  try {
    const r = await runWith(amp, { RequireSignal: true });
    assert.equal(r.Success, true);
    assert.equal(r.PowerOn, false);
    assert.equal(r.DegradedReason, 'Amplifier is in standby');
    const off = await runWith(amp, { RequirePowerOn: false, RequireSignal: true });
    assert.equal(off.Degraded, undefined);
  } finally {
    await amp.close();
  }
});

test('overload is degraded by default and respects the channel list', async () => {
  const amp = await startAmp({ objects: ampObjects({ ovl: [false, true, false, true] }) });
  try {
    const r = await runWith(amp);
    assert.equal(r.DegradedReason, 'Overload on channels B, D');
    const onlyA = await runWith(amp, { Channels: ['A', 'C'] });
    assert.equal(onlyA.Degraded, undefined);
    const disabled = await runWith(amp, { CheckOverload: false });
    assert.equal(disabled.Degraded, undefined);
  } finally {
    await amp.close();
  }
});

test('mute, limiting and signal checks are opt-in', async () => {
  const amp = await startAmp({
    objects: ampObjects({
      muted: [true, false, false, false],
      gr: [false, false, true, false],
      isp: [true, true, true, false],
    }),
  });
  try {
    const quiet = await runWith(amp);
    assert.equal(quiet.Degraded, undefined);
    const r = await runWith(amp, {
      CheckMute: true,
      CheckGainReduction: true,
      RequireSignal: true,
    });
    assert.equal(
      r.DegradedReason,
      'Muted: channel A; Limiting on channel C; No input signal on channel D'
    );
  } finally {
    await amp.close();
  }
});

test('device state flags degrade; an unimplemented GetState does not', async () => {
  const bad = await startAmp({ objects: ampObjects({ state: 0x0004 | 0x0010 }) });
  try {
    const r = await runWith(bad);
    assert.equal(r.DegradedReason, 'Amplifier reports an error; Amplifier is updating firmware');
    const off = await runWith(bad, { CheckDeviceState: false });
    assert.equal(off.Degraded, undefined);
  } finally {
    await bad.close();
  }
  const none = await startAmp({ objects: ampObjects({ state: null }) });
  try {
    const r = await runWith(none);
    assert.equal(r.Degraded, undefined);
    assert.equal(r.DeviceState, null);
    assert.equal(r.DeviceStateFlags, null);
  } finally {
    await none.close();
  }
});

test('device name check, with a multi-byte UTF-8 name', async () => {
  const amp = await startAmp({ objects: ampObjects({ name: 'Bühne Links 🎛' }) });
  try {
    const r = await runWith(amp, { CheckName: true, ExpectedName: 'bühne links 🎛' });
    assert.equal(r.DeviceName, 'Bühne Links 🎛');
    assert.equal(r.Degraded, undefined);
    const wrong = await runWith(amp, { CheckName: true, ExpectedName: 'Stage Right' });
    assert.equal(wrong.DegradedReason, 'Device name "Bühne Links 🎛" (expected "Stage Right")');
  } finally {
    await amp.close();
  }
});

test('unreadable channel objects are reported for enabled checks only', async () => {
  const objects = ampObjects();
  delete objects[`${ono(3, 0x402)}:5.1`];
  const amp = await startAmp({ objects });
  try {
    const r = await runWith(amp);
    assert.equal(
      r.DegradedReason,
      'Overload not readable on channel C (object not found on this amplifier)'
    );
    assert.deepEqual(r.Channels[2].Errors, ['Overload: object not found on this amplifier']);
    const off = await runWith(amp, { CheckOverload: false });
    assert.equal(off.Degraded, undefined);
  } finally {
    await amp.close();
  }
});

test('fragmented replies, batched responses and unsolicited messages', async () => {
  for (const opts of [{ fragment: true }, { batch: true, chatter: true }]) {
    const amp = await startAmp(opts);
    try {
      const r = await runWith(amp);
      assert.equal(r.Success, true);
      assert.equal(r.Degraded, undefined, JSON.stringify(opts) + ' ' + r.DegradedReason);
      assert.equal(r.Model, 'D80');
      assert.equal(r.Channels.length, 4);
    } finally {
      await amp.close();
    }
  }
});

test('a non-AES70 answer is reachable but degraded', async () => {
  const amp = await startAmp({ raw: 'HTTP/1.1 400 Bad Request\r\n\r\n' });
  try {
    const r = await runWith(amp);
    assert.equal(r.Success, true);
    assert.equal(r.IsAes70, false);
    assert.equal(r.DegradedReason, 'Responded, but not as an AES70 (OCA) device');
  } finally {
    await amp.close();
  }
});

test('a bogus message size is treated as not AES70', async () => {
  const junk = Buffer.from([0x3b, 0, 1, 0xff, 0xff, 0xff, 0xff, 3, 0, 1]);
  const amp = await startAmp({ raw: junk });
  try {
    const r = await runWith(amp);
    assert.equal(r.IsAes70, false);
  } finally {
    await amp.close();
  }
});

test('refused connection is offline with the degraded flag', async () => {
  const amp = await startAmp();
  const port = amp.port;
  await amp.close();
  const m = load();
  const r = await m.Run({ Address: '127.0.0.1', Settings: { Port: port, Timeout: 1000 } });
  assert.equal(r.Success, false);
  assert.equal(r.Degraded, true);
  assert.match(r.Error, /ECONNREFUSED/);
});

test('silent device times out inside the budget', async () => {
  const amp = await startAmp({ raw: '' });
  try {
    const started = Date.now();
    const r = await runWith(amp, { Timeout: 600 });
    const elapsed = Date.now() - started;
    assert.equal(r.Success, false);
    assert.match(r.Error, /No reply after 600ms/);
    assert.ok(elapsed < 1100, `took ${elapsed}ms`);
  } finally {
    await amp.close();
  }
});

test('the timeout is a budget for the whole probe', async () => {
  // The manager answers at once, the amplifier objects only after the budget.
  const amp = await startAmp({ delayAmpMs: 900 });
  try {
    const started = Date.now();
    const r = await runWith(amp, { Timeout: 600 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `took ${elapsed}ms`);
    assert.equal(r.Success, true);
    assert.equal(r.Model, 'D80');
    assert.equal(r.DegradedReason, 'The amplifier did not answer every read in time');
  } finally {
    await amp.close();
  }
});

test('a missing address fails without connecting', async () => {
  const m = load();
  const r = await m.Run({ Address: '', Settings: {} });
  assert.deepEqual(r, { Success: false, Error: 'No address configured' });
});

// --- Debug renderer ------------------------------------------------------------------

test('Debug renders offline, not-AES70 and healthy panels, escaping device text', async () => {
  const m = load();
  const target = { Address: '10.0.0.5', Settings: { Port: 30013 } };
  const offline = m.Debug({ Success: false, Error: 'connect ECONNREFUSED' }, target);
  assert.match(offline, /Offline/);
  assert.match(offline, /ECONNREFUSED/);
  assert.match(offline, /TCP 30013/);

  const notOca = m.Debug({ Success: true, Degraded: true, IsAes70: false, LatencyMs: 3 }, target);
  assert.match(notOca, /not as an AES70/);

  const amp = await startAmp({
    objects: ampObjects({
      name: '<img src=x onerror=alert(1)>',
      muted: [false, true, false, false],
    }),
  });
  try {
    const t = { Address: '127.0.0.1', Settings: { Port: amp.port, CheckMute: true } };
    const r = await m.Run(t);
    const html = m.Debug(r, t);
    assert.ok(!html.includes('<img'), 'device name must be escaped');
    assert.match(html, /&lt;img/);
    assert.match(html, /D80/);
    assert.match(html, /Channel A/);
    assert.match(html, /Channel D/);
    assert.match(html, /Muted/);
    assert.match(html, /Signal yes · Limiting no · Overload no/);
    assert.match(html, /Operational/);
    assert.match(html, />On</);
  } finally {
    await amp.close();
  }
});

test('Debug shows standby and unknown power', () => {
  const m = load();
  const target = { Address: '10.0.0.5', Settings: {} };
  const base = { Success: true, IsAes70: true, LatencyMs: 2, Channels: [] };
  assert.match(m.Debug({ ...base, PowerOn: false }, target), /Standby/);
  assert.match(
    m.Debug({ ...base, PowerOn: null, PowerError: 'BadONo' }, target),
    /Unknown \(BadONo\)/
  );
  // Auto port shows both candidates while offline.
  assert.match(m.Debug({ Success: false, Error: 'x' }, target), /30013 or 50014/);
});
