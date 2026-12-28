const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// A QLab 5 check whose workspace is not open when ShowTrak connects: opened
// later, closed and opened again, with and without a passcode. The fake QLab
// follows the QLab 5 OSC dictionary: /workspaces is always answered, a passcode
// only reaches the workspaces open at that moment, a workspace with a passcode
// denies everything until it got the right one, application messages are denied
// while every open workspace needs a passcode this client has not given, and
// commands are only acknowledged after /alwaysReply 1.

const realSetTimeout = setTimeout;
const HEARTBEAT_MS = 10000;
const RECONNECT_MS = 2000;
const RECHECK_MS = 1000;

function methodPath(name) {
  return path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', name);
}

function loggerStub() {
  const noop = () => {};
  const logger = { log: noop, info: noop, warn: noop, error: noop, debug: noop };
  return { CreateLogger: () => ({ ...logger, child: () => logger }) };
}

const osc = require(methodPath('_osc-shared.js'));

function hamlet(passcode) {
  return { uniqueID: 'WS', displayName: 'Hamlet.qlab5', passcode };
}

function startQLab(open = []) {
  const state = { open, silent: false };
  const received = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    const joined = new Set();
    let alwaysReply = false;
    let buf = Buffer.alloc(0);
    const reply = (address, status, data) =>
      socket.write(
        osc.EncodeOscTcp('/reply' + address, [JSON.stringify({ address, status, data })], 'slip')
      );
    const mayUse = (ws) => !ws.passcode || joined.has(ws);
    const join = (ws, passcode) => {
      if (ws.passcode && ws.passcode !== passcode) return 'badpass';
      joined.add(ws);
      return 'ok:view|edit|control';
    };
    const handle = (address, args) => {
      if (address === '/workspaces') {
        if (state.noList) return reply(address, state.noList.status, state.noList.data);
        const hidden = state.hide && state.hide.times-- > 0 ? state.hide.uniqueID : null;
        const list = state.open
          .filter((ws) => ws.uniqueID !== hidden)
          .map(({ uniqueID, displayName }) => ({ uniqueID, displayName }));
        return reply(address, 'ok', list);
      }
      if (address === '/connect') {
        const results = state.open.map((ws) => join(ws, args[0]));
        return reply(address, 'ok', results[0]);
      }
      const scoped = /^\/workspace\/([^/]+)(\/.+)$/.exec(address);
      if (!scoped) {
        if (state.open.length && !state.open.some(mayUse)) return reply(address, 'denied');
        if (address === '/alwaysReply') alwaysReply = true;
        return reply(address, 'ok', true);
      }
      const ws = state.open.find((w) => w.uniqueID === scoped[1]);
      if (!ws) return reply(address, 'error');
      if (scoped[2] === '/connect') return reply(address, 'ok', join(ws, args[0]));
      if (!mayUse(ws)) return reply(address, 'denied');
      if (scoped[2] === '/showMode') return reply(address, 'ok', ws.mode !== 'edit');
      if (scoped[2] === '/runningOrPausedCues') return reply(address, 'ok', ws.cues || []);
      if (alwaysReply) reply(address, 'ok');
    };
    socket.on('data', (chunk) => {
      const { Messages, Rest } = osc.DecodeOscStream(Buffer.concat([buf, chunk]), 'slip');
      buf = Rest;
      for (const { Address, Args = [] } of Messages) {
        received.push({ Address, Args });
        if (!state.silent) handle(Address, Args);
      }
    });
  });
  const count = (address) => received.filter((m) => m.Address === address).length;
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        state,
        received,
        count,
        port: server.address().port,
        passcodes: () =>
          received.filter((m) => m.Address.endsWith('/connect')).map((m) => [m.Address, m.Args[0]]),
        closeWorkspace: () => {
          const [closed] = state.open.splice(0, 1);
          const address = `/update/workspace/${closed.uniqueID}/disconnect`;
          for (const socket of sockets) socket.write(osc.EncodeOscTcp(address, [], 'slip'));
        },
        // The notice alone: the workspace is still in the list, as while it asks whether
        // to save.
        announceClose: (uniqueID) => {
          const address = `/update/workspace/${uniqueID}/disconnect`;
          for (const socket of sockets) socket.write(osc.EncodeOscTcp(address, [], 'slip'));
        },
        // Closed, and QLab says nothing about it to this client.
        closeQuietly: (uniqueID) => {
          state.open.splice(
            state.open.findIndex((ws) => ws.uniqueID === uniqueID),
            1
          );
        },
        close: () =>
          new Promise((r) => {
            for (const socket of sockets) socket.destroy();
            server.close(r);
          }),
      })
    );
  });
}

