const dgram = require('node:dgram');
const path = require('node:path');

const osc = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', '_osc-shared.js')
);

// A fake WING on 127.0.0.1, answering the way Maillot's "WING Remote Protocols"
// documents: `/?` -> `,s WING,<ip>,<name>,<model>,<serial>,<fw>`; a read of an
// int leaf -> `,sfi <text> <raw> <value>`; of a float leaf -> `,sff`; of a
// string leaf -> `,s`. Writes (a message with arguments) change the state and
// are NOT echoed.
//   values      : { '/ch/5/mute': 1, '/ch/5/fdr': -144, '/$ctl/lib/$actshow': 'I:SHOW2' }
//   info        : the `/?` signature string
//   dropFirst   : swallow this many incoming datagrams (UDP loss)
//   silentPaths : addresses never answered
//   ignoreWrites: writes are received but do not change the state
//   scenes      : how many scenes the show has; $action recalls one of them
//   raw         : (msg) => Buffer | null to override every reply
const FLOAT_LEAVES = /\/fdr$/;
const INT_LEAVES = /\/(mute|lock|\$actidx|\$actionidx)$/;

function startWing({
  info = 'WING,127.0.0.1,FOH,wing-rack,S1234,3.0.5-0-gabc:release',
  values = {},
  dropFirst = 0,
  silentPaths = [],
  ignoreWrites = false,
  scenes = 20,
  raw = null,
} = {}) {
  const state = {
    '/$stat/lock': 1,
    '/$globals/clkrate': '48000.0',
    '/$globals/clksrc': 'INT',
    '/$ctl/lib/$actshow': 'I:SHOW2',
    '/$ctl/lib/$active': 'I:SHOW2/scene_1.snap',
    '/$ctl/lib/$actidx': 1,
    '/$stat/sc_stat': 'OK',
    '/$stat/A/stat': 'OK',
    '/$stat/A/dev': 'DL16',
    '/$stat/B/stat': '-',
    '/$stat/B/dev': '',
    '/$stat/C/stat': '-',
    '/$stat/C/dev': '',
    ...values,
  };
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const received = [];
    const writes = [];
    let dropped = 0;
    sock.on('message', (buf, rinfo) => {
      if (dropped < dropFirst) {
        dropped++;
        return;
      }
      for (const msg of osc.ParseOscPacket(buf)) {
        received.push(msg.Address);
        if (msg.Args.length) {
          writes.push({ Address: msg.Address, Args: msg.Args });
          if (!ignoreWrites) state[msg.Address] = msg.Args[0];
          if (!ignoreWrites && msg.Address === '/$ctl/lib/$action') {
            const active = state['/$ctl/lib/$actidx'];
            const to = { GONEXT: active + 1, GOPREV: active - 1 };
            const scene = to[msg.Args[0]] ?? state['/$ctl/lib/$actionidx'];
            // A scene that is not in the show leaves the active one as it was.
            if (scene >= 1 && scene <= scenes) state['/$ctl/lib/$actidx'] = scene;
          }
          continue;
        }
        if (silentPaths.includes(msg.Address)) continue;
        let reply = null;
        if (raw) {
          reply = raw(msg);
        } else if (msg.Address === '/?') {
          reply = osc.EncodeOscMessage('/?', [info]);
        } else if (FLOAT_LEAVES.test(msg.Address)) {
          const db = state[msg.Address] == null ? 0 : Number(state[msg.Address]);
          const text = db <= -144 ? '-oo' : db.toFixed(1);
          reply = osc.EncodeOscMessage(msg.Address, [text, { Float: 0.5 }, { Float: db }]);
        } else if (INT_LEAVES.test(msg.Address)) {
          const v = state[msg.Address] == null ? 0 : Number(state[msg.Address]);
          reply = osc.EncodeOscMessage(msg.Address, [String(v), { Float: v ? 1 : 0 }, { Int: v }]);
        } else if (/\/\$?name$/.test(msg.Address) || msg.Address in state) {
          reply = osc.EncodeOscMessage(msg.Address, [String(state[msg.Address] ?? '')]);
        }
        if (reply) sock.send(reply, rinfo.port, rinfo.address);
      }
    });
    sock.bind(0, '127.0.0.1', () => {
      resolve({
        port: sock.address().port,
        received,
        writes,
        state,
        close: () => new Promise((r) => sock.close(r)),
      });
    });
  });
}

module.exports = { startWing };
