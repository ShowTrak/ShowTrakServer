// tascam-mx8a's live levels and live control: metering over the unit's one
// control connection, sharing it between viewers, tiles and checks, channel
// names, the silence threshold, faders and mutes, and handing the connection
// over on a settings save.
const test = require('node:test');
const assert = require('node:assert/strict');

const { load, withUnit, target } = require('../test-support/tascam-mx8a-harness');

// --- Live levels ----------------------------------------------------------------

function waitFor(predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = predicate();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out waiting'));
      setTimeout(tick, 20);
    };
    tick();
  });
}

test('HasLiveLevels follows the toggle; MeterToDb reads the spec table', () => {
  const M = load();
  assert.equal(M.HasLiveLevels(target(1)), false);
  assert.equal(M.HasLiveLevels(target(1, { ReadLevels: true })), true);
  const { MeterToDb } = M._internal;
  assert.equal(MeterToDb('80000000'), 0);
  assert.equal(MeterToDb('4026E73C'), -6);
  assert.equal(MeterToDb('0020C49B'), -60);
  assert.equal(MeterToDb('00000000'), null);
  assert.equal(MeterToDb('zz'), null);
});

test('live levels: meters stream, the check reads over the same connection, and stopping restores', async () => {
  const M = load();
  const state = { 'ANLGIN/5/METER/PRE': 'ON' };
  const levels = { 1: '80000000', 2: '4026E73C' };
  await withUnit({ state, levels, single: true }, async (unit) => {
    const t = target(unit.port, {
      ReadLevels: true,
      CheckMutes: true,
      MonitoredInputs: [1],
      InputLabels: ['', 'Lectern Mic'],
    });
    const frames = [];
    const stop = M.StartLiveLevels(t, (f) => frames.push(f));
    assert.equal(frames[0].State, 'connecting');

    const live = await waitFor(() => frames.find((f) => f.State === 'live'));
    // Inputs only: output levels are off for this check.
    assert.equal(live.Channels.length, 8);
    assert.ok(live.Channels.every((c) => c.Group === 'Inputs' && !c.Tile));
    assert.equal(live.Channels[1].Label, 'Lectern Mic');
    assert.equal(live.Channels[0].Label, 'Channel 1');
    assert.equal(live.Channels[0].Db, 0);
    assert.equal(live.Channels[1].Db, -6);
    assert.equal(live.Channels[2].Db, null);

    // The single-connection unit would turn a second session away; the check
    // rides on the live one instead.
    const r = await M.Run(t);
    assert.equal(r.Login, 'ok', r.DegradedReason);
    assert.equal(r.Model, 'MX-8A');
    assert.equal(unit.stats.connections, 1);

    stop();
    await waitFor(() => unit.stats.open === 0);
    const sets = unit.received.filter((l) => l.startsWith('SET'));
    // Only the inputs this view shows are switched on (input 5 already was),
    // at the monitor view's rate.
    const inputsExcept5 = [1, 2, 3, 4, 6, 7, 8];
    assert.equal(sets[0], `SET ${inputsExcept5.map((n) => `ANLGIN/${n}/METER/PRE:ON`).join(' ')}`);
    assert.equal(sets[1], 'SET METER/TOTAL:30000 METER/INTERVAL:100');
    assert.ok(
      sets.every((l) => !/MIX\/\d\/METER|ANLGOUT\/\d\/METER/.test(l)),
      sets.join('\n')
    );
    // No viewer can move a fader, so none is read.
    assert.ok(
      unit.received.every((l) => !/FADER/.test(l)),
      unit.received.join('\n')
    );
    assert.equal(sets[sets.length - 2], 'SET METER/TOTAL:0');
    // Put back as they were: input 5's switch was already on, so it is left on.
    assert.equal(
      sets[sets.length - 1],
      `SET ${inputsExcept5.map((n) => `ANLGIN/${n}/METER/PRE:OFF`).join(' ')}`
    );
    assert.equal(unit.state['ANLGIN/5/METER/PRE'], 'ON');
    assert.equal(unit.state['ANLGIN/1/METER/PRE'], 'OFF');
    assert.equal(M._internal.LiveSessions.size, 0);
  });
});

