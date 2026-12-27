const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const path = require('node:path');

const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', 'SecureTransport', ...p);
const { AttachSecureListener, IsEncryptedSocket } = require(dist('listener.js'));
const { CreateServerCertificate } = require(dist('certificate.js'));

// One port answering both plain HTTP and TLS, against real sockets: the whole
// point of the listener is what it does with the first byte of a connection.

async function startServer(t, options = {}) {
  const Identity = CreateServerCertificate();
  const Server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/plain');
    res.end(`${IsEncryptedSocket(req.socket) ? 'tls' : 'plain'} ${req.url}`);
  });
  let Asked = 0;
  AttachSecureListener(Server, {
    GetCredentials: () => {
      Asked += 1;
      if (options.failCredentials) throw new Error('no key');
      return Identity;
    },
    ...(options.FirstByteTimeoutMs ? { FirstByteTimeoutMs: options.FirstByteTimeoutMs } : {}),
    ...(options.OnAbandoned ? { OnAbandoned: options.OnAbandoned } : {}),
  });
  await new Promise((resolve) => Server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    Server.closeAllConnections();
    Server.close();
  });
  return { Server, Identity, Port: Server.address().port, asked: () => Asked };
}

function get(Module, options) {
  return new Promise((resolve, reject) => {
    const Request = Module.get({ host: '127.0.0.1', agent: false, ...options }, (Response) => {
      let Body = '';
      Response.setEncoding('utf8');
      Response.on('data', (Chunk) => (Body += Chunk));
      Response.on('end', () => resolve({ Status: Response.statusCode, Body }));
    });
    Request.on('error', reject);
  });
}

// What a ShowTrak Client does: trust exactly this certificate, ignore the host name.
const pinned = (Certificate) => ({
  ca: [Certificate],
  rejectUnauthorized: true,
  checkServerIdentity: () => undefined,
});

test('plain HTTP is answered as before', async (t) => {
  const { Port, asked } = await startServer(t);
  const Reply = await get(http, { port: Port, path: '/hello' });
  assert.deepEqual(Reply, { Status: 200, Body: 'plain /hello' });
  assert.equal(asked(), 0, 'a server only ever spoken to in plain HTTP never loads its key');
});

test('TLS is answered on the same port, by the same handler', async (t) => {
  const { Port, Identity, asked } = await startServer(t);
  const Reply = await get(https, { port: Port, path: '/hello', ...pinned(Identity.Certificate) });
  assert.deepEqual(Reply, { Status: 200, Body: 'tls /hello' });
  // And plain still works afterwards, on the same listener.
  assert.equal((await get(http, { port: Port, path: '/again' })).Body, 'plain /again');
  await get(https, { port: Port, path: '/twice', ...pinned(Identity.Certificate) });
  assert.equal(asked(), 1, 'the certificate is loaded once');
});

test('a client that trusts a different certificate does not get through', async (t) => {
  const { Port } = await startServer(t);
  const Other = CreateServerCertificate();
  await assert.rejects(get(https, { port: Port, path: '/', ...pinned(Other.Certificate) }));
  // Nor does one with no pin at all: nothing vouches for a self-signed certificate.
  await assert.rejects(get(https, { port: Port, path: '/' }));
});

// What a client that pinned another server's certificate looks like from here,
// in each TLS version it might speak.
function hangUpOn(Port, Certificate, Version) {
  return new Promise((resolve) => {
    const Socket = tls.connect({
      host: '127.0.0.1',
      port: Port,
      minVersion: Version,
      maxVersion: Version,
      ...pinned(Certificate),
    });
    Socket.on('secureConnect', () => resolve('connected'));
    Socket.on('error', (Err) => resolve(Err.code));
  });
}

