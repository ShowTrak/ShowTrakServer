// tascam-mx8a against a fake unit: the probe (login, device read, test tone and
// mute checks, framing, offline and wrong-device answers, Debug) and the
// actions. Live levels and live control are in
// monitoring-methods-tascam-mx8a-live-levels.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const { load, withUnit, target } = require('../test-support/tascam-mx8a-harness');

test('happy path: login, device read, reads only', async () => {
  const M = load();
  await withUnit({}, async (unit) => {
    const r = await M.Run(target(unit.port));
    assert.equal(r.Success, true, r.Error);
    assert.equal(r.Degraded, undefined, r.DegradedReason);
    assert.equal(r.Login, 'ok');
    assert.equal(r.Model, 'MX-8A');
    assert.equal(r.DeviceName, 'Rack A');
    assert.equal(r.Firmware, 'V1.10B0022');
    assert.equal(r.Serial, 'AB12CD34');
    assert.equal(r.SampleRate, 48000);
    assert.equal(r.TestTone, false);
    assert.equal(r.Mutes, null);
    assert.deepEqual(unit.received, [
      '',
      '',
      'GET DEVICE/MODELNAME DEVICE/NAME DEVICE/VER/SYSTEM DEVICE/SERIAL DEVICE/SAMPLE TESTTONE/ENABLE',
    ]);
    assert.ok(unit.received.every((l) => !l.startsWith('SET')));
  });
});

test('password is sent after the prompt; a wrong one is degraded, not offline', async () => {
  const M = load();
  await withUnit({ password: 'secret' }, async (unit) => {
    const ok = await M.Run(target(unit.port, { Password: 'secret' }));
    assert.equal(ok.Degraded, undefined, ok.DegradedReason);
    assert.equal(unit.received[1], 'secret');
    const bad = await M.Run(target(unit.port, { Password: 'nope' }));
    assert.equal(bad.Success, true);
    assert.equal(bad.Login, 'refused');
    assert.match(bad.DegradedReason, /refused the password \("Login Failed"\)/);
  });
  const M2 = load();
  const r = await M2.Run(target(1, { Password: 'a\r\nGET X' }));
  assert.equal(r.Error, 'The password cannot contain line breaks');
});

test('another controller connected: online, not degraded, nothing read', async () => {
  const M = load();
  await withUnit({ busy: true }, async (unit) => {
    const r = await M.Run(target(unit.port, { CheckMutes: true, MonitoredInputs: [1] }));
    assert.equal(r.Success, true, r.Error);
    assert.equal(r.Degraded, undefined, r.DegradedReason);
    assert.equal(r.Login, 'busy');
    assert.equal(r.Model, null);
    assert.match(M.Debug(r, target(unit.port)), /only control connection/);
  });
});

test('test tone on degrades by default and names the outputs; can be turned off', async () => {
  const M = load();
  const state = {
    'TESTTONE/ENABLE': 'ON',
    'ANLGOUT/2/TESTTONE': 'ON',
    'ANLGOUT/5/TESTTONE': 'ON',
  };
  await withUnit({ state }, async (unit) => {
    const r = await M.Run(target(unit.port));
    assert.equal(r.Degraded, true);
    assert.equal(r.DegradedReason, 'Test tone is on (outputs 2, 5)');
    assert.deepEqual(r.TestToneOutputs, [2, 5]);
    const off = await M.Run(target(unit.port, { CheckTestTone: false }));
    assert.equal(off.Degraded, undefined, off.DegradedReason);
  });
});

