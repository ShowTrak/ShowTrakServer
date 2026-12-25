// The fake Q-SYS Core the qsys-core monitoring method tests probe, the design
// its device checks read, and the helpers that load and run the method. Shared
// by test/monitoring-methods-qsys*.test.js.
const net = require('node:net');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

function methodPath(name) {
  return path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', name);
}

function load() {
  return loadWithMocks(methodPath('qsys-core.js'), {});
}

const STATUS_OK = {
  Platform: 'Core 510i',
  State: 'Active',
  DesignName: 'SAF-MainPA',
  DesignCode: 'qALFilm6IcAz',
  IsRedundant: false,
  IsEmulator: false,
  Status: { Code: 0, String: 'OK' },
};

// The status of an emulator that was not given one: STATUS_OK with a DesignCode
// of its own, because another emulator is another design and a real Core gives
// every design a code of its own.
//
// The method keeps a design's component list per address and port for as long
// as the Core reports the same DesignCode. A test may start several emulators
// one after another on whatever port the OS hands out, and the OS may hand a
// later one the port of an earlier one (Linux picks at random from a few
// thousand). With one code for all of them the later emulator was then judged
// on the earlier one's component list: its own was never asked for.
let designsEmulated = 0;
function ownDesignStatus() {
  designsEmulated += 1;
  return { ...STATUS_OK, DesignCode: `emulated${designsEmulated}` };
}

// A fake Q-SYS Core speaking QRC: NUL-terminated JSON-RPC 2.0. Sends an
// EngineStatus notification on connect (as a real Core does), then answers
// Logon / StatusGet / Control.Get by id.
//
// Options:
//   status        StatusGet result (or null to never answer StatusGet). Left
//                 out: STATUS_OK with this emulator's own DesignCode, and the
//                 started Core has it as .status
//   statusError   StatusGet error object instead of a result
//   creds         { User, Password } the Core accepts; when set, StatusGet
//                 without a successful Logon answers error 10
//   controls      Named Control name -> { Value, String }
//   batchErrors   true: one unknown name fails the whole Control.Get (error 8)
//   engineStatus  false to skip the connect notification
//   fragment      true: write every frame one byte at a time
//   raw           a string to send on connect instead of speaking QRC
//   components    Named Components: [{ Name, Type, Controls: [{ Name, Type,
//                 Value, String }] }] for Component.GetComponents / Get /
//                 GetControls. Unknown component -> error 7, unknown control
//                 in Component.Get -> error 8 (as QRC's error table says)
//   componentsError  Component.GetComponents error object instead of a result
//   silentDevices    names whose Component.Get / GetControls is never answered
//   banks         snapshot bank name -> snapshot count, for Snapshot.Load
//   commandError  error object every Snapshot.Load / Control.Set answers with
function startCore(options = {}) {
  const {
    status = ownDesignStatus(),
    statusError = null,
    creds = null,
    controls = {},
    batchErrors = true,
    engineStatus = true,
    fragment = false,
    raw = null,
    components = [],
    componentsError = null,
    silentDevices = [],
    banks = {},
    commandError = null,
  } = options;
  const received = [];
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      const send = (obj) => {
        const text = JSON.stringify(obj) + '\0';
        if (!fragment) return socket.write(text);
        for (const ch of text) socket.write(ch);
      };
      if (raw != null) {
        socket.write(raw);
        return;
      }
      if (engineStatus && status) {
        send({
          jsonrpc: '2.0',
          method: 'EngineStatus',
          params: {
            State: status.State,
            DesignName: status.DesignName,
            DesignCode: status.DesignCode,
            IsRedundant: status.IsRedundant,
            IsEmulator: status.IsEmulator,
          },
        });
      }
      let loggedOn = !creds;
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\0')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const msg = JSON.parse(frame);
          received.push(msg);
          const reply = (body) => send({ jsonrpc: '2.0', id: msg.id, ...body });
          if (msg.method === 'Logon') {
            const ok =
              creds && msg.params.User === creds.User && msg.params.Password === creds.Password;
            if (ok || !creds) {
              loggedOn = true;
              reply({ result: true });
            } else {
              reply({ error: { code: 10, message: 'Logon required' } });
            }
          } else if (msg.method === 'StatusGet') {
            if (!loggedOn) reply({ error: { code: 10, message: 'Logon required' } });
            else if (statusError) reply({ error: statusError });
            else if (status) reply({ result: status });
          } else if (msg.method === 'Control.Get') {
            const names = msg.params;
            const unknown = names.filter((n) => !(n in controls));
            if (unknown.length && batchErrors) {
              reply({ error: { code: 8, message: 'Unknown control' } });
            } else {
              reply({
                result: names
                  .filter((n) => n in controls)
                  .map((n) => ({ Name: n, ...controls[n] })),
              });
            }
          } else if (msg.method === 'Snapshot.Load' || msg.method === 'Control.Set') {
            if (!loggedOn) reply({ error: { code: 10, message: 'Logon required' } });
            else if (commandError) reply({ error: commandError });
            else if (msg.method === 'Control.Set') {
              if (!(msg.params.Name in controls)) {
                reply({ error: { code: 8, message: 'Unknown control' } });
              } else {
                controls[msg.params.Name] = { Value: msg.params.Value };
                reply({ result: true });
              }
            } else if (!(msg.params.Name in banks) || msg.params.Bank > banks[msg.params.Name]) {
              reply({ error: { code: -32602, message: 'Invalid params' } });
            } else {
              reply({ result: true });
            }
          } else if (msg.method === 'Component.GetComponents') {
            if (componentsError) reply({ error: componentsError });
            else {
              reply({
                result: components.map((c) => ({
                  ID: c.Name,
                  Name: c.Name,
                  Type: c.Type,
                  Properties: [],
                  Controls: null,
                  ControlSource: 2,
                })),
              });
            }
          } else if (msg.method === 'Component.Get' || msg.method === 'Component.GetControls') {
            const comp = components.find((c) => c.Name === msg.params.Name);
            if (silentDevices.includes(msg.params.Name)) return;
            if (!comp) {
              reply({ error: { code: 7, message: 'Unknown component name' } });
            } else if (msg.method === 'Component.GetControls') {
              reply({ result: { Name: comp.Name, Controls: comp.Controls || [] } });
            } else {
              const wanted = msg.params.Controls.map((c) => c.Name);
              const found = (comp.Controls || []).filter((c) => wanted.includes(c.Name));
              if (found.length < wanted.length) {
                reply({ error: { code: 8, message: 'Unknown control' } });
              } else {
                reply({ result: { Name: comp.Name, Controls: found } });
              }
            }
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        received,
        status,
        close: () =>
          new Promise((r) => {
            for (const s of sockets) s.destroy();
            server.close(r);
          }),
      });
    });
  });
}

