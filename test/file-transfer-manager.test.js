const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { duplexPair } = require('node:stream');

// Modules/FileTransferManager: who may be sent files and when, one after the other, over
// lost connections, and what the audit log says of it. The client is the shared engine
// at the other end of a stream in memory; the files are real.

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { silentLogger } = require('../test-support/remote-desktop-harness');
const { FileReceiver, FileSender, ScanSources } = require('@showtrak/protocol/file-transfer');

const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const UUID = 'client-1';
const OFFER = { Offers: [{ Purpose: 'remote-desktop', Directions: ['to-client', 'to-server'] }] };

async function until(What, Is) {
  for (let Tries = 0; Tries < 400; Tries++) {
    const Found = Is();
    if (Found) return Found;
    await new Promise((Done) => setTimeout(Done, 10));
  }
  throw new Error(`Never came: ${What}`);
}

function rig(t, { offer = OFFER, blocked = null } = {}) {
  const Work = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-'));
  const state = { audit: [], views: [], asked: [], cancelled: [], ends: [], blocked, streams: [] };
  const broadcast = new EventEmitter();
  const endpoint = {
    HandleFileUpgrade: (Token, Stream, _Head, Claim) => {
      const TransferID = Claim(Token);
      return TransferID && { TransferID, Stream };
    },
  };
  const { Manager } = loadWithMocks(dist('FileTransferManager', 'index.js'), {
    '../Logger': silentLogger([]),
    '../Broadcast': { Manager: broadcast },
    '../ClientManager': {
      Manager: {
        SetFiles: async () => [null, true],
        Get: async (ID) => (ID === UUID ? [null, { UUID, Nickname: 'FOH' }] : [null, null]),
      },
    },
    '../AuditLog/edits': { RecordAction: (Entry) => state.audit.push(Entry) },
    '../AuditLog/status': { ClientDisplayName: (Client) => Client.Nickname },
    '../Shared/audit-names': { AuditStep: async (Fn) => Fn() },
  });
  const EndpointPath = dist('FileTransferManager', 'endpoint.js');
  require.cache[EndpointPath] = { id: EndpointPath, loaded: true, exports: endpoint };
  Manager.AddPurpose('remote-desktop', {
    Label: 'With Remote Desktop',
    Block: async () => state.blocked,
  });

  // The client: one engine for every transfer, attached again when it is asked again.
  const Ends = new Map();
  const received = path.join(Work, 'received');
  const connect = (Token) => {
    const [Ours, Theirs] = duplexPair();
    let Left = state.cutAfter ?? Infinity;
    Ours.on('data', (Chunk) => {
      Left -= Chunk.length;
      if (Left <= 0) Ours.destroy();
    });
    state.streams.push(Theirs);
    Manager.HandleUpgrade(Token, Theirs, Buffer.alloc(0));
    return Ours;
  };
  const makeEnd = ({ TransferID, Direction, Sources }) => {
    const Hooks = { OnEnd: (Outcome) => state.ends.push([TransferID, Outcome]) };
    if (Direction === 'to-server') return new FileSender(ScanSources(Sources), Hooks);
    const Folder = path.join(received, TransferID);
    return new FileReceiver(
      {
        Disk: Work,
        Open: async () => (fs.mkdirSync(Folder, { recursive: true }), Folder),
        Keep: async () => {},
        Discard: async () => fs.rmSync(Folder, { recursive: true, force: true }),
      },
      Hooks
    );
  };
  const agree = (Request) => {
    if (!Ends.has(Request.TransferID)) Ends.set(Request.TransferID, makeEnd(Request));
    Ends.get(Request.TransferID).Attach(connect(Request.Token));
    return { Ok: true };
  };
  const makeSocket = (Options = {}) => {
    const Socket = {
      UUID,
      connected: true,
      Proven: true,
      Blocked: false,
      answer: agree,
      emit: (Event, ID) => state.cancelled.push([Event, ID]),
      timeout: () => ({
        emit(Event, Request, Reply) {
          state.asked.push(Request);
          setImmediate(() => Reply(null, Socket.answer(Request)));
        },
      }),
      ...Options,
    };
    return Socket;
  };
  const socket = makeSocket();
  if (offer) Manager.SetAvailability(socket, offer);
  Manager.Watch(UUID, 'window-1', (View) => state.views.push(View));
  t.after(() => {
    Manager._reset();
    for (const End of Ends.values()) End.Stop('cancelled', 'Over');
    delete require.cache[EndpointPath];
    fs.rmSync(Work, { recursive: true, force: true });
  });

  const file = (Name, Text) => {
    const File = path.join(Work, Name);
    fs.mkdirSync(path.dirname(File), { recursive: true });
    fs.writeFileSync(File, Text);
    return File;
  };
  const viewOf = (ID) => state.views.filter(({ TransferID }) => TransferID === ID).at(-1);
  const reach = (ID, State) =>
    until(`${State}: ${JSON.stringify(viewOf(ID))}`, () =>
      viewOf(ID)?.State === State ? viewOf(ID) : null
    );
  const prepare = async (...Paths) => {
    const [Err, View] = await Manager.Prepare(UUID, 'remote-desktop', Paths);
    assert.equal(Err, null);
    return View.TransferID;
  };
  const summaries = () => state.audit.map(({ Summary }) => Summary.map(({ T }) => T).join(''));
  return {
    Manager,
    Work,
    broadcast,
    connect,
    file,
    makeSocket,
    prepare,
    reach,
    received,
    socket,
    state,
    summaries,
    viewOf,
  };
}

