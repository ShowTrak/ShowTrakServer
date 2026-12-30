const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { Server: SocketServer } = require('socket.io');

// The stream endpoint against real sockets: one port with plain HTTP, TLS and
// Socket.IO on it, as Modules/Server sets it up.

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { silentLogger } = require('../test-support/remote-desktop-harness');

const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const { AttachSecureListener } = require(dist('SecureTransport', 'listener.js'));
const { CreateServerCertificate } = require(dist('SecureTransport', 'certificate.js'));
const { CreateTokenStore } = require(dist('SecureTransport', 'stream-tokens.js'));

const Identity = CreateServerCertificate();
const Logged = [];
const { CreateStreamEndpoint } = loadWithMocks(dist('RemoteDesktopManager', 'endpoint.js'), {
  '../Logger': silentLogger(Logged),
});

async function serve(t) {
  let Now = Date.now();
  const Tokens = CreateTokenStore(() => Now);
  const Attached = [];
  const Endpoint = CreateStreamEndpoint({
    Claim: Tokens.Claim,
    Attach: (SessionID, Connection) => {
      const Entry = { SessionID, Connection, errors: [], messages: [] };
      Connection.on('error', (Err) => Entry.errors.push(Err.message));
      Connection.on('message', (Data, IsBinary) => Entry.messages.push([Data, IsBinary]));
      Attached.push(Entry);
    },
  });
  const Server = http.createServer();
  AttachSecureListener(Server, { GetCredentials: () => Identity });
  const Io = new SocketServer(Server);
  Server.on('upgrade', (Request, Socket, Head) => {
    if (Request.url.split('?', 1)[0] === '/remote-desktop/stream') {
      Endpoint.Handle(Request, Socket, Head);
    }
  });
  await new Promise((Done) => Server.listen(0, '127.0.0.1', Done));
  const Clients = [];
  t.after(async () => {
    for (const Client of Clients) Client.terminate();
    for (const { Connection } of Attached) Connection.terminate();
    await Io.close();
  });
  const Port = Server.address().port;
  /** As a client's picture source connects. Resolves to the socket or the HTTP status. */
  const connect = ({ token, scheme = 'wss', headers, url = '/remote-desktop/stream' } = {}) =>
    new Promise((Resolve) => {
      const Client = new WebSocket(`${scheme}://127.0.0.1:${Port}${url}`, {
        ca: [Identity.Certificate],
        checkServerIdentity: () => undefined,
        headers: headers || (token ? { Authorization: `Bearer ${token}` } : {}),
      });
      Clients.push(Client);
      Client.on('error', () => {});
      Client.once('open', () => Resolve(Client));
      Client.once('unexpected-response', (_Request, Response) => {
        Response.resume();
        Resolve(Response.statusCode);
      });
    });
  return { Tokens, Attached, Port, connect, later: (Ms) => (Now += Ms) };
}

test('a client with a token gets its connection, once, and keeps it', async (t) => {
  const H = await serve(t);
  const Token = H.Tokens.Issue('r1');
  const Client = await H.connect({ token: Token });
  assert.ok(Client instanceof WebSocket);
  assert.equal(H.Attached.length, 1);
  const [{ SessionID, Connection, messages }] = H.Attached;
  assert.equal(SessionID, 'r1');
  assert.equal(Client.extensions, '', 'no compression, though the client offered it');
  assert.equal(await H.connect({ token: Token }), 401, 'the token is spent');
  assert.equal(H.Attached.length, 1);

  // Socket.IO closes upgrades it does not know after a second. Not this one.
  await new Promise((Done) => setTimeout(Done, 1300));
  assert.equal(Client.readyState, WebSocket.OPEN);
  Client.send(Buffer.from([1, 2, 3]));
  Client.send('{"type":"x"}');
  await new Promise((Done) => setTimeout(Done, 50));
  assert.deepEqual(
    messages.map(([Data, IsBinary]) => [Buffer.isBuffer(Data), IsBinary]),
    [
      [true, true],
      [true, false],
    ]
  );
  Connection.send('back');
  assert.equal(String((await once(Client, 'message'))[0]), 'back');
});

