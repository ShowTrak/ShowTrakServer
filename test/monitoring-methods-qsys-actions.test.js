// qsys-core's actions (Load Snapshot, Set Named Control): what goes on the
// wire, parameter checks, the Active-only and logon rules, failures and
// favourite labels, and that the check itself never sends a command.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  load,
  STATUS_OK,
  startRaw,
  withCore,
  run,
  DESIGN,
} = require('../test-support/qsys-core-harness');

function act(qsys, core, actionID, params, settings = {}) {
  return qsys.RunAction(
    { Address: '127.0.0.1', Settings: { Port: core.port, Timeout: 1500, ...settings } },
    actionID,
    params
  );
}

test('qsys-core declares Load Snapshot and Set Named Control, both confirmed first', () => {
  const qsys = load();
  const byId = Object.fromEntries(qsys.Actions.map((a) => [a.ID, a]));
  assert.deepEqual(Object.keys(byId), ['snapshot.load', 'control.set']);
  for (const action of qsys.Actions) {
    assert.equal(action.Destructive, true, action.ID);
    assert.ok(!action.AllowedWhileOffline, action.ID);
    assert.match(action.ID, /^[a-z]+(\.[a-z]+)+$/);
    assert.ok(action.Icon && !action.Icon.startsWith('bi-'));
  }
  // The trailing OSC value fills the first param.
  assert.deepEqual(
    byId['snapshot.load'].Params.map((p) => p.Key),
    ['Bank', 'Snapshot', 'Ramp']
  );
  assert.deepEqual(
    byId['control.set'].Params.map((p) => p.Key),
    ['Name', 'Value']
  );
  assert.equal(typeof qsys.RunAction, 'function');
});

test('qsys-core snapshot.load sends the documented Snapshot.Load after confirming Active', async () => {
  const qsys = load();
  await withCore({ banks: { Scenes: 8 } }, async (core) => {
    const result = await act(qsys, core, 'snapshot.load', {
      Bank: ' Scenes ',
      Snapshot: 3,
      Ramp: 2.5,
    });
    assert.deepEqual(result, {
      Success: true,
      Detail: 'Snapshot 3 loaded from "Scenes" over 2.5 s',
    });
    assert.deepEqual(
      core.received.map((m) => m.method),
      ['StatusGet', 'Snapshot.Load']
    );
    const sent = core.received[1];
    assert.equal(sent.jsonrpc, '2.0');
    assert.equal(typeof sent.id, 'number');
    // QRC: Name is the bank, Bank the snapshot number, Ramp optional seconds.
    assert.deepEqual(sent.params, { Name: 'Scenes', Bank: 3, Ramp: 2.5 });

    const instant = await act(qsys, core, 'snapshot.load', { Bank: 'Scenes', Snapshot: '8' });
    assert.equal(instant.Detail, 'Snapshot 8 loaded from "Scenes"');
    assert.deepEqual(core.received.at(-1).params, { Name: 'Scenes', Bank: 8 });

    const refused = await act(qsys, core, 'snapshot.load', { Bank: 'Scenes', Snapshot: 9 });
    assert.equal(refused.Success, false);
    assert.equal(
      refused.Error,
      'The Core did not load snapshot 9 from "Scenes": Invalid params (-32602)'
    );
  });
});

test('qsys-core snapshot.load validates its parameters before connecting', async () => {
  const qsys = load();
  await withCore({ banks: { Scenes: 8 } }, async (core) => {
    const cases = [
      [{ Bank: '', Snapshot: 1 }, 'Enter the snapshot bank name'],
      [{ Bank: 'Scenes', Snapshot: 0 }, 'The snapshot number must be a whole number from 1 up'],
      [{ Bank: 'Scenes', Snapshot: 1.5 }, 'The snapshot number must be a whole number from 1 up'],
      [{ Bank: 'Scenes', Snapshot: 'x' }, 'The snapshot number must be a whole number from 1 up'],
      [{ Bank: 'Scenes', Snapshot: 1, Ramp: -1 }, 'The ramp must be between 0 and 600 seconds'],
      [{ Bank: { evil: 1 }, Snapshot: 1 }, 'Enter the snapshot bank name'],
    ];
    for (const [params, error] of cases) {
      assert.deepEqual(await act(qsys, core, 'snapshot.load', params), {
        Success: false,
        Error: error,
      });
    }
    assert.equal(core.received.length, 0);
  });
});