async function waitFor(check, what) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('a client that hangs up on the certificate is reported, in TLS 1.3 and 1.2', async (t) => {
  const Abandoned = [];
  const { Port } = await startServer(t, { OnAbandoned: (Address) => Abandoned.push(Address) });
  const Other = CreateServerCertificate();
  for (const [Index, Version] of ['TLSv1.3', 'TLSv1.2'].entries()) {
    assert.notEqual(await hangUpOn(Port, Other.Certificate, Version), 'connected');
    await waitFor(() => Abandoned.length === Index + 1, `${Version} to be reported`);
  }
  assert.deepEqual(Abandoned, ['127.0.0.1', '127.0.0.1']);
});

test('a peer that hangs up during the handshake does not leave its socket open here', async (t) => {
  const { Port, Server } = await startServer(t);
  const Other = CreateServerCertificate();
  const open = () =>
    new Promise((resolve) => Server.getConnections((_Err, Count) => resolve(Count)));
  for (const Version of ['TLSv1.3', 'TLSv1.2', 'TLSv1.3']) {
    await hangUpOn(Port, Other.Certificate, Version);
  }
  let Left = await open();
  for (let i = 0; i < 200 && Left > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    Left = await open();
  }
  assert.equal(Left, 0);
});

test('a connection that carried a request is not reported, and neither is plain HTTP', async (t) => {
  const Abandoned = [];
  const { Port, Identity, Server } = await startServer(t, {
    OnAbandoned: (Address) => Abandoned.push(Address),
  });
  await get(https, { port: Port, path: '/hello', ...pinned(Identity.Certificate) });
  await get(http, { port: Port, path: '/hello' });
  // A plain connection that comes and goes without a word is not TLS at all.
  await new Promise((resolve) => {
    const Socket = net.connect(Port, '127.0.0.1', () => Socket.end());
    Socket.on('close', resolve);
  });
  Server.closeAllConnections();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(Abandoned, []);
});

test("a listener that throws when told is not the connection's problem", async (t) => {
  let Told = 0;
  const { Port, Identity } = await startServer(t, {
    OnAbandoned: () => {
      Told += 1;
      throw new Error('nobody home');
    },
  });
  const Other = CreateServerCertificate();
  await hangUpOn(Port, Other.Certificate, 'TLSv1.3');
  await waitFor(() => Told === 1, 'the listener to be told');
  const Reply = await get(https, { port: Port, path: '/after', ...pinned(Identity.Certificate) });
  assert.equal(Reply.Body, 'tls /after');
});

test('TLS 1.3 is negotiated, and nothing below 1.2 is accepted', async (t) => {
  const { Port, Identity } = await startServer(t);
  const connect = (extra) =>
    new Promise((resolve, reject) => {
      const Socket = tls.connect({
        host: '127.0.0.1',
        port: Port,
        ...pinned(Identity.Certificate),
        ...extra,
      });
      Socket.once('secureConnect', () => {
        const Protocol = Socket.getProtocol();
        Socket.destroy();
        resolve(Protocol);
      });
      Socket.once('error', reject);
    });
  assert.equal(await connect({}), 'TLSv1.3');
  assert.equal(await connect({ maxVersion: 'TLSv1.2' }), 'TLSv1.2');
  await assert.rejects(connect({ minVersion: 'TLSv1', maxVersion: 'TLSv1.1' }));
});

test('a request split across packets is still read whole', async (t) => {
  const { Port } = await startServer(t);
  const Reply = await new Promise((resolve, reject) => {
    const Socket = net.connect(Port, '127.0.0.1');
    let Data = '';
    Socket.setEncoding('utf8');
    Socket.on('data', (Chunk) => (Data += Chunk));
    Socket.on('end', () => resolve(Data));
    Socket.on('error', reject);
    // The first byte alone, then the rest: the byte that was peeked must be
    // handed on, not swallowed.
    Socket.write('G');
    setTimeout(
      () => Socket.write('ET /split HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'),
      30
    );
  });
  assert.match(Reply, /^HTTP\/1\.1 200 /);
  assert.match(Reply, /plain \/split$/);
});