// A bare TCP server whose connection handler is the test's; tracks sockets so
// close() can drop them and let the test process exit.
function startRaw(onConnection) {
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      onConnection(socket);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () =>
          new Promise((r) => {
            for (const s of sockets) s.destroy();
            server.close(r);
          }),
      });
    });
  });
}

async function withCore(options, fn) {
  const core = await startCore(options);
  try {
    return await fn(core);
  } finally {
    await core.close();
  }
}

function run(qsys, core, settings = {}) {
  return qsys.Run({
    Address: '127.0.0.1',
    Settings: { Port: core.port, Timeout: 1500, ...settings },
  });
}

// --- Design devices ------------------------------------------------------------
//
// One healthy component of each device category, plus two that are not devices.

function statusControl(code, string) {
  return { Name: 'status', Type: 'Text', Value: code, String: string, Position: code / 5 };
}

const DESIGN = [
  {
    Name: 'Amp-Stage-L',
    Type: 'amplifier_cxq_status',
    Controls: [statusControl(0, 'OK')],
  },
  {
    Name: 'AmpOut-Stage-L',
    Type: 'cxq_amplifier',
    Controls: [
      statusControl(0, 'OK'),
      { Name: 'channel.1.protect', Type: 'Boolean', Value: false, String: 'false' },
      { Name: 'channel.2.short', Type: 'Boolean', Value: false, String: 'false' },
      { Name: 'channel.1.gain', Type: 'Float', Value: -6, String: '-6.0dB' },
    ],
  },
  { Name: 'QIO-FOH', Type: 'lcqln_status', Controls: [statusControl(0, 'OK')] },
  { Name: 'Cam-Rear', Type: 'onvif_camera_operative', Controls: [statusControl(0, 'OK')] },
  { Name: 'USB-Lectern', Type: 'io_usb_bridge', Controls: [statusControl(0, 'OK')] },
  { Name: 'TSC-Booth', Type: 'touch_screen_status', Controls: [statusControl(0, 'OK')] },
  // Exposed, but not a device status component: never read.
  {
    Name: 'MainGain',
    Type: 'gain',
    Controls: [{ Name: 'gain', Type: 'Float', Value: 0, String: '0dB' }],
  },
  // An I/O card, not a status component: never read either.
  {
    Name: 'Flex-In',
    Type: 'io_card_flex_in_core_8flex',
    Controls: [{ Name: 'gain', Type: 'Float', Value: 0, String: '0dB' }],
  },
];

function withDesign(changes) {
  return DESIGN.map((c) => (changes[c.Name] ? { ...c, ...changes[c.Name] } : c));
}

module.exports = {
  load,
  STATUS_OK,
  startCore,
  startRaw,
  withCore,
  run,
  statusControl,
  DESIGN,
  withDesign,
};