test('a folder is counted, sent once it is confirmed, and written down', async (t) => {
  const H = rig(t);
  H.file('show/cues/one.txt', 'one');
  H.file('show/two.txt', 'two two');
  const ID = await H.prepare(path.join(H.Work, 'show'));
  const Ready = await H.reach(ID, 'ready');
  assert.deepEqual(Ready.Total, { Files: 2, Folders: 2, Bytes: 10 });
  assert.equal(Ready.Name, 'show');
  assert.equal(H.state.asked.length, 0, 'the client hears nothing before it is confirmed');
  assert.deepEqual(
    H.Manager.Watch(UUID, 'window-2', () => {}),
    [],
    'nor does another window'
  );

  assert.equal(H.Manager.Start(ID, 'reveal')[0], null);
  const Done = await H.reach(ID, 'done');
  assert.equal(Done.DoneBytes, 10);
  assert.equal(Done.Failed, 0);
  assert.equal(fs.readFileSync(path.join(H.received, ID, 'show/cues/one.txt'), 'utf8'), 'one');
  const [Asked] = H.state.asked;
  assert.match(Asked.Token, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    { ...Asked, Token: null },
    {
      TransferID: ID,
      Token: null,
      Purpose: 'remote-desktop',
      Direction: 'to-client',
      WhenDone: 'reveal',
    }
  );
  await H.Manager.CloseAll();
  assert.deepEqual(H.summaries(), ['Sending show to FOH', 'Sent show to FOH']);
  assert.deepEqual(H.state.audit[0].Details, ['Files: 2', 'Size: 1 KB', 'With Remote Desktop']);
  assert.match(H.Manager.Start(ID, 'reveal')[0], /cannot be started/, 'and not a second time');
});

test('nothing is sent to a client that does not take part, or not now', async (t) => {
  const H = rig(t, { offer: null });
  const File = H.file('a.txt', 'a');
  const why = async (ID = UUID) => (await H.Manager.Prepare(ID, 'remote-desktop', [File]))[0];
  assert.match(await why(), /Update ShowTrak Client/);
  assert.match(await why('nobody'), /not found/);

  H.Manager.SetAvailability(H.makeSocket({ Proven: false }), OFFER);
  assert.match(await why(), /Update ShowTrak Client/, 'a stranger is not believed');

  H.Manager.SetAvailability(H.socket, { Offers: [] });
  assert.match(await why(), /does not take files/);
  H.Manager.SetAvailability(H.socket, { Disabled: true, Offers: [] });
  assert.equal(await why(), 'File Management is disabled on this client.');
  H.Manager.SetAvailability(H.socket, OFFER);
  H.state.blocked = 'Not now.';
  assert.equal(await why(), 'Not now.');
  H.state.blocked = null;
  assert.equal(await why(), null);

  H.Manager.HandleDisconnect(H.makeSocket());
  assert.equal(await why(), null, 'another connection that closed');
  H.Manager.HandleDisconnect(H.socket);
  assert.match(await why(), /Update ShowTrak Client/);
});