test('live levels: two viewers share one connection', async () => {
  const M = load();
  await withUnit({ single: true, levels: { 1: '80000000' } }, async (unit) => {
    const t = target(unit.port, { ReadLevels: true });
    const a = [];
    const b = [];
    const stopA = M.StartLiveLevels(t, (f) => a.push(f));
    const stopB = M.StartLiveLevels(t, (f) => b.push(f));
    await waitFor(() => a.some((f) => f.State === 'live') && b.some((f) => f.State === 'live'));
    assert.equal(unit.stats.connections, 1);
    stopA();
    assert.equal(M._internal.LiveSessions.size, 1);
    stopB();
    await waitFor(() => unit.stats.open === 0);
  });
});

test('live levels: another controller connected is reported, not hidden', async () => {
  const M = load();
  await withUnit({ busy: true }, async (unit) => {
    const frames = [];
    const stop = M.StartLiveLevels(target(unit.port, { ReadLevels: true }), (f) => frames.push(f));
    const problem = await waitFor(() => frames.find((f) => f.State === 'unavailable'));
    assert.match(problem.Message, /only control connection/);
    stop();
  });
  const frames = [];
  M.StartLiveLevels({ Settings: { ReadLevels: true } }, (f) => frames.push(f))();
  assert.deepEqual(frames, [
    { State: 'unavailable', Message: 'No address configured', Channels: [] },
  ]);
});

test('live levels: a dropped connection reads as unavailable until it reconnects', async () => {
  const M = load();
  await withUnit({ levels: { 1: '80000000' } }, async (unit) => {
    const frames = [];
    const stop = M.StartLiveLevels(target(unit.port, { ReadLevels: true }), (f) => frames.push(f));
    await waitFor(() => frames.some((f) => f.State === 'live'));
    unit.dropAll();
    await waitFor(() => frames.some((f) => f.State === 'unavailable'));
    stop();
  });
});

test('output levels: their own toggle, names from the settings, and a tile-only subset', async () => {
  const M = load();
  const levels = {
    'ANLGOUT/1/METER': '80000000',
    'ANLGOUT/2/METER': '4026E73C',
    'MIX/3/METER': '4026E73C',
    3: '80000000',
  };
  const OutputLabels = ['Main L', 'Main R'];
  const MixLabels = ['', '', 'Program'];
  await withUnit({ levels, single: true }, async (unit) => {
    const both = target(unit.port, { ReadLevels: true, ReadOutputLevels: true, OutputLabels });
    const tileOnly = target(unit.port, {
      ShowTileLevels: true,
      // Stored out of order and with an unknown ID: shown in display order.
      TileChannels: ['out:2', 'mix:3', 'out:1', 'out:9', 'in:2'],
      OutputLabels,
      MixLabels,
    });
    const a = [];
    const b = [];
    const stopA = M.StartLiveLevels(both, (f) => a.push(f));
    const stopB = M.StartLiveLevels(tileOnly, (f) => b.push(f));
    const full = await waitFor(() => a.find((f) => f.State === 'live'));
    // Inputs and outputs for the view; mix buses only ever go on a tile.
    assert.equal(full.Channels.length, 16);
    assert.ok(full.Channels.every((c) => c.View && c.Group !== 'Mixes'));
    assert.deepEqual(
      full.Channels.slice(7, 10).map((c) => [c.Group, c.Label]),
      [
        ['Inputs', 'Channel 8'],
        ['Outputs', 'Main L'],
        ['Outputs', 'Main R'],
      ]
    );
    assert.equal(full.Channels[2].Db, 0);
    assert.equal(full.Channels[8].Db, 0);
    assert.equal(full.Channels[9].Db, -6);
    // No tile on this check, so nothing is marked for one.
    assert.ok(full.Channels.every((c) => !c.Tile));

    // The tile-only check sees just its picked channels, in display order,
    // marked for the tile and not for the view.
    const tile = await waitFor(() => b.find((f) => f.State === 'live'));
    assert.deepEqual(
      tile.Channels.map((c) => [c.ID, c.Label, c.Db, c.Tile, c.View]),
      [
        ['in:2', 'Channel 2', null, true, undefined],
        ['mix:3', 'Program', -6, true, undefined],
        ['out:1', 'Main L', 0, true, undefined],
        ['out:2', 'Main R', -6, true, undefined],
      ]
    );
    // Both checks share the one connection the unit allows.
    assert.equal(unit.stats.connections, 1);
    stopA();
    stopB();
    await waitFor(() => unit.stats.open === 0);
  });
});

