// A fake 7thSense Delta external-control port and DeltaMonitor web API for the
// 7thsense-delta monitoring method tests, with the helpers that load and run
// the method. Shared by test/monitoring-methods-7thsense-delta*.test.js.
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

function load() {
  return loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', '7thsense-delta.js'),
    {}
  );
}

const BANNER_LINES = [
  'ApplicationName Deltaserver.exe',
  'Welcome to the 7thSense Delta Telnet interface, Help[CR] for commands',
  'SERVER: ServerNode1',
  'READY',
];

const STATUS_FIELDS = {
  'SERVER  ': 'ServerNode1 (Leader)',
  'FILE   ': 'Main Show.xml',
  'MODE   ': 'Stopped',
  CURRENTFRAME: '2646',
  FRAMERATE: '30.0',
  'LICENCE ': 'Permanent',
  MOVIEDRIVES: 'C E',
  OTHERDRIVE: 'C',
  GRAPHICS: '1920 X 1080 60 HZ',
  'SMPTE ': 'OFF',
  AUDIOLEVEL: '100',
  VIDEOLEVEL: '100',
};

function statusBlock(fields, { eol = '\r\n', blank = true, terminator = 'OK' } = {}) {
  return (
    Object.entries(fields)
      .map(([k, v]) => `${k}: ${v}${eol}`)
      .join('') +
    (blank ? eol : '') +
    `${terminator}${eol}`
  );
}

// A fake Delta external-control port. Speaks first with the banner, then
// answers STATUS (terminated by CR, as the docs specify). Every byte received
// is recorded so tests can prove the probe only ever sends STATUS.
function startDelta(opts = {}) {
  const {
    banner = BANNER_LINES.join('\r\n') + '\r\n',
    preBanner = null, // raw Buffer written before the banner (telnet IAC bytes)
    fields = STATUS_FIELDS,
    reply = null, // raw reply string, or a function returning one
    eol = '\r\n',
    blank = true,
    fragment = false,
    silent = false,
    closeImmediately = false,
  } = opts;
  const received = [];
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      if (closeImmediately) {
        socket.destroy();
        return;
      }
      const send = (data) => {
        if (!fragment) {
          socket.write(data);
          return;
        }
        // Dribble the reply out in 3-byte chunks to exercise reassembly.
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        let i = 0;
        const step = () => {
          if (i >= buf.length || socket.destroyed) return;
          socket.write(buf.subarray(i, i + 3));
          i += 3;
          setImmediate(step);
        };
        step();
      };
      if (silent) {
        socket.on('data', (chunk) => received.push(chunk.toString('latin1')));
        return;
      }
      if (preBanner) send(preBanner);
      if (banner != null) send(banner);
      let buf = '';
      socket.on('data', (chunk) => {
        received.push(chunk.toString('latin1'));
        buf += chunk.toString('latin1');
        let idx;
        while ((idx = buf.indexOf('\r')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line.toUpperCase() === 'STATUS') {
            const text =
              typeof reply === 'function'
                ? reply()
                : reply != null
                  ? reply
                  : statusBlock(fields, { eol, blank });
            send(text);
          } else if (line) {
            send(`BAD${eol}`);
          }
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

// A fake DeltaMonitor web API.
function startMonitor({ status = 200, body = { GPUS: [{ GPU_Id: 0, Temperature: 50 }] } } = {}) {
  const requests = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.url !== '/api/deltamonitor/server/gputemp' || status === 404) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections();
            server.close(r);
          }),
      });
    });
  });
}

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function runAgainst(serverOpts, settings = {}, target = {}) {
  const m = load();
  m._internal.ResetState();
  const server = await startDelta(serverOpts);
  try {
    const result = await m.Run({
      Address: '127.0.0.1',
      Settings: { Port: server.port, Timeout: 2000, ...settings },
      ...target,
    });
    return { m, result, received: server.received };
  } finally {
    await server.close();
  }
}

module.exports = {
  load,
  BANNER_LINES,
  STATUS_FIELDS,
  statusBlock,
  startDelta,
  startMonitor,
  freePort,
  runAgainst,
};
