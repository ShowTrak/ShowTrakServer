// The atem monitoring method tests' setup: the method loaded with its shared
// session manager, the wire helpers that build switcher packets, and a fake
// ATEM switcher on 127.0.0.1. Shared by test/monitoring-methods-atem*.test.js.
const dgram = require('node:dgram');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

function methodPath(name) {
  return path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', name);
}

function loggerStub() {
  const noop = () => {};
  const logger = {
    log: noop,
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    success: noop,
    child: () => logger,
  };
  return { CreateLogger: () => logger };
}

// The method (its Logger stubbed) and its shared module. The shared module is
// the instance the method itself loaded, so both see one session manager: call
// this once, at the top of a test file. reset() stops every session and sets
// the manager's timings (null: the defaults).
function loadAtem() {
  const atem = loadWithMocks(methodPath('atem.js'), { '../Logger': loggerStub() });
  const shared = require(methodPath('_atem-shared.js'));
  const Manager = shared._internal.AtemSessionManager;

  function reset(timings = null) {
    Manager.Stop();
    shared._internal.ConfigureTimings(timings);
  }

  return { atem, shared, Manager, reset };
}

// --- Wire helpers --------------------------------------------------------------

function header(flags, length, session, ackId, remoteId) {
  const b = Buffer.alloc(12);
  b.writeUInt16BE((flags << 11) | length, 0);
  b.writeUInt16BE(session, 2);
  b.writeUInt16BE(ackId, 4);
  b.writeUInt16BE(remoteId, 10);
  return b;
}

function cmd(name, body) {
  const h = Buffer.alloc(8);
  h.writeUInt16BE(8 + body.length, 0);
  h.write(name, 4, 'latin1');
  return Buffer.concat([h, body]);
}

function u16(v) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(v, 0);
  return b;
}

function str(s, len) {
  const b = Buffer.alloc(len);
  b.write(s, 0, 'utf8');
  return b;
}

function verBody(major, minor) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(((major << 16) | minor) >>> 0, 0);
  return b;
}

function pinBody(name, model) {
  const b = Buffer.alloc(44);
  b.write(name, 0, 'utf8');
  b.writeUInt8(model, 40);
  return b;
}

function meBody(me, source, len = 4) {
  const b = Buffer.alloc(len);
  b.writeUInt8(me, 0);
  b.writeUInt8(0x65, 1); // junk, as real switchers send
  b.writeUInt16BE(source, 2);
  return b;
}

function inPrBody(id, long, short) {
  const b = Buffer.alloc(36);
  b.writeUInt16BE(id, 0);
  b.write(long, 2, 'utf8');
  b.write(short, 22, 'utf8');
  return b;
}

function statusBody(raw, extra = 2) {
  return Buffer.concat([u16(raw), Buffer.alloc(extra)]);
}

// The answer to a hello (and the hello a switcher starts a new session with):
// status 0x02 accepts, 0x03 means no free client slots.
function helloAnswer(session, status) {
  const payload = Buffer.alloc(8);
  payload.writeUInt8(status, 0);
  return Buffer.concat([header(0x02, 20, session, 0, 0), payload]);
}

// A copy of a reliable packet, flagged as a resend.
function asResend(buf) {
  const copy = Buffer.from(buf);
  copy.writeUInt16BE(copy.readUInt16BE(0) | (0x04 << 11), 0);
  return copy;
}

function buildDump(o) {
  const cmds = [
    cmd('_ver', verBody(2, 30)),
    cmd('_pin', pinBody(o.product, o.model)),
    cmd('_top', Buffer.alloc(20)), // unknown to the parser: skipped
    cmd('Powr', Buffer.from([o.power, 0xcb, 0x20, 0xa0])),
    ...o.inputs.map(([id, long, short]) => cmd('InPr', inPrBody(id, long, short))),
    cmd('PrgI', meBody(0, o.program)),
    cmd('PrvI', meBody(0, o.preview, 8)),
    cmd('PrgI', meBody(1, 9999)), // ME 2: must not overwrite ME 1
  ];
  if (o.streaming != null) cmds.push(cmd('StRS', statusBody(o.streaming)));
  if (o.recording != null) cmds.push(cmd('RTMS', statusBody(o.recording, 6)));
  cmds.push(cmd('InCm', Buffer.from([1, 0, 0, 0])));
  // Split across several reliable packets.
  const per = Math.ceil(cmds.length / o.packets);
  const out = [];
  for (let i = 0; i < cmds.length; i += per) out.push(Buffer.concat(cmds.slice(i, i + per)));
  return out;
}

// --- A fake switcher -------------------------------------------------------------

// The switcher startFakeAtem plays unless told otherwise: a healthy 2 M/E 4K on
// both supplies, Camera 1 on program and Camera 2 on preview.
function fakeAtemOptions(opts) {
  return {
    mode: 'atem', // 'atem' | 'silent' | 'echo' | 'junk'
    helloStatus: 0x02,
    product: 'ATEM 2 M/E Production Studio 4K',
    model: 0x06,
    power: 0x03,
    program: 1,
    preview: 2,
    inputs: [
      [1, 'Camera 1', 'CAM1'],
      [2, 'Camera 2', 'CAM2'],
    ],
    streaming: null,
    recording: null,
    packets: 3,
    pingMs: 100,
    dropOnce: [],
    junkAfterHandshake: false,
    ...opts,
  };
}