test('mute checks: muted channels named, unknown keys and invalid entries reported', async () => {
  const M = load();
  const state = {
    'ANLGIN/3/MUTE': 'ON',
    'ANLGIN/3/NAME': '"Name on the unit"',
    'ANLGOUT/8/MUTE': 'ON',
  };
  await withUnit({ state }, async (unit) => {
    delete unit.state['MIX/2/MUTE'];
    const r = await M.Run(
      target(unit.port, {
        CheckMutes: true,
        MonitoredInputs: [1, 3, 3],
        MonitoredMixes: [2],
        MonitoredOutputs: [8, 9],
        InputLabels: ['', '', 'Lectern Mic'],
      })
    );
    assert.equal(r.Degraded, true);
    assert.match(r.DegradedReason, /Input 3 \(Lectern Mic\) is muted/);
    assert.match(r.DegradedReason, /Output 8 is muted/);
    assert.match(r.DegradedReason, /Mix 2 mute not read \(not available on this unit\)/);
    assert.match(r.DegradedReason, /Invalid channel "Output 9" \(use 1 to 8\)/);
    assert.doesNotMatch(r.DegradedReason, /Input 1/);
    assert.ok(
      unit.received.includes('GET ANLGIN/1/MUTE ANLGIN/3/MUTE MIX/2/MUTE ANLGOUT/8/MUTE'),
      unit.received.join('\n')
    );
    // Names come from the check's settings; the unit's are never read.
    assert.ok(
      unit.received.every((l) => !/(ANLGIN|ANLGOUT|MIX)\/\d\/NAME/.test(l)),
      unit.received.join('\n')
    );
  });
});

test('pushed NOTIFY / METER lines are skipped, fragmented UTF-8 reassembled', async () => {
  const M = load();
  const state = { 'ANLGIN/1/MUTE': 'ON', 'DEVICE/NAME': '"Bühne Rack"' };
  await withUnit({ push: true, fragment: true, state }, async (unit) => {
    const r = await M.Run(
      target(unit.port, { Timeout: 4000, CheckMutes: true, MonitoredInputs: [1] })
    );
    assert.equal(r.Success, true, r.Error);
    assert.equal(r.Model, 'MX-8A');
    assert.equal(r.DeviceName, 'Bühne Rack');
    assert.equal(r.DegradedReason, 'Input 1 is muted');
  });
});

test('wrong device: a reply other than the login prompt is reachable but degraded', async () => {
  const M = load();
  await withUnit({ raw: 'HTTP/1.1 400 Bad Request\r\n\r\n' }, async (unit) => {
    const r = await M.Run(target(unit.port));
    assert.equal(r.Success, true);
    assert.equal(r.Login, 'unexpected');
    assert.equal(r.LoginReply, 'HTTP/1.1 400 Bad Request');
    assert.match(r.DegradedReason, /not as a TASCAM MX-8A control port/);
  });
});

test('silent device: offline after the budget', async () => {
  const M = load();
  await withUnit({ raw: '' }, async (unit) => {
    const started = Date.now();
    const r = await M.Run(target(unit.port, { Timeout: 500 }));
    assert.equal(r.Success, false);
    assert.match(r.Error, /No reply from the MX-8A after 500ms/);
    assert.ok(Date.now() - started < 1500);
  });
});

test('a read that never answers is cut off by the whole-session budget', async () => {
  const M = load();
  await withUnit({ silentOn: 'GET ANLGIN/2/MUTE' }, async (unit) => {
    const r = await M.Run(
      target(unit.port, { Timeout: 600, CheckMutes: true, MonitoredInputs: [2] })
    );
    assert.equal(r.Success, true);
    assert.equal(r.DegradedReason, 'The unit did not finish the mute read in time');
    assert.equal(r.Model, 'MX-8A');
  });
});

test('refused connection is offline-degraded and no address is an error', async () => {
  const M = load();
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  const r = await M.Run(target(port));
  assert.equal(r.Success, false);
  assert.match(r.Error, /ECONNREFUSED/);
  assert.equal((await M.Run({ Settings: {} })).Error, 'No address configured');
});

