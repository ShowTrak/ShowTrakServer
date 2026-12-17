// dbaudio-amp's actions (power on, standby, mute and unmute) against a fake
// amplifier: the bytes sent, channel checks, refusals and failures, favourite
// labels, and that the probe itself never sends a parameter.
const test = require('node:test');
const assert = require('node:assert/strict');

const { load, ono, ampObjects, startAmp, runWith } = require('../test-support/dbaudio-amp-harness');

function actionTarget(amp, settings = {}) {
  return { Address: '127.0.0.1', Settings: { Port: amp.port, Timeout: 2000, ...settings } };
}

// Only the commands that carry parameters (the Sets), as [key, params hex].
function setsOf(amp) {
  return amp.received.filter((r) => r.paramCount > 0).map((r) => [r.key, r.params.toString('hex')]);
}

test('actions are declared with the agreed IDs, params and confirmation flags', () => {
  const m = load();
  const byId = Object.fromEntries(m.Actions.map((a) => [a.ID, a]));
  assert.deepEqual(Object.keys(byId), ['power.on', 'power.standby', 'mute.on', 'mute.off']);
  assert.ok(!byId['power.on'].Destructive);
  assert.equal(byId['power.standby'].Destructive, true);
  assert.equal(byId['mute.on'].Destructive, true);
  assert.ok(!byId['mute.off'].Destructive);
  for (const a of m.Actions) assert.ok(!a.AllowedWhileOffline, a.ID);
  assert.equal(byId['mute.on'].Params[0].Key, 'Channel');
  assert.deepEqual(
    byId['mute.on'].Params[0].Options.map((o) => o.value),
    ['all', 'A', 'B', 'C', 'D']
  );
  assert.equal(typeof m.RunAction, 'function');
  assert.equal(m.InvalidateCaches, undefined, 'nothing is cached');
});

test('Power On sends OcaSwitch.SetPosition(1) to Settings_PwrOn, byte for byte', async () => {
  const amp = await startAmp();
  try {
    const r = await load().RunAction(actionTarget(amp, { Model: 'dx' }), 'power.on', {});
    assert.deepEqual(r, { Success: true, Detail: 'Amplifier powered on' });
    // An explicit model needs no read first: the Set is the only command sent.
    assert.equal(amp.received.length, 1);
    const expected = Buffer.from(
      '3b' + // sync
        '0001' + // protocol version 1
        '0000001c' + // message size: 9-byte header + 19-byte PDU
        '01' + // CommandResponseRequired
        '0001' + // one PDU
        '00000013' + // command size 17 + 2
        '00000001' + // handle
        '10000100' + // ONo: type 1, channel 0, Settings_PwrOn 0x100
        '0004' + // def level (OcaSwitch)
        '0002' + // SetPosition
        '01' + // one parameter
        '0001', // position 1 = on
      'hex'
    );
    assert.deepEqual(amp.received[0].raw, expected);
  } finally {
    await amp.close();
  }
});

test('Standby sends position 0; a 5D found by auto-detection uses its own power object', async () => {
  const amp = await startAmp({ objects: ampObjects({ model: '5D', family: '5d' }) });
  try {
    const r = await load().RunAction(actionTarget(amp), 'power.standby', {});
    assert.deepEqual(r, { Success: true, Detail: 'Amplifier put into standby' });
    // Model read first (auto), then the Set on the 5D's PwrOn 0x101.
    assert.deepEqual(
      amp.received.map((x) => x.key),
      ['1:3.6', `${ono(0, 0x101)}:4.2`]
    );
    assert.deepEqual(setsOf(amp), [[`${ono(0, 0x101)}:4.2`, '0000']]);
  } finally {
    await amp.close();
  }
});

test('Mute Channel sets OcaMute state 1 on that channel; Unmute sends 2', async () => {
  const amp = await startAmp();
  try {
    const m = load();
    const muted = await m.RunAction(actionTarget(amp), 'mute.on', { Channel: 'b' });
    assert.deepEqual(muted, { Success: true, Detail: 'Channel B muted' });
    const unmuted = await m.RunAction(actionTarget(amp), 'mute.off', { Channel: '3' });
    assert.deepEqual(unmuted, { Success: true, Detail: 'Channel C unmuted' });
    assert.deepEqual(setsOf(amp), [
      [`${ono(2, 0x205)}:4.2`, '01'],
      [`${ono(3, 0x205)}:4.2`, '02'],
    ]);
  } finally {
    await amp.close();
  }
});