test('a lost connection is made again, and the transfer goes on', async (t) => {
  const H = rig(t);
  const Content = Buffer.alloc(24 * 1024 * 1024, 'showtrak');
  const ID = await H.prepare(H.file('big.bin', Content));
  await H.reach(ID, 'ready');
  H.state.cutAfter = 8 * 1024 * 1024;
  const Agree = H.socket.answer;
  H.socket.answer = (Request) => {
    const Answer = Agree(Request);
    H.state.cutAfter = undefined;
    // The main connection goes as well, and says nothing of it yet.
    H.socket.connected = false;
    return Answer;
  };
  H.Manager.Start(ID, 'nothing');
  await H.reach(ID, 'resuming');
  assert.equal(H.state.asked.length, 1, 'nobody to ask');
  // The client is back, with a new main connection: it is not kept waiting.
  H.Manager.SetAvailability(H.makeSocket(), OFFER);
  await H.reach(ID, 'done');
  assert.equal(H.state.asked.length, 2);
  assert.equal(H.state.asked[1].Resume, true);
  assert.notEqual(H.state.asked[1].Token, H.state.asked[0].Token);
  assert.ok(fs.readFileSync(path.join(H.received, ID, 'big.bin')).equals(Content));
});

test('a connection that brings nothing is not made again at once', async (t) => {
  const H = rig(t);
  const ID = await H.prepare(H.file('a.txt', 'a'));
  await H.reach(ID, 'ready');
  H.state.cutAfter = 1;
  H.Manager.Start(ID, 'nothing');
  await H.reach(ID, 'resuming');
  await new Promise((Done) => setTimeout(Done, 500));
  assert.equal(H.state.asked.length, 1);
  H.state.cutAfter = undefined;
  await H.reach(ID, 'done');
  assert.equal(H.state.asked.length, 2);
});

test('a client that does not take files any more is not waited for', async (t) => {
  const H = rig(t);
  H.socket.answer = () => ({ Ok: true });
  const start = async () => {
    const ID = await H.prepare(H.file('a.txt', 'a'));
    await H.reach(ID, 'ready');
    H.Manager.Start(ID, 'reveal');
    return ID;
  };
  const [First, Second] = [await start(), await start()];
  assert.equal(H.viewOf(Second).State, 'waiting');
  H.Manager.SetAvailability(H.makeSocket(), { Offers: [] });
  assert.equal(H.viewOf(First).Code, 'refused');
  assert.equal(H.viewOf(Second).Code, 'refused');
});

test('a file saved while the question was open goes as it is now', async (t) => {
  const H = rig(t);
  const File = H.file('notes.txt', 'old');
  const ID = await H.prepare(File);
  await H.reach(ID, 'ready');
  fs.writeFileSync(File, 'newer and longer');
  const RealNow = Date.now;
  t.mock.method(Date, 'now', () => RealNow() + 60_000);
  H.Manager.Start(ID, 'nothing');
  const Done = await H.reach(ID, 'done');
  assert.deepEqual([Done.Failed, Done.Total.Bytes], [0, 16]);
  assert.equal(fs.readFileSync(path.join(H.received, ID, 'notes.txt'), 'utf8'), 'newer and longer');
});

test('what is said to have arrived is what did', async (t) => {
  const H = rig(t);
  H.file('show/a.txt', 'a');
  const File = H.file('show/b.txt', 'b');
  const ID = await H.prepare(path.join(H.Work, 'show'));
  await H.reach(ID, 'ready');
  fs.writeFileSync(File, 'saved again');
  H.Manager.Start(ID, 'nothing');
  const Done = await H.reach(ID, 'done');
  assert.deepEqual([Done.DoneFiles, Done.DoneBytes, Done.Failed], [1, 1, 1]);
  await H.Manager.CloseAll();
  assert.deepEqual(H.state.audit[1].Details, ['Files: 1', 'Size: 1 KB', 'Not transferred: 1']);
});

test('a client that refuses for good ends it, and its words are kept short', async (t) => {
  const H = rig(t);
  H.socket.answer = () => ({ Ok: false, Final: true, Error: `No\n${'x'.repeat(1000)}` });
  const ID = await H.prepare(H.file('a.txt', 'a'));
  await H.reach(ID, 'ready');
  H.Manager.Start(ID, 'reveal');
  const { Code, Error } = await H.reach(ID, 'failed');
  assert.equal(Code, 'refused');
  assert.match(Error, /^No x+$/);
  assert.equal(Error.length, 300);
});