test('pure helpers', () => {
  const M = load();
  const { SplitParams, ParseReply, NextReplyLine, FormatFirmware } = M._internal;
  assert.deepEqual(SplitParams('A:"x y" B:ON'), ['A:"x y"', 'B:ON']);
  assert.deepEqual(ParseReply('OK GET CID:12345678 ANLGIN/1/MUTE:ON ANLGIN/1/NAME:"a b"'), {
    Type: 'GET',
    Values: { 'ANLGIN/1/MUTE': 'ON', 'ANLGIN/1/NAME': 'a b' },
  });
  // The spec's error example has no leading OK.
  assert.deepEqual(ParseReply('GET ANLGIN/1/MUTEE:ERR1').Values, { 'ANLGIN/1/MUTEE': 'ERR1' });
  assert.deepEqual(ParseReply('OK SET'), { Type: 'SET', Values: {} });
  assert.equal(ParseReply('NG PUT ANLGIN/1/MUTE:ON'), null);
  assert.equal(NextReplyLine('NOTIFY A:1\r\nMETER B:2\r\n'), null);
  assert.equal(NextReplyLine('NOTIFY A:1\r\nOK SET\r\nrest'), 'NOTIFY A:1\r\nOK SET\r\n'.length);
  assert.equal(FormatFirmware('V1.00B0010'), '1.00 (build 0010)');
  assert.equal(FormatFirmware('weird'), 'weird');
});

test('Debug renders healthy, mutes, offline and escapes device text', async () => {
  const M = load();
  const state = { 'ANLGIN/3/MUTE': 'ON' };
  await withUnit({ state }, async (unit) => {
    const t = target(unit.port, {
      CheckMutes: true,
      MonitoredInputs: [1, 3],
      InputLabels: ['', '', '<b>Mic</b>'],
    });
    const r = await M.Run(t);
    const html = M.Debug(r, t);
    assert.match(html, /1\.10 \(build 0022\)/);
    assert.match(html, /48 kHz/);
    assert.match(html, /Input 3 \(&lt;b&gt;Mic&lt;\/b&gt;\)/);
    assert.doesNotMatch(html, /<b>Mic/);
  });
  const wrong = M.Debug(
    { Success: true, Degraded: true, Login: 'unexpected', LoginReply: '<script>' },
    target(1)
  );
  assert.match(wrong, /&lt;script&gt;/);
  assert.doesNotMatch(wrong, /<script>/);
  assert.match(M.Debug({ Success: false, Error: 'x' }, target(1)), /Offline/);
});

test('mute checkboxes: channel IDs and numbers saved before them both work', async () => {
  const M = load();
  const state = { 'ANLGIN/3/MUTE': 'ON', 'MIX/2/MUTE': 'ON', 'ANLGOUT/8/MUTE': 'ON' };
  await withUnit({ state }, async (unit) => {
    const r = await M.Run(
      target(unit.port, {
        CheckMutes: true,
        // New: IDs from the checkboxes. A wrong group's ID is reported, not read.
        MonitoredInputs: ['in:3', 'in:1', 'out:3'],
        // Old: a typed list of numbers, as 3.28.12 saved it.
        MonitoredMixes: [2],
        MonitoredOutputs: ['8'],
      })
    );
    assert.match(r.DegradedReason, /Input 3 is muted/);
    assert.match(r.DegradedReason, /Mix 2 is muted/);
    assert.match(r.DegradedReason, /Output 8 is muted/);
    assert.match(r.DegradedReason, /Invalid channel "Input out:3"/);
    assert.doesNotMatch(r.DegradedReason, /Input 1/);
  });
});

// --- Actions ------------------------------------------------------------------

test('actions: declared IDs and Destructive flags', () => {
  const M = load();
  const byId = Object.fromEntries(M.Actions.map((a) => [a.ID, a]));
  assert.deepEqual(Object.keys(byId), [
    'identify',
    'testtone.off',
    'input.mute',
    'input.unmute',
    'mix.mute',
    'mix.unmute',
    'output.mute',
    'output.unmute',
    'reboot',
  ]);
  const destructive = M.Actions.filter((a) => a.Destructive).map((a) => a.ID);
  assert.deepEqual(destructive, ['input.mute', 'mix.mute', 'output.mute', 'reboot']);
  for (const a of M.Actions) assert.ok(!a.AllowedWhileOffline);
});