test('a tile meters only its channels at the tile rate; a view coming and going re-works the set', async () => {
  const M = load();
  const levels = { 'ANLGOUT/1/METER': '80000000', 'ANLGOUT/2/METER': '4026E73C', 1: '80000000' };
  await withUnit({ levels, single: true }, async (unit) => {
    const sets = () => unit.received.filter((l) => l.startsWith('SET'));
    const gets = () => unit.received.filter((l) => l.startsWith('GET'));
    const tile = [];
    const stopTile = M.StartLiveLevels(
      target(unit.port, { ShowTileLevels: true, TileChannels: ['out:1', 'out:2'] }),
      (f) => tile.push(f)
    );
    await waitFor(() => tile.find((f) => f.State === 'live' && f.Channels[0].Db === 0));
    assert.deepEqual(sets(), [
      'SET ANLGOUT/1/METER:ON ANLGOUT/2/METER:ON',
      'SET METER/TOTAL:30000 METER/INTERVAL:250',
    ]);
    // A tile has no faders, so only the meter switches were read.
    assert.equal(gets().length, 1);

    // The monitor view opens with input control: inputs metered at the view's
    // rate, and the inputs' faders and mutes (only) read.
    const view = [];
    const stopView = M.StartLiveLevels(
      target(unit.port, { ReadLevels: true, InputControl: true }),
      (f) => view.push(f)
    );
    await waitFor(() => sets().includes('SET METER/TOTAL:30000 METER/INTERVAL:100'));
    const inputsOn = `SET ${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `ANLGIN/${n}/METER/PRE:ON`).join(' ')}`;
    assert.ok(sets().includes(inputsOn), sets().join('\n'));
    const controls = await waitFor(() => gets().find((l) => /FADER/.test(l)));
    assert.ok(/ANLGIN\/8\/MUTE/.test(controls) && !/ANLGOUT|MIX/.test(controls), controls);
    await waitFor(() => view.find((f) => f.State === 'live' && f.Channels[0].Db === 0));

    // The view closes: its inputs go off again and the rate drops back.
    stopView();
    await waitFor(() => sets()[sets().length - 1] === 'SET METER/TOTAL:30000 METER/INTERVAL:250');
    assert.ok(
      sets().includes(
        `SET ${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `ANLGIN/${n}/METER/PRE:OFF`).join(' ')}`
      ),
      sets().join('\n')
    );
    assert.equal(unit.stats.connections, 1);

    stopTile();
    await waitFor(() => unit.stats.open === 0);
    assert.deepEqual(sets().slice(-2), [
      'SET METER/TOTAL:0',
      'SET ANLGOUT/1/METER:OFF ANLGOUT/2/METER:OFF',
    ]);
    assert.equal(unit.state['ANLGOUT/1/METER'], 'OFF');
    assert.equal(unit.state['ANLGIN/1/METER/PRE'], 'OFF');
  });
});

test('HasLiveLevels and GetTileWidget follow their toggles', () => {
  const M = load();
  assert.equal(M.HasLiveLevels(target(1, { ReadOutputLevels: true })), true);
  assert.equal(
    M.HasLiveLevels(target(1, { ShowTileLevels: true, TileChannels: ['out:1'] })),
    false
  );
  assert.deepEqual(M.GetTileWidget(target(1, { ShowTileLevels: true, TileChannels: ['mix:1'] })), {
    Kind: 'levels',
  });
  assert.equal(M.GetTileWidget(target(1, { ShowTileLevels: true, TileChannels: [] })), null);
  assert.equal(
    M.GetTileWidget(target(1, { ShowTileLevels: true, TileChannels: ['out:9', 'x:1', 1] })),
    null
  );
  assert.equal(M.GetTileWidget(target(1, { TileChannels: ['out:1'] })), null);
  const wanted = M._internal.ParseLevelsWanted(
    target(1, { ShowTileLevels: true, TileChannels: ['out:2', 'out:1', 'out:1'] })
  );
  assert.equal(wanted.Inputs, false);
  assert.equal(wanted.Outputs, false);
  assert.deepEqual(wanted.TileChannels, ['out:1', 'out:2']);
});