test('a connection that never sends anything is dropped', async (t) => {
  const { Port } = await startServer(t, { FirstByteTimeoutMs: 80 });
  const Closed = await new Promise((resolve) => {
    const Socket = net.connect(Port, '127.0.0.1');
    const Started = Date.now();
    Socket.on('close', () => resolve(Date.now() - Started));
    Socket.on('error', () => {});
  });
  assert.ok(Closed >= 60 && Closed < 2000, `closed after ${Closed} ms`);
});

test('a peer that connects and leaves without a byte causes no error', async (t) => {
  const { Port } = await startServer(t);
  await new Promise((resolve) => {
    const Socket = net.connect(Port, '127.0.0.1', () => Socket.end());
    Socket.on('close', resolve);
  });
  // The listener is still healthy.
  assert.equal((await get(http, { port: Port, path: '/ok' })).Body, 'plain /ok');
});

test('while the key cannot be loaded, TLS is refused and plain HTTP carries on', async (t) => {
  const Options = { failCredentials: true };
  const { Port, Identity } = await startServer(t, Options);
  await assert.rejects(get(https, { port: Port, path: '/', ...pinned(Identity.Certificate) }));
  await assert.rejects(get(https, { port: Port, path: '/', ...pinned(Identity.Certificate) }));
  assert.equal((await get(http, { port: Port, path: '/still' })).Body, 'plain /still');

  // The file was only held for a moment: encrypted clients get in again without
  // the server being restarted.
  Options.failCredentials = false;
  const Reply = await get(https, { port: Port, path: '/back', ...pinned(Identity.Certificate) });
  assert.equal(Reply.Body, 'tls /back');
});

test('Socket.IO answers over both, and can tell which a connection is', async (t) => {
  const { Server: IoServer } = require('socket.io');
  const { Server, Port, Identity } = await startServer(t);
  const Io = new IoServer(Server);
  t.after(() => Io.close());
  const Seen = [];
  Io.engine.on('connection', (Raw) => Seen.push(IsEncryptedSocket(Raw.request.socket)));

  // The opening request of a Socket.IO connection (Engine.IO long-polling
  // handshake). The client package itself is not a dependency of the server;
  // real clients over both transports are covered by the cross-repo e2e run.
  const Handshake = '/socket.io/?EIO=4&transport=polling';
  const Plain = await get(http, { port: Port, path: Handshake });
  assert.equal(Plain.Status, 200);
  assert.match(Plain.Body, /^0\{"sid":/);

  const Secure = await get(https, {
    port: Port,
    path: Handshake,
    ...pinned(Identity.Certificate),
  });
  assert.equal(Secure.Status, 200);
  assert.match(Secure.Body, /^0\{"sid":/);

  assert.deepEqual(Seen, [false, true]);
});

test('a handshake that never finishes is dropped at the time limit, not only reported', async (t) => {
  const Real = tls.createServer;
  t.mock.method(tls, 'createServer', (Options, ...Rest) =>
    Real.call(tls, { ...Options, handshakeTimeout: 200 }, ...Rest)
  );
  const { Server, Port } = await startServer(t);
  const Peer = net.connect(Port, '127.0.0.1');
  t.after(() => Peer.destroy());
  Peer.on('error', () => {});
  Peer.resume();
  const Closed = new Promise((resolve) => Peer.once('close', () => resolve('closed')));
  Peer.write(Buffer.from([0x16, 3, 1, 0x10, 0, 1, 0, 0x0f, 0xfc, 3, 3]));
  const Limit = new Promise((resolve) => setTimeout(resolve, 2000, 'still open'));
  assert.equal(await Promise.race([Closed, Limit]), 'closed');
  const Open = await new Promise((resolve) =>
    Server.getConnections((_Err, Count) => resolve(Count))
  );
  assert.equal(Open, 0);
});