async function waitFor(fn, what) {
  for (let i = 0; i < 120; i++) {
    const value = fn();
    if (value) return value;
    await new Promise((r) => realSetTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// A moment of real time for messages over loopback to arrive.
const settle = () => new Promise((r) => realSetTimeout(r, 100));

// Run `body` with a check on a fake QLab. The check's own timers stand still
// until the test moves them, so what is sent per heartbeat can be counted.
async function withCheck(t, { open, settings = {} }, body) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const method = loadWithMocks(methodPath('qlab5.js'), { '../Logger': loggerStub() });
  const shared = require(methodPath('_qlab-shared.js'));
  const qlab = await startQLab(open);
  const target = {
    Address: '127.0.0.1',
    Settings: { Port: qlab.port, Workspace: 'Hamlet', ...settings },
  };
  const check = {
    run: () => method.Run(target),
    act: (id) => method.RunAction(target, id, {}),
    waitForError: (pattern) => waitFor(() => pattern.test(method.Run(target).Error || ''), pattern),
    waitForGreen: () =>
      waitFor(() => {
        const r = method.Run(target);
        return r.Success && r.ShowMode === true;
      }, 'the check to turn green'),
    heartbeat: async () => {
      t.mock.timers.tick(HEARTBEAT_MS);
      await settle();
    },
    // The second look at QLab's list, after one that did not have the workspace.
    recheck: async () => {
      t.mock.timers.tick(RECHECK_MS);
      await settle();
    },
    // A heartbeat that finds the workspace gone, and the second look that agrees.
    heartbeatAndRecheck: async () => {
      await check.heartbeat();
      await check.recheck();
    },
  };
  try {
    check.run();
    await body({ qlab, check });
  } finally {
    shared.QLabConnectionManager.Stop();
    await qlab.close();
  }
}

test('qlab5 finds a workspace that is opened after the connection', async (t) => {
  await withCheck(t, { open: [] }, async ({ qlab, check }) => {
    await check.waitForError(/^Workspace not open in QLab$/);
    await check.heartbeat();
    assert.equal(check.run().Success, false);
    assert.equal(qlab.count('/workspaces'), 2, 'one question per heartbeat');

    qlab.state.open.push(hamlet());
    await check.heartbeat();
    await check.waitForGreen();
    assert.equal(qlab.count('/workspace/WS/updates'), 1);
    for (const id of ['go', 'stop', 'panic']) {
      assert.equal((await check.act(id)).Success, true, id);
      assert.equal(qlab.count(`/workspace/WS/${id}`), 1, id);
    }
    assert.deepEqual(qlab.passcodes(), [], 'no passcode set, none sent');
  });
});

test('qlab5 finds a workspace that was closed and opened again', async (t) => {
  await withCheck(t, { open: [hamlet()] }, async ({ qlab, check }) => {
    await check.waitForGreen();
    qlab.closeWorkspace();
    await settle();
    t.mock.timers.tick(RECONNECT_MS);
    await check.waitForError(/^Workspace not open in QLab$/);

    qlab.state.open.push(hamlet());
    await check.heartbeat();
    await check.waitForGreen();
    assert.equal(qlab.count('/workspace/WS/updates'), 2, 'subscribed again');
    assert.equal((await check.act('panic')).Success, true);
  });
});

test('qlab5 with a blank workspace field finds the first workspace opened', async (t) => {
  await withCheck(t, { open: [], settings: { Workspace: '' } }, async ({ qlab, check }) => {
    await check.waitForError(/^No workspaces open in QLab$/);
    qlab.state.open.push(hamlet());
    await check.heartbeat();
    await check.waitForGreen();
    assert.equal(check.run().WorkspaceName, 'Hamlet.qlab5');
    assert.equal((await check.act('go')).Success, true);
  });
});

test('qlab5 gives the passcode to a workspace that is opened later', async (t) => {
  const settings = { Passcode: '1111' };
  await withCheck(t, { open: [], settings }, async ({ qlab, check }) => {
    await check.waitForError(/not open/);
    qlab.state.open.push(hamlet('1111'));
    await check.heartbeat();
    await check.waitForGreen();
    assert.deepEqual(qlab.passcodes(), [
      ['/connect', '1111'],
      ['/workspace/WS/connect', '1111'],
    ]);
    assert.equal((await check.act('go')).Success, true);
  });
});

// QLab denies /alwaysReply while the only open workspace is one this client has
// no passcode for. Unless it is asked for again, GO runs and is reported as failed.
test('qlab5 hears back from a workspace opened beside a protected one', async (t) => {
  const other = { uniqueID: 'OTHER', displayName: 'Macbeth.qlab5', passcode: '2222' };
  const settings = { Passcode: '1111' };
  await withCheck(t, { open: [other], settings }, async ({ qlab, check }) => {
    await check.waitForError(/not open/);
    qlab.state.open.push(hamlet('1111'));
    await check.heartbeat();
    await check.waitForGreen();
    const go = check.act('go');
    await settle();
    t.mock.timers.tick(3000);
    assert.equal((await go).Success, true);
    assert.equal(qlab.count('/workspace/OTHER/connect'), 0);
  });
});

test('qlab5 sends a wrong passcode once to a workspace that is opened later', async (t) => {
  const settings = { Passcode: '9999' };
  await withCheck(t, { open: [], settings }, async ({ qlab, check }) => {
    await check.waitForError(/not open/);
    qlab.state.open.push(hamlet('1111'));
    for (let i = 0; i < 6; i++) await check.heartbeat();
    assert.deepEqual(qlab.passcodes(), [
      ['/connect', '9999'],
      ['/workspace/WS/connect', '9999'],
    ]);
    const go = await check.act('go');
    assert.equal(go.Success, false);
    assert.match(go.Error, /denied.*passcode/);
  });
});

test('qlab5 asks QLab again when its first question was not answered', async (t) => {
  await withCheck(t, { open: [hamlet()] }, async ({ qlab, check }) => {
    qlab.state.silent = true;
    await waitFor(() => qlab.count('/workspaces') === 1, 'the first question');
    qlab.state.silent = false;
    await check.heartbeat();
    await check.waitForGreen();
  });
});

test('qlab5 joins a workspace once when several late answers name it', async (t) => {
  const settings = { Passcode: '1111' };
  await withCheck(t, { open: [], settings }, async ({ qlab, check }) => {
    await check.waitForError(/not open/);
    qlab.state.open.push(hamlet('1111'));
    // Three heartbeats pass before QLab gets to answer the first.
    t.mock.timers.tick(HEARTBEAT_MS);
    t.mock.timers.tick(HEARTBEAT_MS);
    t.mock.timers.tick(HEARTBEAT_MS);
    await settle();
    assert.equal(qlab.count('/workspaces'), 4);
    assert.equal(qlab.count('/workspace/WS/connect'), 1);
    assert.equal(qlab.count('/workspace/WS/updates'), 1);
  });
});

test('qlab5 sends nothing extra once the workspace is found', async (t) => {
  const settings = { Passcode: '1111' };
  await withCheck(t, { open: [hamlet('1111')], settings }, async ({ qlab, check }) => {
    await check.waitForGreen();
    await settle();
    // Mode, running cues and the 13 overrides: the same question every time.
    const opening = qlab.received.map((m) => m.Address);
    assert.deepEqual(opening.slice(0, 4), [
      '/connect',
      '/alwaysReply',
      '/workspaces',
      '/workspace/WS/updates',
    ]);
    const core = opening.slice(4);
    assert.equal(core.length, 15);
    // Per heartbeat: whether the workspace is still open, then the same questions.
    for (let i = 0; i < 3; i++) {
      qlab.received.length = 0;
      await check.heartbeat();
      assert.deepEqual(
        qlab.received.map((m) => m.Address),
        ['/workspaces', ...core]
      );
    }
  });
});

// QLab only tells a client that a workspace closed if the client asked for updates in
// the way that version of QLab knows. Without the notice the list of workspaces is all
// there is to go by.
test('qlab5 finds a workspace that was closed and opened again though QLab said nothing', async (t) => {
  const settings = { Passcode: '1111' };
  await withCheck(t, { open: [hamlet('1111')], settings }, async ({ qlab, check }) => {
    await check.waitForGreen();
    qlab.closeQuietly('WS');
    await check.heartbeatAndRecheck();
    await check.waitForError(/^Workspace not open in QLab$/);
    await check.heartbeat();
    assert.equal(check.run().Success, false);

    // Open again: a workspace that has not had the passcode from this connection.
    qlab.state.open.push(hamlet('1111'));
    await check.heartbeat();
    await check.waitForGreen();
    assert.deepEqual(qlab.passcodes(), [
      ['/connect', '1111'],
      ['/workspace/WS/connect', '1111'],
    ]);
    assert.equal(qlab.count('/workspace/WS/updates'), 2, 'subscribed again');
    for (const id of ['go', 'panic']) assert.equal((await check.act(id)).Success, true, id);
  });
});

test('qlab5 notices that a workspace is gone which was still listed when its close was announced', async (t) => {
  const settings = { Passcode: '1111' };
  await withCheck(t, { open: [hamlet('1111')], settings }, async ({ qlab, check }) => {
    await check.waitForGreen();
    // The notice comes while the workspace is still in the list: the new connection
    // finds it there and joins it.
    qlab.announceClose('WS');
    await settle();
    t.mock.timers.tick(RECONNECT_MS);
    await settle();
    await check.waitForGreen();
    qlab.closeQuietly('WS');
    await check.heartbeatAndRecheck();
    await check.waitForError(/^Workspace not open in QLab$/);

    qlab.state.open.push(hamlet('1111'));
    await check.heartbeat();
    await check.waitForGreen();
    assert.equal((await check.act('go')).Success, true);
  });
});

test('qlab5 with a blank workspace field moves to the workspace that is open now', async (t) => {
  const settings = { Workspace: '', Passcode: '1111' };
  await withCheck(t, { open: [hamlet('1111')], settings }, async ({ qlab, check }) => {
    await check.waitForGreen();
    assert.equal(check.run().WorkspaceName, 'Hamlet.qlab5');
    qlab.closeQuietly('WS');
    qlab.state.open.push({ uniqueID: 'NEXT', displayName: 'Macbeth.qlab5', passcode: '1111' });
    await check.heartbeatAndRecheck();
    await waitFor(() => check.run().WorkspaceName === 'Macbeth.qlab5', 'the other workspace');
    await check.waitForGreen();
    assert.equal(qlab.count('/workspace/NEXT/connect'), 1);
    assert.equal((await check.act('go')).Success, true);
    assert.equal(qlab.count('/workspace/NEXT/go'), 1);
  });
});

test('qlab5 stays with its workspace when another one is closed or opened', async (t) => {
  const other = { uniqueID: 'OTHER', displayName: 'Macbeth.qlab5' };
  const settings = { Passcode: '1111' };
  await withCheck(t, { open: [hamlet('1111'), other], settings }, async ({ qlab, check }) => {
    await check.waitForGreen();
    qlab.closeQuietly('OTHER');
    await check.heartbeat();
    qlab.state.open.unshift({ uniqueID: 'THIRD', displayName: 'Lear.qlab5' });
    await check.heartbeat();
    await check.heartbeat();
    assert.equal(check.run().Success, true);
    assert.equal(check.run().WorkspaceName, 'Hamlet.qlab5');
    assert.deepEqual(qlab.passcodes(), [['/connect', '1111']], 'the passcode went out once');
    assert.equal(qlab.count('/workspace/WS/updates'), 1);
  });
});

test('qlab5 does not leave its workspace over an answer that is no list', async (t) => {
  await withCheck(t, { open: [hamlet()] }, async ({ qlab, check }) => {
    await check.waitForGreen();
    const answers = [
      { status: 'error' },
      { status: 'denied' },
      { status: 'ok' },
      { status: 'ok', data: null },
      { status: 'ok', data: {} },
      { status: 'ok', data: 'Hamlet.qlab5' },
      { status: 'ok', data: 7 },
    ];
    for (const answer of answers) {
      qlab.state.noList = answer;
      await check.heartbeatAndRecheck();
      await check.heartbeatAndRecheck();
      assert.equal(check.run().Success, true, JSON.stringify(answer));
    }
    qlab.state.noList = null;
    await check.heartbeat();
    assert.equal(check.run().Success, true);
    assert.equal(qlab.count('/workspace/WS/updates'), 1, 'never joined a second time');
  });
});

// QLab is not known to leave an open workspace out of its list. If it ever does,
// for one answer, the check must not act on it.
test('qlab5 does not take one list without its workspace at its word', async (t) => {
  const settings = { Passcode: '1111' };
  await withCheck(t, { open: [hamlet('1111')], settings }, async ({ qlab, check }) => {
    await check.waitForGreen();
    const asked = qlab.count('/workspaces');
    qlab.state.hide = { uniqueID: 'WS', times: 1 };
    await check.heartbeat();
    // Not believed yet, and GO still goes to it.
    assert.equal(check.run().Success, true);
    assert.equal((await check.act('go')).Success, true);
    await check.recheck();
    assert.equal(qlab.count('/workspaces'), asked + 2, 'asked once more, a second later');
    await check.heartbeat();
    assert.equal(check.run().Success, true);
    assert.deepEqual(qlab.passcodes(), [['/connect', '1111']], 'the passcode went out once');
    assert.equal(qlab.count('/workspace/WS/updates'), 1, 'never joined a second time');

    // Another single one, later: the first does not count towards it.
    qlab.state.hide = { uniqueID: 'WS', times: 1 };
    await check.heartbeatAndRecheck();
    assert.equal(check.run().Success, true);
    assert.equal(qlab.count('/workspace/WS/updates'), 1);
  });
});

test('qlab5 with a blank workspace field stays where it is over one such list', async (t) => {
  const other = { uniqueID: 'OTHER', displayName: 'Macbeth.qlab5' };
  const settings = { Workspace: '' };
  await withCheck(t, { open: [hamlet(), other], settings }, async ({ qlab, check }) => {
    await check.waitForGreen();
    qlab.state.hide = { uniqueID: 'WS', times: 1 };
    await check.heartbeatAndRecheck();
    await check.heartbeat();
    assert.equal(check.run().WorkspaceName, 'Hamlet.qlab5');
    assert.equal((await check.act('go')).Success, true);
    assert.deepEqual([qlab.count('/workspace/WS/go'), qlab.count('/workspace/OTHER/go')], [1, 0]);
    assert.equal(qlab.count('/workspace/OTHER/updates'), 0);
  });
});

test('qlab5 notices its workspace closing without a word while another stays open', async (t) => {
  const other = { uniqueID: 'OTHER', displayName: 'Macbeth.qlab5' };
  await withCheck(t, { open: [hamlet(), other] }, async ({ qlab, check }) => {
    await check.waitForGreen();
    qlab.closeQuietly('WS');
    await check.heartbeat();
    assert.equal(check.run().Success, true, 'one list is not enough');
    await check.recheck();
    await check.waitForError(/^Workspace not open in QLab$/);
    assert.equal((await check.act('go')).Success, false);
    assert.equal(qlab.count('/workspace/OTHER/updates'), 0, 'the other one is not joined');
  });
});

// A workspace that is opened again with another passcode denies this check's
// questions. What the one before it said must not be shown as its answers.
for (const road of ['without a word', 'with its notice']) {
  test(`qlab5 forgets what a workspace said once it has closed ${road}`, async (t) => {
    const settings = {
      Passcode: '1111',
      CheckMode: true,
      ExpectedMode: 'show',
      CheckRunningCues: true,
      RunningCues: ['5'],
    };
    const running = { ...hamlet('1111'), cues: [{ uniqueID: 'C5', number: '5', name: 'Walk in' }] };
    await withCheck(t, { open: [running], settings }, async ({ qlab, check }) => {
      const details = () => (check.run().SubChecks || []).map((sub) => sub.Detail);
      await waitFor(() => details().includes('1/1 running'), 'the running cue');
      assert.deepEqual(details(), ['In show mode', '1/1 running']);

      if (road === 'without a word') {
        qlab.closeQuietly('WS');
        await check.heartbeatAndRecheck();
      } else {
        qlab.closeWorkspace();
        await settle();
        t.mock.timers.tick(RECONNECT_MS);
      }
      await check.waitForError(/^Workspace not open in QLab$/);
      assert.deepEqual([check.run().ShowMode, check.run().RunningCues], [null, []]);

      // Open again in edit mode, nothing running, and a passcode this check does not have.
      qlab.state.open.push({ ...hamlet('2222'), mode: 'edit' });
      await check.heartbeat();
      await waitFor(() => check.run().Success, 'the workspace to be found again');
      await settle();
      assert.deepEqual(details(), ['Mode unknown', 'Running cues unknown']);
      assert.deepEqual([check.run().ShowMode, check.run().RunningCues], [null, []]);
      assert.equal(check.run().Degraded, undefined);
    });
  });
}