// --- Names, silence and live control ---------------------------------------------

test('names come from the settings: defaults for blanks, used by meters and messages', async () => {
  const M = load();
  const state = { 'ANLGIN/3/MUTE': 'ON', 'ANLGIN/3/NAME': '"Name on the unit"' };
  await withUnit({ state, levels: { 1: '80000000' } }, async (unit) => {
    const t = target(unit.port, {
      ReadLevels: true,
      ReadOutputLevels: true,
      CheckMutes: true,
      MonitoredInputs: [3],
      InputLabels: [' Presenter ', '', 'Lectern Mic'],
      OutputLabels: ['', 'Main R'],
    });
    const r = await M.Run(t);
    assert.equal(r.DegradedReason, 'Input 3 (Lectern Mic) is muted');
    const frames = [];
    const stop = M.StartLiveLevels(t, (f) => frames.push(f));
    const live = await waitFor(() => frames.find((f) => f.State === 'live'));
    assert.deepEqual(
      live.Channels.map((c) => c.Label).filter((_, i) => [0, 1, 2, 8, 9].includes(i)),
      ['Presenter', 'Channel 2', 'Lectern Mic', 'Output 1', 'Main R']
    );
    // The unit's own names are never asked for.
    assert.ok(unit.received.every((l) => !/(ANLGIN|ANLGOUT|MIX)\/\d\/NAME/.test(l)));
    stop();
    await waitFor(() => unit.stats.open === 0);
  });
  const { ParseLabelOverrides } = M._internal;
  assert.deepEqual(
    [...ParseLabelOverrides(target(1, { MixLabels: ['Program', '  ', 'x'.repeat(80)] })).mix],
    [
      [1, 'Program'],
      [3, 'x'.repeat(64)],
    ]
  );
});

test('meters below the silence threshold read as no signal', async () => {
  const M = load();
  // 0x0020C49B = -60 dBFS, 0x000014F8 ≈ -100 dBFS.
  const levels = { 1: '0020C49B', 2: '000014F8' };
  await withUnit({ levels }, async (unit) => {
    const frames = [];
    const stop = M.StartLiveLevels(target(unit.port, { ReadLevels: true }), (f) => frames.push(f));
    const live = await waitFor(() => frames.find((f) => f.State === 'live'));
    assert.equal(live.Channels[0].Db, -60);
    assert.equal(live.Channels[1].Db, null);
    stop();
    await waitFor(() => unit.stats.open === 0);
    const frames2 = [];
    const stop2 = M.StartLiveLevels(
      target(unit.port, { ReadLevels: true, SilenceBelowDb: -50 }),
      (f) => frames2.push(f)
    );
    const live2 = await waitFor(() => frames2.find((f) => f.State === 'live'));
    assert.equal(live2.Channels[0].Db, null);
    stop2();
    await waitFor(() => unit.stats.open === 0);
  });
});