// A fake ATEM: answers the hello, dumps its state over several reliable packets
// (resending any not yet acked), then keeps sending empty reliable keepalives.
function startFakeAtem(opts = {}) {
  const o = fakeAtemOptions(opts);
  const sock = dgram.createSocket('udp4');
  const stats = { hellos: 0, acks: [], ackSessions: new Set(), dumps: 0 };
  let peer = null;
  let session = 0;
  let sessionCounter = 0;
  let nextId = 1;
  let unacked = new Map();
  let awaitingHandshakeAck = false;
  let pingTimer = null;
  const dropped = new Set();

  const send = (buf) => {
    if (peer) sock.send(buf, peer.port, peer.address);
  };

  function sendReliable(payload) {
    const id = nextId++;
    const buf = Buffer.concat([header(0x01, 12 + payload.length, session, 0, id), payload]);
    unacked.set(id, buf);
    if (o.dropOnce.includes(id) && !dropped.has(id)) {
      dropped.add(id);
      return;
    }
    send(buf);
  }

  const retransmit = setInterval(() => {
    if (o.mode !== 'atem') return;
    for (const buf of unacked.values()) send(asResend(buf));
  }, 30);

  function stopPing() {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
  }

  function startSession() {
    session = 0x8000 | ++sessionCounter;
    nextId = 1;
    unacked = new Map();
    stats.dumps += 1;
    for (const p of buildDump(o)) sendReliable(p);
    if (o.junkAfterHandshake) {
      send(Buffer.from([0x01, 0x02, 0x03])); // shorter than a header
      send(Buffer.concat([header(0x01, 40, session, 0, 99), Buffer.alloc(4)])); // length lies
    }
    stopPing();
    pingTimer = setInterval(() => {
      if (o.mode === 'atem') sendReliable(Buffer.alloc(0));
    }, o.pingMs);
  }

  function sendHelloAnswer(clientSession, status) {
    send(helloAnswer(clientSession, status));
    awaitingHandshakeAck = status !== 0x03;
  }

  sock.on('message', (msg, rinfo) => {
    if (o.mode === 'silent') return;
    if (o.mode === 'echo') return sock.send(msg, rinfo.port, rinfo.address);
    if (o.mode === 'junk')
      return sock.send(Buffer.from('Who goes there?'), rinfo.port, rinfo.address);
    if (msg.length < 12) return;
    const flags = msg.readUInt8(0) >> 3;
    if (flags & 0x02) {
      stats.hellos += 1;
      peer = { port: rinfo.port, address: rinfo.address };
      stopPing();
      unacked = new Map();
      sendHelloAnswer(msg.readUInt16BE(2), o.helloStatus);
      return;
    }
    if (flags & 0x10) {
      const ack = msg.readUInt16BE(4);
      stats.acks.push(ack);
      if (awaitingHandshakeAck && ack === 0) {
        awaitingHandshakeAck = false;
        startSession();
        return;
      }
      stats.ackSessions.add(msg.readUInt16BE(2));
      for (const id of [...unacked.keys()]) if (id <= ack) unacked.delete(id);
    }
  });

  return new Promise((resolve) => {
    sock.bind(0, '127.0.0.1', () => {
      resolve({
        port: sock.address().port,
        stats,
        opts: o,
        unackedCount: () => unacked.size,
        currentSession: () => session,
        // Stop answering and sending entirely (switcher unplugged / rebooting).
        silence() {
          o.mode = 'silent';
          stopPing();
        },
        // Come back as a fresh switcher, optionally with different state.
        reboot(next = {}) {
          Object.assign(o, next, { mode: 'atem' });
          peer = null;
          unacked = new Map();
        },
        // A supply changes state mid-session.
        sendPower(bits) {
          o.power = bits;
          sendReliable(cmd('Powr', Buffer.from([bits, 0, 0, 0])));
        },
        // Switcher-initiated new session in the middle of an established one.
        newSessionMidway(next = {}) {
          Object.assign(o, next);
          stopPing();
          unacked = new Map();
          send(helloAnswer(0x1234, 0x02));
          awaitingHandshakeAck = true;
        },
        close: () =>
          new Promise((r) => {
            stopPing();
            clearInterval(retransmit);
            sock.close(r);
          }),
      });
    });
  });
}

function target(port, settings = {}) {
  return { Address: '127.0.0.1', Settings: { Port: port, Timeout: 2000, ...settings } };
}

// A power supply as a result reports it: Ok now, and SeenOk if it ever was.
const psu = (Index, Ok, SeenOk = Ok) => ({ Index, Ok, SeenOk });

module.exports = {
  loadAtem,
  header,
  cmd,
  str,
  verBody,
  meBody,
  startFakeAtem,
  target,
  psu,
};