test('qsys-core control.set sends Control.Set with a typed value', async () => {
  const qsys = load();
  const controls = { MainMute: { Value: 0 }, MainGain: { Value: 0 }, Source: { Value: 'A' } };
  await withCore({ controls }, async (core) => {
    assert.deepEqual(await act(qsys, core, 'control.set', { Name: 'MainMute', Value: 'TRUE' }), {
      Success: true,
      Detail: 'MainMute set to true',
    });
    assert.deepEqual(core.received.at(-1).params, { Name: 'MainMute', Value: true });
    await act(qsys, core, 'control.set', { Name: 'MainGain', Value: '-6.5' });
    assert.deepEqual(core.received.at(-1).params, { Name: 'MainGain', Value: -6.5 });
    await act(qsys, core, 'control.set', { Name: 'Source', Value: 'Lectern' });
    assert.deepEqual(core.received.at(-1).params, { Name: 'Source', Value: 'Lectern' });
    assert.equal(core.received.at(-1).method, 'Control.Set');

    const unknown = await act(qsys, core, 'control.set', { Name: 'Nope', Value: '1' });
    assert.deepEqual(unknown, {
      Success: false,
      Error: 'The Core has no Named Control called "Nope"',
    });
    const before = core.received.length;
    assert.deepEqual(await act(qsys, core, 'control.set', { Name: 'MainGain', Value: ' ' }), {
      Success: false,
      Error: 'Enter a value for "MainGain"',
    });
    assert.deepEqual(await act(qsys, core, 'control.set', { Value: '1' }), {
      Success: false,
      Error: 'Enter the Named Control to set',
    });
    assert.equal(core.received.length, before);
  });
});

test('qsys-core actions are only sent to an Active Core', async () => {
  const qsys = load();
  const status = { ...STATUS_OK, State: 'Standby', IsRedundant: true };
  await withCore({ status, banks: { Scenes: 8 } }, async (core) => {
    const result = await act(qsys, core, 'snapshot.load', { Bank: 'Scenes', Snapshot: 1 });
    assert.deepEqual(result, {
      Success: false,
      Error: 'The Core is Standby, not Active. Commands are only sent to the Active Core.',
    });
    assert.ok(!core.received.some((m) => m.method === 'Snapshot.Load'));
  });
  await withCore({ statusError: { code: -32604, message: 'Core is on Standby' } }, async (core) => {
    const result = await act(qsys, core, 'control.set', { Name: 'MainMute', Value: 'true' });
    assert.equal(
      result.Error,
      'The Core is on Standby. Commands are only sent to the Active Core.'
    );
    assert.ok(!core.received.some((m) => m.method === 'Control.Set'));
  });
  await withCore(
    { controls: { MainMute: { Value: 0 } }, commandError: { code: -32604 } },
    async (core) => {
      const result = await act(qsys, core, 'control.set', { Name: 'MainMute', Value: 'true' });
      assert.equal(
        result.Error,
        'The Core is on Standby. Commands are only sent to the Active Core.'
      );
    }
  );
});

test('qsys-core actions log on with the check credentials', async () => {
  const qsys = load();
  const creds = { User: 'showtrak', Password: '1234' };
  await withCore({ creds, banks: { Scenes: 2 } }, async (core) => {
    const ok = await act(qsys, core, 'snapshot.load', { Bank: 'Scenes', Snapshot: 2 }, creds);
    assert.equal(ok.Success, true);
    assert.deepEqual(
      core.received.map((m) => m.method),
      ['Logon', 'StatusGet', 'Snapshot.Load']
    );
    assert.deepEqual(core.received[0].params, creds);

    const bad = await act(
      qsys,
      core,
      'snapshot.load',
      { Bank: 'Scenes', Snapshot: 2 },
      { User: 'showtrak', Password: '9' }
    );
    assert.deepEqual(bad, {
      Success: false,
      Error: 'The Core refused the logon. Check the user and PIN on this check.',
    });
    const none = await act(qsys, core, 'snapshot.load', { Bank: 'Scenes', Snapshot: 2 });
    assert.equal(none.Error, 'The Core needs a logon. Set the user and PIN on this check.');
  });
});