test('live control: faders and mutes are read, moved, and refused when off', async () => {
  const M = load();
  const state = { 'ANLGIN/2/FADER': '-6.0', 'ANLGIN/4/MUTE': 'ON', 'ANLGOUT/1/FADER': '-INF' };
  await withUnit({ state, levels: { 1: '80000000' }, single: true }, async (unit) => {
    const t = target(unit.port, {
      ReadLevels: true,
      InputControl: true,
      ReadOutputLevels: true,
      OutputControl: false,
    });
    const frames = [];
    const stop = M.StartLiveLevels(t, (f) => frames.push(f));
    const live = await waitFor(() => frames.find((f) => f.State === 'live'));
    const byId = Object.fromEntries(live.Channels.map((c) => [c.ID, c]));
    assert.equal(byId['in:2'].Control, true);
    assert.equal(byId['in:2'].Fader, -6);
    assert.equal(byId['in:4'].Muted, true);
    assert.equal(byId['in:1'].Fader, 0);
    // Outputs are showing but not controllable.
    assert.equal(byId['out:1'].Control, undefined);
    assert.equal(byId['out:1'].Fader, undefined);

    assert.deepEqual(await M.SetLiveLevel(t, 'in:2', { Fader: 3.25 }), {
      Success: true,
      Detail: 'Input 2 fader set to +3.3 dB',
    });
    assert.equal(unit.state['ANLGIN/2/FADER'], '+3.3');
    assert.deepEqual(await M.SetLiveLevel(t, 'in:2', { Fader: null }), {
      Success: true,
      Detail: 'Input 2 fader set to −∞',
    });
    assert.equal(unit.state['ANLGIN/2/FADER'], '-INF');
    assert.deepEqual(await M.SetLiveLevel(t, 'in:4', { Muted: false }), {
      Success: true,
      Detail: 'Input 4 unmuted',
    });
    assert.equal(unit.state['ANLGIN/4/MUTE'], 'OFF');

    const shown = await waitFor(() =>
      frames.find((f) => f.Channels.some((c) => c.ID === 'in:2' && c.Fader === null))
    );
    assert.ok(shown.Channels.find((c) => c.ID === 'in:4').Muted === false);

    // Refusals: control off for outputs, out-of-range, unknown, both at once.
    assert.match(
      (await M.SetLiveLevel(t, 'out:1', { Muted: true })).Error,
      /output control is turned off/
    );
    assert.match((await M.SetLiveLevel(t, 'in:1', { Fader: 11 })).Error, /from -127 to \+10 dB/);
    assert.match((await M.SetLiveLevel(t, 'in:1', { Fader: NaN })).Error, /from -127/);
    assert.match((await M.SetLiveLevel(t, 'in:9', { Muted: true })).Error, /Unknown channel/);
    assert.match((await M.SetLiveLevel(t, 'mix:1', { Muted: true })).Error, /no live control/);
    assert.match(
      (await M.SetLiveLevel(t, 'in:1', { Fader: 0, Muted: true })).Error,
      /either a fader level or a mute/
    );
    // Still a single connection for all of it.
    assert.equal(unit.stats.connections, 1);
    stop();
    await waitFor(() => unit.stats.open === 0);
    assert.match((await M.SetLiveLevel(t, 'in:1', { Muted: true })).Error, /not connected/);
  });
});

test('live control needs its levels showing; changes made elsewhere come through', async () => {
  const M = load();
  const { ParseLevelsWanted } = M._internal;
  const w = ParseLevelsWanted(target(1, { InputControl: true, OutputControl: true }));
  assert.equal(w.InputControl, false);
  assert.equal(w.OutputControl, false);
  assert.equal(ParseLevelsWanted(target(1, {})).SilenceBelowDb, -90);
  assert.equal(ParseLevelsWanted(target(1, { SilenceBelowDb: -300 })).SilenceBelowDb, -127);

  // A fader moved by a second client (here: a raw session) reaches the frames
  // through the unit's NOTIFY.
  await withUnit({ levels: { 1: '80000000' } }, async (unit) => {
    const t = target(unit.port, { ReadLevels: true, InputControl: true });
    const frames = [];
    const stop = M.StartLiveLevels(t, (f) => frames.push(f));
    await waitFor(() => frames.find((f) => f.State === 'live'));
    const other = M.StartLiveLevels(
      target(unit.port, { ReadLevels: true, InputControl: true }),
      () => undefined
    );
    await M.SetLiveLevel(t, 'in:5', { Fader: -12 });
    await waitFor(() =>
      frames.find((f) => f.Channels.some((c) => c.ID === 'in:5' && c.Fader === -12))
    );
    other();
    stop();
    await waitFor(() => unit.stats.open === 0);
  });
});

// --- One unit, one connection ---------------------------------------------------

const BUSY = /only control connection/;

