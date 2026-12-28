// A fake QLab 5 and a check on it, for the tests of the qlab5 monitoring method
// (dist/Modules/MonitoringMethods/qlab5.js) that need a workspace to be opened, closed
// or silent: monitoring-methods-qlab5-workspace.test.js and
// monitoring-methods-qlab5-cues.test.js.
//
// The fake QLab follows the QLab 5 OSC dictionary: /workspaces is always answered, a
// passcode only reaches the workspaces open at that moment, a workspace with a
// passcode denies everything until it got the right one, application messages are
// denied while every open workspace needs a passcode this client has not given, and
// commands are only acknowledged after /alwaysReply 1.
const net = require('node:net');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

const realSetTimeout = setTimeout;
// What a sub-check says when QLab denies it the workspace, and what the one on
// running cues says when QLab leaves that question open.
const DENIED = 'QLab denied access: check the OSC passcode';
const SILENT = 'QLab has not said which cues are running';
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
    // QLab is not there: a connection is cut as soon as it is made.
    if (state.refuse) return void socket.destroy();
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
      // A question QLab leaves open, as a busy one does.
      if (state.mute && state.mute(address)) return;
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
        // Closed and opened again: the same workspace, which has not had a passcode
        // from any connection.
        reopen: (uniqueID) => {
          const at = state.open.findIndex((ws) => ws.uniqueID === uniqueID);
          state.open[at] = { ...state.open[at] };
        },
        // The network between the two fails: every connection is cut.
        drop: () => {
          for (const socket of sockets) socket.destroy();
        },
        // An answer nobody asked for just now. `workspace_id` is the field in which
        // QLab names the workspace an answer is from.
        say: (address, status, data, workspace_id) => {
          const text = JSON.stringify({ workspace_id, address, status, data });
          for (const socket of sockets) {
            socket.write(osc.EncodeOscTcp('/reply' + address, [text], 'slip'));
          }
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
async function withCheck(t, { open, settings = {}, clock = false }, body) {
  // `clock`: the time of day moves with the timers, for what is measured in seconds.
  // (Not from zero: a time of last contact of 0 means there was none.)
  if (clock) t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  else t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const method = loadWithMocks(methodPath('qlab5.js'), { '../Logger': loggerStub() });
  const shared = require(methodPath('_qlab-shared.js'));
  const qlab = await startQLab(open);
  const target = {
    Address: '127.0.0.1',
    Settings: { Port: qlab.port, Workspace: 'Hamlet', ...settings },
  };
  const check = {
    // The check as it is saved: a test may change its settings, as an operator does.
    target,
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

module.exports = {
  DENIED,
  SILENT,
  HEARTBEAT_MS,
  RECONNECT_MS,
  RECHECK_MS,
  hamlet,
  settle,
  waitFor,
  withCheck,
};