test('qsys-core actions report offline, silent, non-Core and unknown actions', async () => {
  const qsys = load();
  assert.deepEqual(await qsys.RunAction({ Settings: {} }, 'snapshot.load', {}), {
    Success: false,
    Error: 'No address configured',
  });
  await withCore({}, async (core) => {
    assert.deepEqual(await act(qsys, core, 'power.off', {}), {
      Success: false,
      Error: 'Unknown Q-SYS action "power.off"',
    });
  });
  // Accepts the connection, never answers.
  const silent = await startRaw(() => {});
  try {
    const started = Date.now();
    const result = await qsys.RunAction(
      { Address: '127.0.0.1', Settings: { Port: silent.port, Timeout: 600 } },
      'control.set',
      { Name: 'MainMute', Value: 'true' }
    );
    assert.ok(Date.now() - started < 1500);
    assert.deepEqual(result, {
      Success: false,
      Error: 'No reply from the Q-SYS Core after 600ms',
    });
  } finally {
    await silent.close();
  }
  // Answers StatusGet, then never confirms the command.
  const stalls = await startRaw((socket) => {
    socket.on('data', (chunk) => {
      const msg = JSON.parse(chunk.toString('utf8').split('\0')[0]);
      if (msg.method === 'StatusGet') {
        socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: STATUS_OK }) + '\0');
      }
    });
  });
  try {
    const result = await qsys.RunAction(
      { Address: '127.0.0.1', Settings: { Port: stalls.port, Timeout: 600 } },
      'control.set',
      { Name: 'MainMute', Value: 'true' }
    );
    assert.equal(result.Error, 'The Core did not confirm the command within 600ms');
  } finally {
    await stalls.close();
  }
  const notCore = await startRaw((socket) => socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'));
  try {
    const result = await qsys.RunAction(
      { Address: '127.0.0.1', Settings: { Port: notCore.port, Timeout: 600 } },
      'control.set',
      { Name: 'MainMute', Value: 'true' }
    );
    assert.equal(result.Error, 'The device did not answer as a Q-SYS Core');
  } finally {
    await notCore.close();
  }
});

test('qsys-core offers the Named Controls it reads and labels favourites', () => {
  const qsys = load();
  assert.deepEqual(qsys.GetActionOptions({ Success: true }), {});
  assert.deepEqual(qsys.GetActionOptions({ Success: true, Controls: 'junk' }), {});
  assert.deepEqual(
    qsys.GetActionOptions({
      Success: true,
      Controls: [
        { Name: 'MainMute', Found: true },
        { Name: 'MainGain', Found: false },
        { Name: 'MainMute', Found: true },
        null,
        { Name: { evil: 1 } },
      ],
    }),
    {
      Name: [
        { value: 'MainMute', label: 'MainMute' },
        { value: 'MainGain', label: 'MainGain' },
      ],
    }
  );
  assert.equal(
    qsys.DescribeAction('snapshot.load', { Bank: 'Scenes', Snapshot: 3, Ramp: 0 }),
    'Load Snapshot - Scenes 3'
  );
  assert.equal(
    qsys.DescribeAction('snapshot.load', { Bank: 'Scenes', Snapshot: 3, Ramp: 5 }),
    'Load Snapshot - Scenes 3 over 5 s'
  );
  assert.equal(
    qsys.DescribeAction('control.set', { Name: 'MainMute', Value: 'false' }),
    'Set MainMute - false'
  );
  assert.equal(qsys.DescribeAction('control.set', { Name: 'MainMute' }), null);
  assert.equal(qsys.DescribeAction('snapshot.load', {}), null);
  assert.equal(qsys.DescribeAction('nope', {}), null);
});

test('qsys-core the check itself never sends a command', async () => {
  const qsys = load();
  await withCore({ components: DESIGN, controls: { MainMute: { Value: 0 } } }, async (core) => {
    await run(qsys, core, {
      CheckDevices: true,
      CheckControls: true,
      ControlAssertions: ['MainMute=false'],
    });
    const reads = new Set([
      'StatusGet',
      'Control.Get',
      'Component.GetComponents',
      'Component.Get',
      'Component.GetControls',
    ]);
    assert.ok(core.received.every((m) => reads.has(m.method)));
  });
});