test('one at a time, and cancelling one lets the next go', async (t) => {
  const H = rig(t);
  const Agree = H.socket.answer;
  H.socket.answer = () => ({ Ok: true }); // agrees, and does not come
  const First = await H.prepare(H.file('a.txt', 'a'));
  const Second = await H.prepare(H.file('b.txt', 'b'));
  const Third = await H.prepare(H.file('c.txt', 'c'));
  for (const ID of [First, Second, Third]) await H.reach(ID, 'ready');
  H.Manager.Start(First, 'reveal');
  H.Manager.Start(Second, 'reveal');
  assert.equal(H.viewOf(First).State, 'connecting');
  assert.equal(H.viewOf(Second).State, 'waiting');

  H.Manager.Cancel(Third);
  H.socket.answer = Agree;
  H.Manager.Cancel(First);
  assert.equal(H.viewOf(First).Code, 'cancelled');
  assert.deepEqual(H.state.cancelled, [['FileTransferCancel', First]]);
  await H.reach(Second, 'done');
  const Stale = H.connect(H.state.asked[0].Token);
  assert.equal(Stale.destroyed || H.state.streams.at(-1).destroyed, false);
  assert.deepEqual(
    fs.readdirSync(H.received).sort(),
    [Second],
    'the token of a cancelled one is worth nothing'
  );
  await H.Manager.CloseAll();
  assert.deepEqual(H.summaries().sort(), [
    'Cancelled sending a.txt to FOH',
    'Sending a.txt to FOH',
    'Sending b.txt to FOH',
    'Sent b.txt to FOH',
  ]);
});

test('files are fetched from a client the same way', async (t) => {
  const H = rig(t);
  const File = H.file('there/log.txt', 'from the client');
  const Folder = path.join(H.Work, 'here');
  const [Err, View] = await H.Manager.Fetch(UUID, 'remote-desktop', [File], {
    Disk: H.Work,
    Open: async () => (fs.mkdirSync(Folder), Folder),
    Keep: async () => {},
    Discard: async () => {},
  });
  assert.equal(Err, null);
  assert.equal(View.Name, 'log.txt');
  const Done = await H.reach(View.TransferID, 'done');
  assert.deepEqual(Done.Total, { Files: 1, Folders: 0, Bytes: 15 });
  assert.equal(fs.readFileSync(path.join(Folder, 'log.txt'), 'utf8'), 'from the client');
  assert.deepEqual(H.state.asked[0].Sources, [File]);
  await H.Manager.CloseAll();
  assert.deepEqual(H.summaries(), ['Fetching log.txt from FOH', 'Fetched log.txt from FOH']);
});

test('what ends them all: another show, the client removed, the feature switched off', async (t) => {
  const H = rig(t);
  H.socket.answer = () => ({ Ok: true });
  const start = async () => {
    const ID = await H.prepare(H.file('a.txt', 'a'));
    await H.reach(ID, 'ready');
    H.Manager.Start(ID, 'reveal');
    return ID;
  };
  for (const End of [
    () => H.broadcast.emit('ReinitializeSystem'),
    () => H.broadcast.emit('ClientDeleted', UUID),
    () => H.Manager.StopPurpose('remote-desktop', 'Off'),
  ]) {
    const ID = await start();
    H.broadcast.emit('ClientDeleted', 'client-2');
    assert.equal(H.viewOf(ID).State, 'connecting');
    End();
    assert.equal(H.viewOf(ID).Code, 'cancelled');
  }
});

test('a window that has gone is not told any more', async (t) => {
  const H = rig(t);
  let Told = 0;
  H.Manager.Watch(UUID, 'gone', () => {
    Told += 1;
    throw new Error('Sender destroyed');
  });
  const ID = await H.prepare(H.file('a.txt', 'a'));
  await H.reach(ID, 'ready');
  assert.equal(Told, 1);
  H.Manager.Unwatch('window-1');
  const Before = H.state.views.length;
  H.Manager.Cancel(ID);
  assert.equal(H.state.views.length, Before);
});

test('an empty selection, and a file that is not there, say so', async (t) => {
  const H = rig(t);
  const ID = await H.prepare(path.join(H.Work, 'missing.txt'));
  const View = await H.reach(ID, 'failed');
  assert.ok(View.Error);
  assert.equal(H.state.audit.length, 0);
});