test('actions log in, send one SET and read OK SET; refusals are specific', async () => {
  const M = load();
  await withUnit({ password: 'pw', push: true, rejectKeys: ['ANLGOUT/4/MUTE'] }, async (unit) => {
    const t = target(unit.port, { Password: 'pw' });
    assert.deepEqual(await M.RunAction(t, 'input.mute', { Channel: 3 }), {
      Success: true,
      Detail: 'Input 3 muted',
    });
    assert.equal(unit.state['ANLGIN/3/MUTE'], 'ON');
    assert.deepEqual(await M.RunAction(t, 'mix.unmute', { Channel: '2' }), {
      Success: true,
      Detail: 'Mix bus 2 unmuted',
    });
    assert.deepEqual(await M.RunAction(t, 'identify', {}), {
      Success: true,
      Detail: 'Identifying',
    });
    assert.deepEqual(await M.RunAction(t, 'testtone.off', {}), {
      Success: true,
      Detail: 'Test tone off',
    });
    const refused = await M.RunAction(t, 'output.mute', { Channel: 4 });
    assert.equal(refused.Success, false);
    assert.match(refused.Error, /refused ANLGOUT\/4\/MUTE \(value refused\)/);
    assert.deepEqual(
      unit.received.filter((l) => l.startsWith('SET')),
      [
        'SET ANLGIN/3/MUTE:ON',
        'SET MIX/2/MUTE:OFF',
        'SET DEVICE/IDENTIFY:EXE',
        'SET TESTTONE/ENABLE:OFF',
        'SET ANLGOUT/4/MUTE:ON',
      ]
    );
  });
});

test('reboot counts a dropped connection as done', async () => {
  const M = load();
  await withUnit({}, async (unit) => {
    assert.deepEqual(await M.RunAction(target(unit.port), 'reboot', {}), {
      Success: true,
      Detail: 'Rebooting',
    });
  });
});

test('actions: busy, wrong password and bad params', async () => {
  const M = load();
  await withUnit({ busy: true }, async (unit) => {
    const r = await M.RunAction(target(unit.port), 'identify', {});
    assert.equal(r.Success, false);
    assert.match(r.Error, /holds the unit’s only control connection/);
  });
  await withUnit({ password: 'pw' }, async (unit) => {
    const r = await M.RunAction(target(unit.port, { Password: 'x' }), 'identify', {});
    assert.match(r.Error, /refused the password/);
  });
  await withUnit({}, async (unit) => {
    const t = target(unit.port);
    for (const [id, params] of [
      ['input.mute', {}],
      ['input.mute', { Channel: '' }],
      ['input.mute', { Channel: 0 }],
      ['mix.mute', { Channel: 9 }],
      ['output.mute', { Channel: '1 ANLGIN/2/MUTE:ON' }],
      ['output.mute', { Channel: 1.5 }],
      ['output.mute', { Channel: true }],
    ]) {
      const r = await M.RunAction(t, id, params);
      assert.equal(r.Success, false, `${id} ${JSON.stringify(params)}`);
      assert.match(r.Error, /number must be a number from 1 to 8/);
    }
    assert.match((await M.RunAction(t, 'nope', {})).Error, /Unknown MX-8A action/);
    assert.deepEqual(unit.received, []);
  });
});

test('DescribeAction binds the channel', () => {
  const M = load();
  assert.equal(M.DescribeAction('input.mute', { Channel: 3 }), 'Mute Input 3');
  assert.equal(M.DescribeAction('mix.unmute', { Channel: '2' }), 'Unmute Mix Bus 2');
  assert.equal(M.DescribeAction('input.mute', {}), null);
  assert.equal(M.DescribeAction('reboot', {}), 'Reboot');
  assert.equal(M.DescribeAction('nope', {}), null);
});