test('Mute All sets every channel', async () => {
  const amp = await startAmp();
  try {
    const r = await load().RunAction(actionTarget(amp), 'mute.on', { Channel: 'all' });
    assert.deepEqual(r, { Success: true, Detail: 'All channels muted' });
    assert.deepEqual(
      setsOf(amp).sort(),
      [1, 2, 3, 4].map((ch) => [`${ono(ch, 0x205)}:4.2`, '01']).sort()
    );
  } finally {
    await amp.close();
  }
});

test('a bad channel is refused before anything is sent', async () => {
  const amp = await startAmp();
  try {
    const m = load();
    for (const Channel of ['E', '5', '', 'A,B', null]) {
      const r = await m.RunAction(actionTarget(amp), 'mute.on', { Channel });
      assert.deepEqual(r, { Success: false, Error: 'Choose a channel: A, B, C, D or All' });
    }
    const unknown = await m.RunAction(actionTarget(amp), 'preset.recall', {});
    assert.equal(unknown.Success, false);
    assert.match(unknown.Error, /Unknown d&b amplifier action/);
    assert.equal(amp.received.length, 0);
  } finally {
    await amp.close();
  }
});

test('a refused Set is reported with the amplifier’s reason', async () => {
  const objects = ampObjects();
  objects[`${ono(0, 0x100)}:4.2`] = { status: 3 }; // Locked
  objects[`${ono(4, 0x205)}:4.2`] = { status: 15 }; // PermissionDenied
  const amp = await startAmp({ objects });
  try {
    const m = load();
    const power = await m.RunAction(actionTarget(amp, { Model: 'dx' }), 'power.standby', {});
    assert.deepEqual(power, { Success: false, Error: 'The amplifier refused: Locked' });
    const all = await m.RunAction(actionTarget(amp), 'mute.on', { Channel: 'all' });
    assert.deepEqual(all, {
      Success: false,
      Error: 'Channels A, B, C muted, but the amplifier refused channel D: PermissionDenied',
    });
  } finally {
    await amp.close();
  }
});

test('power on a mis-detected layout points at the model setting', async () => {
  // A 5D layout reporting a D80 name: auto picks the D80 power object.
  const amp = await startAmp({ objects: ampObjects({ model: 'D80', family: '5d' }) });
  try {
    const r = await load().RunAction(actionTarget(amp), 'power.on', {});
    assert.deepEqual(r, {
      Success: false,
      Error:
        'The amplifier refused: object not found on this amplifier; check the amplifier model setting',
    });
  } finally {
    await amp.close();
  }
});

test('an action against a silent or absent amplifier fails inside the budget', async () => {
  const objects = ampObjects();
  objects[`${ono(1, 0x205)}:4.2`] = { silent: true };
  const amp = await startAmp({ objects });
  try {
    const m = load();
    const started = Date.now();
    const r = await m.RunAction(actionTarget(amp, { Timeout: 600 }), 'mute.off', { Channel: 'A' });
    assert.ok(Date.now() - started < 1500);
    assert.equal(r.Success, false);
    assert.match(r.Error, /No reply after/);
  } finally {
    await amp.close();
  }
  const port = amp.port; // closed now: refused
  const refused = await load().RunAction(
    { Address: '127.0.0.1', Settings: { Port: port, Timeout: 600 } },
    'power.on',
    {}
  );
  assert.equal(refused.Success, false);
  assert.match(refused.Error, /ECONNREFUSED/);
  const none = await load().RunAction({ Settings: {} }, 'power.on', {});
  assert.deepEqual(none, { Success: false, Error: 'No address configured' });
});

test('DescribeAction binds the channel into favourite labels', () => {
  const m = load();
  assert.equal(m.DescribeAction('mute.on', { Channel: 'c' }), 'Mute Channel C');
  assert.equal(m.DescribeAction('mute.off', { Channel: 'all' }), 'Unmute All Channels');
  assert.equal(m.DescribeAction('mute.on', { Channel: 'Z' }), null);
  assert.equal(m.DescribeAction('power.on', {}), null);
});

test('the probe never sends a parameter (read-only)', async () => {
  const amp = await startAmp();
  try {
    await runWith(amp, { CheckMute: true, CheckGainReduction: true, RequireSignal: true });
    assert.ok(amp.received.length > 10);
    for (const r of amp.received) {
      assert.equal(r.paramCount, 0, r.key);
      assert.match(r.key, /:\d+\.1$|:3\.\d+$/, r.key);
    }
  } finally {
    await amp.close();
  }
});
