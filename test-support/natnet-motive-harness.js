// NatNet encoders and a fake OptiTrack Motive on 127.0.0.1 for the motive
// monitoring method tests, with the helpers that load and run the method.
// Shared by test/monitoring-methods-motive*.test.js.
const dgram = require('node:dgram');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

function methodPath(name) {
  return path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', name);
}

function loadMotive() {
  return loadWithMocks(methodPath('motive.js'), {});
}

function loadShared() {
  return loadWithMocks(methodPath('_natnet-shared.js'), {});
}

// --- NatNet encoders, written independently from the module from the SDK
// samples' layouts (PacketClient.cpp / NatNetClient.py / NatNetTypes.h). ---

const NAT = {
  CONNECT: 0,
  SERVERINFO: 1,
  REQUEST: 2,
  RESPONSE: 3,
  REQUEST_MODELDEF: 4,
  MODELDEF: 5,
  FRAMEOFDATA: 7,
  MESSAGESTRING: 8,
  DISCONNECT: 9,
  KEEPALIVE: 10,
  UNRECOGNIZED: 100,
};

function packet(id, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(4);
  head.writeUInt16LE(id, 0);
  head.writeUInt16LE(payload.length, 2);
  return Buffer.concat([head, payload]);
}

const i32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(v, 0);
  return b;
};
const i16 = (v) => {
  const b = Buffer.alloc(2);
  b.writeInt16LE(v, 0);
  return b;
};
const f32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeFloatLE(v, 0);
  return b;
};
const cstr = (s) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
const floats = (n) => Buffer.alloc(n * 4);

function serverInfo({ name, appVersion, natnet, connection }) {
  const sender = Buffer.alloc(264);
  Buffer.from(name, 'utf8').copy(sender, 0, 0, 255);
  Buffer.from(appVersion).copy(sender, 256);
  Buffer.from(natnet).copy(sender, 260);
  if (!connection) return sender;
  const tail = Buffer.alloc(15);
  tail.writeBigUInt64LE(10000000n, 0);
  tail.writeUInt16LE(connection.dataPort, 8);
  tail[10] = connection.multicast ? 1 : 0;
  Buffer.from(connection.group.split('.').map(Number)).copy(tail, 11);
  return Buffer.concat([sender, tail]);
}

function rigidBodyDescription([major, minor], { name, id, markers = 3 }) {
  const parts = [cstr(name), i32(id), i32(-1), floats(3)];
  if (major > 4 || (major === 4 && minor >= 2)) parts.push(floats(4));
  parts.push(i32(markers), floats(markers * 3), Buffer.alloc(markers * 4));
  if (major >= 4) for (let m = 0; m < markers; m++) parts.push(cstr(`${name}_${m + 1}`));
  return Buffer.concat(parts);
}

// items: { type: 0, name, markers: [names] } | { type: 1, name, id } |
//        { type: 2, name, id, bones: [{ name, id }] } | { type: N, raw: Buffer }
function modelDef(version, items) {
  const [major, minor] = version;
  const sized = major > 4 || (major === 4 && minor >= 1);
  const parts = [i32(items.length)];
  for (const item of items) {
    let body;
    if (item.type === 0) {
      body = Buffer.concat([cstr(item.name), i32(item.markers.length), ...item.markers.map(cstr)]);
    } else if (item.type === 1) {
      body = rigidBodyDescription(version, item);
    } else if (item.type === 2) {
      body = Buffer.concat([
        cstr(item.name),
        i32(item.id),
        i32(item.bones.length),
        ...item.bones.map((b) => rigidBodyDescription(version, b)),
      ]);
    } else {
      body = item.raw;
    }
    parts.push(i32(item.type));
    if (sized) parts.push(i32(item.size == null ? body.length : item.size));
    parts.push(body);
  }
  return Buffer.concat(parts);
}

// A frame up to (and a little past) the rigid body section.
function frame(
  version,
  frameNumber,
  bodies,
  { markerSets = [], others = 0, badRbSize = false } = {}
) {
  const [major, minor] = version;
  const sized = major > 4 || (major === 4 && minor >= 1);
  const ms = Buffer.concat(
    markerSets.map((m) => Buffer.concat([cstr(m.name), i32(m.count), floats(m.count * 3)]))
  );
  const other = floats(others * 3);
  const rbs = Buffer.concat(
    bodies.map((b) => Buffer.concat([i32(b.id), floats(7), f32(0.0004), i16(b.tracked ? 1 : 0)]))
  );
  const parts = [i32(frameNumber), i32(markerSets.length)];
  if (sized) parts.push(i32(ms.length));
  parts.push(ms, i32(others));
  if (sized) parts.push(i32(other.length));
  parts.push(other, i32(bodies.length));
  if (sized) parts.push(i32(badRbSize ? rbs.length + 2 : rbs.length));
  parts.push(rbs, i32(0)); // skeleton count: present, ignored by the parser
  return Buffer.concat(parts);
}

