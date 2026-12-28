// The fake TASCAM MX-8A the tascam-mx8a monitoring method tests run against,
// and the helpers that load the method and point it at the fake. Shared by
// test/monitoring-methods-tascam-mx8a*.test.js.
const net = require('node:net');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

function methodPath(name) {
  return path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', name);
}

function load() {
  return loadWithMocks(methodPath('tascam-mx8a.js'), {});
}

function defaultState() {
  const state = {
    'DEVICE/MODELNAME': '"MX-8A"',
    'DEVICE/NAME': '"Rack A"',
    'DEVICE/VER/SYSTEM': 'V1.10B0022',
    'DEVICE/SERIAL': 'AB12CD34',
    'DEVICE/SAMPLE': '48000',
    'TESTTONE/ENABLE': 'OFF',
    'METER/TOTAL': '0',
    'METER/INTERVAL': '100',
  };
  for (let n = 1; n <= 8; n++) {
    state[`ANLGIN/${n}/MUTE`] = 'OFF';
    state[`ANLGIN/${n}/NAME`] = `"Input${n}"`;
    state[`MIX/${n}/MUTE`] = 'OFF';
    state[`MIX/${n}/NAME`] = `"Mix${n}"`;
    state[`ANLGOUT/${n}/MUTE`] = 'OFF';
    state[`ANLGOUT/${n}/NAME`] = `"Output${n}"`;
    state[`ANLGOUT/${n}/TESTTONE`] = 'OFF';
    state[`ANLGIN/${n}/METER/PRE`] = 'OFF';
    state[`ANLGOUT/${n}/METER`] = 'OFF';
    state[`MIX/${n}/METER`] = 'OFF';
    state[`MIX/${n}/FADER`] = '0.0';
    state[`ANLGIN/${n}/FADER`] = '0.0';
    state[`ANLGOUT/${n}/FADER`] = '0.0';
  }
  return state;
}

// A fake MX-8A on the Ethernet protocol: CR+LF lines, a password login, then
// `GET k ...` → `OK GET k:v ...` and `SET k:v ...` → `OK SET` plus a NOTIFY.
//
// Options:
//   state      key → value overrides (values as sent, names quoted)
//   password   the network password ('' = none)
//   busy       true: answer the first line with "Another User Already Connected" and hang up
//   push       true: send a NOTIFY and a METER line before every reply
//   fragment   true: write every reply one byte at a time
//   raw        a string to send on connect instead of speaking the protocol
//   silentOn   a command line never answered
//   mute       true: accept the login and answer no command after it
//   rejectKeys keys a SET refuses with ERR2
//   levels     meter key (or input number) → meter value (hex) sent while metering
//   single     true: like the real unit, a second connection while one is open
//              is told "Another User Already Connected" and hung up on. A closed
//              connection keeps the slot for releaseMs (default 300) after it
//              goes, as a unit does while it notices the close.
function startUnit(options = {}) {
  const {
    password = '',
    busy = false,
    push = false,
    fragment = false,
    raw = null,
    silentOn = null,
    mute = false,
    rejectKeys = [],
    levels = {},
    single = false,
    releaseMs = 300,
  } = options;
  const state = { ...defaultState(), ...(options.state || {}) };
  const received = [];
  const stats = { connections: 0, open: 0 };
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      const turnedAway = single && stats.open > 0;
      stats.connections++;
      if (!turnedAway) stats.open++;
      sockets.add(socket);
      let meterTimer = null;
      let meterStop = null;
      const stopMeters = () => {
        clearInterval(meterTimer);
        clearTimeout(meterStop);
        meterTimer = null;
      };
      socket.on('error', () => {});
      socket.on('close', () => {
        sockets.delete(socket);
        stopMeters();
        if (turnedAway) return;
        if (single && releaseMs > 0) setTimeout(() => stats.open--, releaseMs);
        else stats.open--;
      });
      const send = (text) => {
        if (!fragment) return socket.write(text);
        for (const ch of Buffer.from(text)) socket.write(Buffer.from([ch]));
      };
      if (raw != null) {
        socket.write(raw);
        return;
      }
      let stage = 'connected';
      let text = '';
      socket.on('data', (chunk) => {
        text += chunk.toString('utf8');
        let end;
        while ((end = text.indexOf('\r\n')) >= 0) {
          const line = text.slice(0, end);
          text = text.slice(end + 2);
          received.push(line);
          if (line === silentOn || (mute && stage === 'in')) continue;
          if (stage === 'connected') {
            if (busy || turnedAway) {
              socket.end('Another User Already Connected\r\n');
              return;
            }
            stage = 'password';
            send('Enter Password\r\n');
            continue;
          }
          if (stage === 'password') {
            if (line === password) {
              stage = 'in';
              send('Login Successful\r\n');
            } else {
              send('Login Failed\r\n');
              socket.end();
            }
            continue;
          }
          let out = push ? 'NOTIFY ANLGIN/1/FADER:-3.0\r\nMETER MIX/1/METER:4026E73C\r\n' : '';
          const [type, ...params] = line.split(' ');
          if (type === 'GET') {
            out += `OK GET ${params.map((k) => `${k}:${k in state ? state[k] : 'ERR1'}`).join(' ')}\r\n`;
          } else if (type === 'SET') {
            if (params[0] === 'DEVICE/RESET:BOOT') {
              socket.destroy();
              return;
            }
            const errors = [];
            const changed = [];
            for (const p of params) {
              const [k, v] = p.split(':');
              if (!(k in state) && k !== 'DEVICE/IDENTIFY') errors.push(`${k}:ERR1`);
              else if (rejectKeys.includes(k)) errors.push(`${k}:ERR2`);
              else {
                state[k] = v;
                changed.push(p);
              }
            }
            out += errors.length ? `OK SET ${errors.join(' ')}\r\n` : 'OK SET\r\n';
            if (changed.length) out += `NOTIFY ${changed.join(' ')}\r\n`;
            if (changed.some((p) => p.startsWith('METER/TOTAL:'))) {
              stopMeters();
              const total = Number(state['METER/TOTAL']);
              if (total > 0) {
                meterTimer = setInterval(
                  () => {
                    const keys = Object.keys(state).filter(
                      (k) =>
                        /^(ANLGIN\/\d\/METER\/PRE|ANLGOUT\/\d\/METER|MIX\/\d\/METER)$/.test(k) &&
                        state[k] === 'ON'
                    );
                    if (!keys.length || socket.destroyed) return;
                    const level = (k) =>
                      levels[k] ||
                      (k.startsWith('ANLGIN/') && levels[k.split('/')[1]]) ||
                      '00000000';
                    const values = keys.map((k) => `${k}:${level(k)}`);
                    socket.write(`METER ${values.join(' ')}\r\n`);
                  },
                  Number(state['METER/INTERVAL']) || 100
                );
                meterStop = setTimeout(stopMeters, total);
              }
            }
          } else {
            out += `NG ${line}\r\n`;
          }
          send(out);
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        received,
        state,
        stats,
        dropAll: () => {
          for (const s of sockets) s.destroy();
        },
        close: () =>
          new Promise((r) => {
            for (const s of sockets) s.destroy();
            server.close(() => r());
          }),
      });
    });
  });
}

async function withUnit(options, fn) {
  const unit = await startUnit(options);
  try {
    return await fn(unit);
  } finally {
    await unit.close();
  }
}

function target(port, settings = {}) {
  return { Address: '127.0.0.1', Settings: { Port: port, Timeout: 2000, ...settings } };
}

module.exports = {
  load,
  withUnit,
  target,
};