test('without a token that is waited for, there is no connection', async (t) => {
  const H = await serve(t);
  const Waiting = H.Tokens.Issue('r1');
  assert.equal(await H.connect(), 401);
  for (const Authorization of [
    'Bearer ',
    `Bearer ${'0'.repeat(64)}`,
    `Basic ${Waiting}`,
    `bearer ${Waiting}`,
    `Bearer ${Waiting} `.repeat(2),
    `Bearer ${Waiting.toUpperCase()}x`,
    'x'.repeat(8000),
  ]) {
    assert.equal(await H.connect({ headers: { Authorization } }), 401, Authorization.slice(0, 20));
  }
  // Not in the address either, where it would end up in somebody's log.
  assert.equal(await H.connect({ url: `/remote-desktop/stream?token=${Waiting}` }), 401);
  assert.equal(H.Attached.length, 0);
  // None of that spent the real one; time does.
  H.later(20_000);
  assert.equal(await H.connect({ token: Waiting }), 401);
  assert.ok(!Logged.join('\n').includes(Waiting), 'and it is not in the log');
});

test('a plain connection is refused, token or not, and does not spend it', async (t) => {
  const H = await serve(t);
  const Token = H.Tokens.Issue('r1');
  assert.equal(await H.connect({ token: Token, scheme: 'ws' }), 400);
  assert.ok((await H.connect({ token: Token })) instanceof WebSocket);
});

test('a request that is no WebSocket handshake is turned away without spending the token', async (t) => {
  const H = await serve(t);
  const Token = H.Tokens.Issue('r1');
  const tls = require('node:tls');
  const Socket = tls.connect({
    port: H.Port,
    host: '127.0.0.1',
    ca: [Identity.Certificate],
    checkServerIdentity: () => undefined,
  });
  Socket.write(
    'GET /remote-desktop/stream HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n' +
      `Authorization: Bearer ${Token}\r\n\r\n`
  );
  const [Answer] = await once(Socket, 'data');
  assert.match(String(Answer), /^HTTP\/1\.1 4\d\d /);
  Socket.destroy();
  assert.ok((await H.connect({ token: Token })) instanceof WebSocket);
});

test('somebody who hangs up at once does the server no harm', async (t) => {
  const H = await serve(t);
  for (let Index = 0; Index < 20; Index++) {
    const Socket = net.connect(H.Port, '127.0.0.1');
    Socket.on('error', () => {});
    await once(Socket, 'connect');
    Socket.write(
      'GET /remote-desktop/stream HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    );
    Socket.resetAndDestroy();
  }
  assert.ok((await H.connect({ token: H.Tokens.Issue('r1') })) instanceof WebSocket);
});

test('a message larger than any frame ends the connection before it is held in full', async (t) => {
  const H = await serve(t);
  const Client = await H.connect({ token: H.Tokens.Issue('r1') });
  Client.send(Buffer.alloc(8 * 1024 * 1024 + 17));
  const [Code] = await once(Client, 'close');
  assert.equal(Code, 1009);
  assert.match(H.Attached[0].errors[0], /Max payload size exceeded/);
  assert.equal(H.Attached[0].messages.length, 0);
});

test('Socket.IO goes on as before beside it, and other upgrades are still its to refuse', async (t) => {
  const H = await serve(t);
  // A Socket.IO client, spelled out: its handshake, then joining the main namespace.
  const Client = await H.connect({ url: '/socket.io/?EIO=4&transport=websocket' });
  assert.ok(Client instanceof WebSocket);
  assert.match(String((await once(Client, 'message'))[0]), /^0\{"sid":/);
  Client.send('40');
  assert.match(String((await once(Client, 'message'))[0]), /^40\{"sid":/);
  assert.ok((await H.connect({ token: H.Tokens.Issue('r1') })) instanceof WebSocket);
  assert.equal(Client.readyState, WebSocket.OPEN);
  const Stray = net.connect(H.Port, '127.0.0.1');
  Stray.on('error', () => {});
  Stray.write(
    'GET /remote-desktop/other HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
  );
  await once(Stray, 'close');
  assert.equal(H.Attached.length, 1);
});