test('a settings save hands the live connection over instead of opening a second', async () => {
  const M = load();
  await withUnit({ single: true, levels: { 1: '80000000' } }, async (unit) => {
    const frames = [];
    const stopOld = M.StartLiveLevels(target(unit.port, { ReadLevels: true }), (f) =>
      frames.push(f)
    );
    await waitFor(() => frames.some((f) => f.State === 'live'));
    // What the hub does on a save: the successor starts, then the old one stops.
    const next = [];
    const stopNew = M.StartLiveLevels(
      target(unit.port, { ReadLevels: true, ReadOutputLevels: true, InputLabels: ['Lectern'] }),
      (f) => next.push(f)
    );
    stopOld();
    const live = await waitFor(() =>
      next.find((f) => f.State === 'live' && f.Channels.length === 16)
    );
    assert.equal(live.Channels[0].Label, 'Lectern');
    // Even the other order (stop, then start) rejoins within the linger.
    stopNew();
    const again = [];
    const stopAgain = M.StartLiveLevels(target(unit.port, { ReadLevels: true }), (f) =>
      again.push(f)
    );
    await waitFor(() => again.some((f) => f.State === 'live'));
    assert.equal(unit.stats.connections, 1);
    assert.ok([...frames, ...next, ...again].every((f) => !BUSY.test(f.Message || '')));
    stopAgain();
    await waitFor(() => unit.stats.open === 0);
  });
});

test('a check or action while live is connecting waits for it and rides on it', async () => {
  const M = load();
  await withUnit({ single: true, levels: { 1: '80000000' } }, async (unit) => {
    const t = target(unit.port, { ReadLevels: true });
    const stop = M.StartLiveLevels(t, () => undefined);
    // Straight away, before the live session has logged in.
    const [r, a] = await Promise.all([M.Run(t), M.RunAction(t, 'identify', {})]);
    assert.equal(r.Login, 'ok', r.DegradedReason);
    assert.deepEqual(a, { Success: true, Detail: 'Identifying' });
    assert.equal(unit.stats.connections, 1);
    stop();
    await waitFor(() => unit.stats.open === 0);
  });
});

test('after the last viewer, a new connection waits for the old one to close', async () => {
  const M = load();
  await withUnit({ single: true, levels: { 1: '80000000' } }, async (unit) => {
    const t = target(unit.port, { ReadLevels: true });
    const first = [];
    const stop = M.StartLiveLevels(t, (f) => first.push(f));
    await waitFor(() => first.some((f) => f.State === 'live'));
    stop();
    // Past the linger: the old session is closing (putting the meters back).
    await waitFor(() => M._internal.LiveSessions.size === 0, 4000);
    const second = [];
    const stop2 = M.StartLiveLevels(t, (f) => second.push(f));
    // A check in the gap takes its turn rather than colliding either.
    const r = await M.Run(t);
    assert.notEqual(r.Login, 'busy');
    await waitFor(() => second.some((f) => f.State === 'live'), 4000);
    assert.ok(second.every((f) => !BUSY.test(f.Message || '')));
    stop2();
    await waitFor(() => unit.stats.open === 0, 4000);
  });
});

test('a corrected password replaces a refused one without waiting for the retry', async () => {
  const M = load();
  await withUnit({ single: true, password: 'right', levels: { 1: '80000000' } }, async (unit) => {
    const wrong = [];
    const stopWrong = M.StartLiveLevels(
      target(unit.port, { ReadLevels: true, Password: 'nope' }),
      (f) => wrong.push(f)
    );
    await waitFor(() => wrong.some((f) => /refused the password/.test(f.Message || '')));
    const right = [];
    const started = Date.now();
    const stopRight = M.StartLiveLevels(
      target(unit.port, { ReadLevels: true, Password: 'right' }),
      (f) => right.push(f)
    );
    stopWrong();
    await waitFor(() => right.some((f) => f.State === 'live'), 4500);
    // Well inside the 5 s retry a failed connection otherwise waits (the unit
    // still gets its second to let the refused connection go).
    assert.ok(Date.now() - started < 4000);
    stopRight();
    await waitFor(() => unit.stats.open === 0);
  });
});
