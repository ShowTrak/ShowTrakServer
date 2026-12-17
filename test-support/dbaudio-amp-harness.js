// OCP.1 (AES70) encoders and a fake d&b amplifier for the dbaudio-amp
// monitoring method tests, with the helpers that load and run the method.
// Shared by test/monitoring-methods-dbaudio-amp*.test.js.
const net = require('node:net');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

function methodPath(name) {
  return path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', name);
}

function load() {
  return loadWithMocks(methodPath('dbaudio-amp.js'), {});
}

// --- OCP.1 encoding helpers for the fake amplifier ------------------------------

function ocaString(text) {
  const bytes = Buffer.from(text, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(Array.from(text).length);
  return Buffer.concat([len, bytes]);
}
const u8 = (v) => Buffer.from([v]);
const u16 = (v) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(v);
  return b;
};
// OcaSwitch.GetPosition answers position, min, max.
const switchPos = (v) => Buffer.concat([u16(v), u16(0), u16(1)]);

function message(pduType, pdus) {
  const body = Buffer.concat(pdus);
  const head = Buffer.alloc(10);
  head.writeUInt8(0x3b, 0);
  head.writeUInt16BE(1, 1);
  head.writeUInt32BE(9 + body.length, 3);
  head.writeUInt8(pduType, 7);
  head.writeUInt16BE(pdus.length, 8);
  return Buffer.concat([head, body]);
}

function responsePdu(handle, status, params) {
  const p = params || Buffer.alloc(0);
  const b = Buffer.alloc(10);
  b.writeUInt32BE(10 + p.length, 0);
  b.writeUInt32BE(handle, 4);
  b.writeUInt8(status, 8);
  b.writeUInt8(params ? 1 : 0, 9);
  return Buffer.concat([b, p]);
}

const keepAlive = () => message(4, [u16(1)]);

function ono(channel, obj) {
  return ((1 << 28) | (channel << 15) | obj) >>> 0;
}

// Builds the object map of a healthy amplifier. Keys are `${ONo}:${level}.${index}`.
function ampObjects({
  model = 'D80',
  name = 'Stage Left',
  family = 'dxdy',
  power = 1,
  muted = [false, false, false, false],
  isp = [true, true, true, true],
  gr = [false, false, false, false],
  ovl = [false, false, false, false],
  state = 0x0001,
} = {}) {
  const ids =
    family === '5d'
      ? { PwrOn: 0x101, Isp: 0x401, Gr: 0x402, Ovl: 0x403 }
      : { PwrOn: 0x100, Isp: 0x400, Gr: 0x401, Ovl: 0x402 };
  const map = {
    '1:3.6': Buffer.concat([ocaString('d&b audiotechnik'), ocaString(model), ocaString('2.10.4')]),
    '1:3.4': ocaString(name),
    '1:3.3': ocaString('SN-12345'),
    '1:3.13': state == null ? { status: 8 } : u16(state),
    [`${ono(0, ids.PwrOn)}:4.1`]: switchPos(power),
    // OcaSwitch.SetPosition: accepted, no return values.
    [`${ono(0, ids.PwrOn)}:4.2`]: { status: 0 },
  };
  for (let ch = 1; ch <= 4; ch++) {
    map[`${ono(ch, 0x205)}:4.1`] = u8(muted[ch - 1] ? 1 : 2);
    map[`${ono(ch, 0x205)}:4.2`] = { status: 0 };
    map[`${ono(ch, ids.Isp)}:5.1`] = u8(isp[ch - 1] ? 1 : 0);
    map[`${ono(ch, ids.Gr)}:5.1`] = u8(gr[ch - 1] ? 1 : 0);
    map[`${ono(ch, ids.Ovl)}:5.1`] = u8(ovl[ch - 1] ? 1 : 0);
  }
  return map;
}

// A fake d&b amplifier speaking OCP.1. Unknown objects answer BadONo (5).
//
// Options:
//   objects     key -> Buffer params, or { status } for a non-OK reply,
//               or { silent: true } to never answer
//   fragment    write replies one byte at a time
//   batch       answer every command of a received chunk in ONE message
//   chatter     send a keep-alive and a notification-type message on connect
//   raw         send this instead of speaking OCP.1
//   delayAmpMs  delay replies to amplifier objects (not the Device Manager)
function startAmp(options = {}) {
  const {
    objects = ampObjects(),
    fragment = false,
    batch = false,
    chatter = false,
    raw = null,
    delayAmpMs = 0,
  } = options;
  const received = [];
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      const write = (buf) => {
        if (socket.destroyed) return;
        if (!fragment) return socket.write(buf);
        for (const byte of buf) socket.write(Buffer.from([byte]));
      };
      if (raw != null) {
        socket.write(raw);
        return;
      }
      if (chatter) {
        write(keepAlive());
        write(message(2, [Buffer.from([0, 0, 0, 4, 0, 0, 0, 0])]));
      }
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const replies = [];
        while (buf.length >= 10) {
          const size = buf.readUInt32BE(3) + 1;
          if (buf.length < size) break;
          const msg = buf.subarray(0, size);
          buf = buf.subarray(size);
          const count = msg.readUInt16BE(8);
          let pos = 10;
          for (let i = 0; i < count; i++) {
            const pduSize = msg.readUInt32BE(pos);
            const handle = msg.readUInt32BE(pos + 4);
            const target = msg.readUInt32BE(pos + 8);
            const level = msg.readUInt16BE(pos + 12);
            const index = msg.readUInt16BE(pos + 14);
            const paramCount = msg.readUInt8(pos + 16);
            const params = Buffer.from(msg.subarray(pos + 17, pos + pduSize));
            pos += pduSize;
            const key = `${target}:${level}.${index}`;
            received.push({
              type: msg.readUInt8(7),
              version: msg.readUInt16BE(1),
              key,
              paramCount,
              params,
              raw: count === 1 ? Buffer.from(msg) : null,
            });
            const entry = objects[key];
            if (entry && entry.silent) continue;
            const pdu = Buffer.isBuffer(entry)
              ? responsePdu(handle, 0, entry)
              : responsePdu(handle, entry ? entry.status : 5, null);
            replies.push({ pdu, amp: target !== 1 });
          }
        }
        const send = (list) => {
          if (!list.length) return;
          if (batch)
            write(
              message(
                3,
                list.map((r) => r.pdu)
              )
            );
          else for (const r of list) write(message(3, [r.pdu]));
        };
        send(replies.filter((r) => !r.amp || !delayAmpMs));
        if (delayAmpMs) {
          const later = replies.filter((r) => r.amp);
          setTimeout(() => send(later), delayAmpMs);
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        received,
        close: () =>
          new Promise((r) => {
            for (const s of sockets) s.destroy();
            server.close(r);
          }),
      });
    });
  });
}

async function runWith(amp, settings = {}) {
  const m = load();
  return m.Run({
    Address: '127.0.0.1',
    Settings: { Port: amp.port, Timeout: 2000, ...settings },
  });
}

module.exports = {
  load,
  ono,
  ampObjects,
  startAmp,
  runWith,
};