// --- A fake Motive on 127.0.0.1 ---------------------------------------------
//   multicast        : server info says multicast (frames go to setFrameTarget)
//   bodies           : [{ id, name, tracked, inModel = true, streamed = true }]
//   unrecognised     : commands answered with NAT_UNRECOGNIZED_REQUEST
//   duplicateReplies : send every NAT_RESPONSE twice (late-duplicate case)
//   dropFirst        : swallow this many incoming datagrams (UDP loss)
//   raw              : (msgId, payload) => Buffer[] | null overrides replies
function startMotive({
  name = 'Motive',
  appVersion = [3, 1, 0, 0],
  natnet = [4, 1, 0, 0],
  connection = 'default',
  multicast = false,
  dataPort = 1511,
  group = '239.255.42.99',
  mode = 0,
  frameRate = 120,
  units = 1000,
  sessionPath = 'C:/Users/Public/Documents/OptiTrack/Session 2026-10-16/',
  bodies = [],
  extraModel = [],
  modelOverride = null,
  frameOptions = {},
  sendFrames = true,
  unrecognised = [],
  duplicateReplies = false,
  dropFirst = 0,
  replyDelay = 0,
  raw = null,
} = {}) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const received = [];
    let dropped = 0;
    let client = null;
    let frameTarget = null;
    let frameNo = 1;
    const pending = new Set();
    const version = natnet;
    const conn = connection === 'default' ? { dataPort, multicast, group } : connection; // null = pre-3.0 info

    const send = (buf, port, address) => sock.send(buf, port, address);
    const frameTimer = setInterval(() => {
      if (!sendFrames) return;
      const target = multicast ? frameTarget : client;
      if (!target) return;
      const streamed = bodies.filter((b) => b.streamed !== false);
      send(
        packet(NAT.FRAMEOFDATA, frame(version, frameNo++, streamed, frameOptions)),
        target.port,
        target.address
      );
    }, 5);

    sock.on('message', (buf, rinfo) => {
      if (dropped < dropFirst) {
        dropped++;
        return;
      }
      const id = buf.readUInt16LE(0);
      const payload = buf.subarray(4, 4 + buf.readUInt16LE(2));
      const text = id === NAT.REQUEST ? payload.toString('utf8').replace(/\0.*$/s, '') : null;
      received.push({ id, text, size: payload.length });
      const reply = (b) => send(b, rinfo.port, rinfo.address);
      // A slow Motive: command and model-list replies arrive after replyDelay.
      const later = (b) => {
        if (!replyDelay) return reply(b);
        const t = setTimeout(() => {
          pending.delete(t);
          reply(b);
        }, replyDelay);
        pending.add(t);
      };
      if (raw) {
        const out = raw(id, payload, text, reply);
        if (out) {
          for (const b of out) reply(b);
          return;
        }
      }
      if (id === NAT.CONNECT) {
        client = { port: rinfo.port, address: rinfo.address };
        reply(packet(NAT.SERVERINFO, serverInfo({ name, appVersion, natnet, connection: conn })));
      } else if (id === NAT.DISCONNECT) {
        client = null;
      } else if (id === NAT.REQUEST) {
        if (unrecognised.includes(text)) {
          later(packet(NAT.UNRECOGNIZED));
          return;
        }
        let out = null;
        if (text === 'CurrentMode') out = i32(mode);
        else if (text === 'FrameRate') out = f32(frameRate);
        else if (text === 'UnitsToMillimeters') out = f32(units);
        else if (text === 'CurrentSessionPath') out = cstr(sessionPath);
        if (!out) {
          later(packet(NAT.UNRECOGNIZED));
          return;
        }
        later(packet(NAT.RESPONSE, out));
        if (duplicateReplies) later(packet(NAT.RESPONSE, out));
      } else if (id === NAT.REQUEST_MODELDEF) {
        const model =
          modelOverride ||
          modelDef(version, [
            ...extraModel,
            ...bodies
              .filter((b) => b.inModel !== false)
              .map((b) => ({ type: 1, name: b.name, id: b.id })),
          ]);
        later(packet(NAT.MODELDEF, model));
      }
    });
    sock.bind(0, '127.0.0.1', () => {
      resolve({
        port: sock.address().port,
        received,
        commands: () => received.filter((r) => r.id === NAT.REQUEST).map((r) => r.text),
        has: (msgId) => received.some((r) => r.id === msgId),
        setFrameTarget: (port) => {
          frameTarget = { port, address: '127.0.0.1' };
        },
        close: () =>
          new Promise((r) => {
            clearInterval(frameTimer);
            for (const t of pending) clearTimeout(t);
            sock.close(r);
          }),
      });
    });
  });
}

function freeUdpPort() {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.bind(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

// Multicast frames arrive through a loopback socket the fake server streams
// to, so the test never depends on the host's multicast routes.
function useLoopbackFrameListener(motive, server, seen = []) {
  motive._internal.SetFrameListenerFactory((options, onPacket) => {
    seen.push(options);
    const s = dgram.createSocket('udp4');
    s.on('message', (b, r) => onPacket(b, r.address));
    s.bind(0, '127.0.0.1', () => server.setFrameTarget(s.address().port));
    return { Close: () => s.close() };
  });
  return seen;
}

const run = (motive, server, settings = {}) =>
  motive.Run({
    Address: '127.0.0.1',
    Settings: { Port: server.port, Timeout: 2000, ...settings },
  });

module.exports = {
  loadMotive,
  loadShared,
  NAT,
  packet,
  i32,
  f32,
  cstr,
  floats,
  serverInfo,
  modelDef,
  frame,
  startMotive,
  freeUdpPort,
  useLoopbackFrameListener,
  run,
};
