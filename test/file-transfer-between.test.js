const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { duplexPair } = require('node:stream');

// Modules/FileTransferManager: files from one client to another. Both clients are the
// shared engine at the other end of a stream in memory; this server stands between them.

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { silentLogger } = require('../test-support/remote-desktop-harness');
const {
  FileReceiver,
  FileSender,
  FolderPlace,
  ScanSources,
} = require('@showtrak/protocol/file-transfer');

const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const OFFER = { Offers: [{ Purpose: 'files', Directions: ['to-client', 'to-server'] }] };
const NAMES = { a: 'FOH', b: 'Lighting', c: 'Video' };

async function until(What, Is) {
  for (let Tries = 0; Tries < 500; Tries++) {
    const Found = Is();
    if (Found) return Found;
    await new Promise((Done) => setTimeout(Done, 10));
  }
  throw new Error(`Never came: ${What}`);
}

function rig(t) {
  const Work = fs.mkdtempSync(path.join(os.tmpdir(), 'ftb-'));
  const state = { audit: [], views: {}, asked: [], cancelled: [], ended: [], blocked: {} };
  const broadcast = new EventEmitter();
  const { Manager } = loadWithMocks(dist('FileTransferManager', 'index.js'), {
    '../Logger': silentLogger([]),
    '../Broadcast': { Manager: broadcast },
    '../ClientManager': {
      Manager: {
        SetFiles: async () => [null, true],
        Get: async (ID) => [null, NAMES[ID] ? { UUID: ID, Nickname: NAMES[ID] } : null],
      },
    },
    '../AuditLog/edits': { RecordAction: (Entry) => state.audit.push(Entry) },
    '../AuditLog/status': { ClientDisplayName: (Client) => Client.Nickname },
    '../Shared/audit-names': { AuditStep: async (Fn) => Fn() },
  });
  const EndpointPath = dist('FileTransferManager', 'endpoint.js');
  require.cache[EndpointPath] = {
    id: EndpointPath,
    loaded: true,
    exports: {
      HandleFileUpgrade: (Token, Stream, _Head, Claim) => {
        const For = Claim(Token);
        return For && { For, Stream };
      },
    },
  };
  Manager.AddPurpose('files', {
    Label: 'With Files',
    Block: async ({ UUID }) => state.blocked[UUID] ?? null,
  });

  /** A client: its folder, and one engine for every transfer it takes part in. */
  const client = (UUID) => {
    const Folder = path.join(Work, UUID);
    fs.mkdirSync(Folder);
    const Ends = new Map();
    const It = { UUID, Folder, Ends, streams: [], answer: null, slow: 0 };
    const makeEnd = ({ Direction, Sources, Folder: Into, Conflicts }) => {
      const Hooks = { OnEnd: (Outcome) => state.ended.push([UUID, Outcome]) };
      return Direction === 'to-server'
        ? new FileSender(ScanSources(Sources), Hooks)
        : new FileReceiver(FolderPlace('Test', Into, Conflicts), Hooks);
    };
    const agree = (Request) => {
      if (state.isOver) return { Ok: false, Error: 'The test is over', Final: true };
      if (!Ends.has(Request.TransferID)) Ends.set(Request.TransferID, makeEnd(Request));
      const [Ours, Theirs] = duplexPair();
      if (It.slow) {
        const Write = Ours._write;
        Ours._write = (...Args) => setTimeout(() => Write.apply(Ours, Args), It.slow);
      }
      It.streams.push(Ours);
      Ends.get(Request.TransferID).Attach(Ours);
      Manager.HandleUpgrade(Request.Token, Theirs, Buffer.alloc(0));
      return { Ok: true };
    };
    It.agree = agree;
    It.socket = {
      UUID,
      connected: true,
      Proven: true,
      Blocked: false,
      emit: (Event, ID) => {
        state.cancelled.push([UUID, Event]);
        Ends.get(ID)?.Stop('cancelled', 'Cancelled');
      },
      timeout: () => ({
        emit(Event, Request, Reply) {
          state.asked.push([UUID, Request]);
          setImmediate(() => Reply(null, (It.answer ?? agree)(Request)));
        },
      }),
    };
    It.file = (Name, Content) => {
      const File = path.join(Folder, Name);
      fs.mkdirSync(path.dirname(File), { recursive: true });
      fs.writeFileSync(File, Content);
      return File;
    };
    It.read = (Name) => fs.readFileSync(path.join(Folder, Name), 'utf8');
    It.view = (ID) => (state.views[UUID] ?? []).filter((View) => View.TransferID === ID).at(-1);
    It.reach = (ID, State) =>
      until(`${State} on ${UUID}`, () => (It.view(ID)?.State === State ? It.view(ID) : null));
    Manager.SetAvailability(It.socket, OFFER);
    Manager.Watch(`window-${UUID}`, (View) => {
      if (![View.UUID, View.Between?.From.UUID].includes(UUID)) return;
      (state.views[UUID] ??= []).push(View);
    });
    return It;
  };
  const [a, b, c] = ['a', 'b', 'c'].map(client);
  t.after(() => {
    state.isOver = true;
    Manager._reset();
    for (const { Ends } of [a, b, c]) for (const End of Ends.values()) End.Stop('cancelled', '');
    delete require.cache[EndpointPath];
    fs.rmSync(Work, { recursive: true, force: true });
  });
  const carry = async (From, To, Paths, { Move = false, Conflicts = 'keep-both' } = {}) => {
    const came = [];
    const [Err, View] = await Manager.Carry(
      { From: From.UUID, To: To.UUID, Purpose: 'files', Paths, Move },
      { Folder: To.Folder, Conflicts },
      (Said) => came.push(Said)
    );
    return { Err, ID: View?.TransferID, came };
  };
  const summaries = () => state.audit.map(({ Summary }) => Summary.map(({ T }) => T).join(''));
  return { Manager, broadcast, state, a, b, c, carry, summaries };
}

test('a folder goes from one client to another, and both are told', async (t) => {
  const { Manager, state, a, b, c, carry, summaries } = rig(t);
  a.file('show/cues/one.txt', 'one');
  a.file('show/two.txt', 'two two');
  const { ID, came } = await carry(a, b, [path.join(a.Folder, 'show')]);
  const Done = await b.reach(ID, 'done');
  assert.equal(b.read('show/cues/one.txt'), 'one');
  assert.equal(b.read('show/two.txt'), 'two two');
  assert.equal(a.read('show/two.txt'), 'two two');
  assert.deepEqual(Done.Total, { Files: 2, Folders: 2, Bytes: 10 });
  assert.deepEqual([Done.Name, Done.DoneBytes, Done.Failed], ['show', 10, 0]);
  assert.deepEqual(Done.Between, {
    From: { UUID: 'a', Name: 'FOH' },
    To: { UUID: 'b', Name: 'Lighting' },
    Move: false,
  });
  assert.equal(a.view(ID).State, 'done', 'the window of the other one hears of it too');
  assert.equal(c.view(ID), undefined);
  assert.deepEqual(
    came.map(({ State }) => State),
    ['done']
  );
  const Asked = Object.fromEntries(state.asked);
  assert.equal(Asked.a.Direction, 'to-server');
  assert.deepEqual(Asked.a.Sources, [path.join(a.Folder, 'show')]);
  assert.equal(Asked.a.Folder, undefined, 'one is not told where it goes on the other');
  assert.equal(Asked.b.Direction, 'to-client');
  assert.equal(Asked.b.Folder, b.Folder);
  assert.equal(Asked.b.Sources, undefined);
  assert.notEqual(Asked.a.Token, Asked.b.Token);
  await Manager.CloseAll();
  assert.deepEqual(summaries(), [
    'Copying show from FOH to Lighting',
    'Copied show from FOH to Lighting',
  ]);
  const Two = [a.file('one.txt', '1'), a.file('two.txt', '2')];
  await b.reach((await carry(a, b, Two)).ID, 'done');
  await Manager.CloseAll();
  assert.deepEqual(summaries().slice(2), [
    'Copying files from FOH to Lighting',
    'Copied 2 files from FOH to Lighting',
  ]);
});

test('either client may lose its connection, and it goes on', async (t) => {
  const { state, a, b, carry } = rig(t);
  a.slow = 3;
  const Content = Buffer.alloc(30 * 1024 * 1024, 'showtrak');
  const File = a.file('big.bin', Content);
  let Cuts = 0;
  for (const Victim of [a, b]) {
    Victim.answer = (Request) => {
      const Said = Victim.agree(Request);
      if (Cuts < 2) {
        const Stream = Victim.streams.at(-1);
        const Cut = (Victim === a) === (Cuts === 0);
        if (Cut) {
          Cuts += 1;
          setTimeout(() => Stream.destroy(), 30);
        }
      }
      return Said;
    };
  }
  const { ID } = await carry(a, b, [File]);
  await b.reach(ID, 'done');
  assert.ok(fs.readFileSync(path.join(b.Folder, 'big.bin')).equals(Content));
  const Resumed = state.asked.filter(([, { Resume }]) => Resume).map(([UUID]) => UUID);
  assert.deepEqual([...new Set(Resumed)].sort(), ['a', 'b'], 'both are asked again');
});

test('the one that is there waits for the other', async (t) => {
  const { Manager, state, a, b, carry } = rig(t);
  b.answer = () => {
    b.socket.connected = false;
    return { Ok: false, Error: 'Later' };
  };
  const { ID } = await carry(a, b, [a.file('x.txt', 'x')]);
  await until('one of them', () => a.streams.length === 1);
  assert.equal(b.view(ID).State, 'connecting');
  b.answer = null;
  b.socket.connected = true;
  Manager.SetAvailability(b.socket, OFFER);
  await b.reach(ID, 'done');
  assert.deepEqual(
    state.asked.map(([UUID]) => UUID),
    ['b', 'a', 'b']
  );
});

test('one at a time with each client, in the order they were asked for', async (t) => {
  const { state, a, b, c, carry } = rig(t);
  const Files = [a, b, c].map((Each) => Each.file(`${Each.UUID}.txt`, Each.UUID));
  const Begun = [];
  for (const Each of [a, b, c]) {
    Each.answer = (Request) => {
      Begun.push(Request.TransferID);
      return Each.agree(Request);
    };
  }
  const One = await carry(a, b, [Files[0]]);
  const Two = await carry(b, c, [Files[1]]);
  const Three = await carry(c, a, [Files[2]]);
  assert.equal(b.view(Two.ID).State, 'waiting');
  assert.equal(c.view(Three.ID).State, 'waiting');
  await a.reach(Three.ID, 'done');
  assert.deepEqual([...new Set(Begun)], [One.ID, Two.ID, Three.ID]);
  assert.equal(a.read('c.txt'), 'c');
  assert.equal(c.read('b.txt'), 'b');
  assert.equal(state.cancelled.length, 0);
});

test('cancelled, it is over on both, and nothing of it stays', async (t) => {
  const { Manager, state, a, b, carry, summaries } = rig(t);
  a.slow = 25;
  const File = a.file('big.bin', Buffer.alloc(30 * 1024 * 1024));
  const { ID, came } = await carry(a, b, [File], { Move: true });
  await b.reach(ID, 'running');
  Manager.Cancel(ID);
  assert.equal((await b.reach(ID, 'failed')).Code, 'cancelled');
  await until('both ends', () => state.ended.length === 2);
  assert.deepEqual(state.cancelled.map(([UUID]) => UUID).sort(), ['a', 'b']);
  await until('an empty folder', () => fs.readdirSync(b.Folder).length === 0);
  assert.equal(came[0].State, 'failed');
  await Manager.CloseAll();
  assert.deepEqual(summaries(), [
    'Moving big.bin from FOH to Lighting',
    'Cancelled moving big.bin from FOH to Lighting',
  ]);
});

test('what one of them says ends it for both', async (t) => {
  const { state, a, b, carry } = rig(t);
  b.answer = () => ({ Ok: false, Error: 'No permission to write there', Final: true });
  const { ID } = await carry(a, b, [a.file('x.txt', 'x')]);
  const Failed = await b.reach(ID, 'failed');
  assert.deepEqual([Failed.Code, Failed.Error], ['refused', 'No permission to write there']);
  assert.deepEqual(fs.readdirSync(b.Folder), []);
  b.answer = null;
  const Gone = await carry(a, b, [path.join(a.Folder, 'nothing here')]);
  await until('an end', () => ['done', 'failed'].includes(b.view(Gone.ID)?.State));
  assert.equal(b.view(Gone.ID).DoneFiles, 0);
  assert.ok(state.ended.length >= 1);
});

test('both have to allow it, and it is said which one does not', async (t) => {
  const { Manager, broadcast, state, a, b, carry } = rig(t);
  const File = a.file('x.txt', 'x');
  state.blocked = { b: 'This client is offline.' };
  assert.equal((await carry(a, b, [File])).Err, 'This client is offline.');
  state.blocked = { a: 'This client is offline.' };
  assert.equal((await carry(a, b, [File])).Err, 'FOH: This client is offline.');
  state.blocked = {};
  Manager.SetAvailability(a.socket, {
    Offers: [{ Purpose: 'files', Directions: ['to-client'] }],
  });
  assert.match((await carry(a, b, [File])).Err, /^FOH: This client does not take files/);
  Manager.SetAvailability(a.socket, OFFER);
  assert.match((await carry({ UUID: 'z' }, b, [File])).Err, /was removed/);
  assert.equal(state.asked.length, 0);

  b.answer = () => ({ Ok: false, Error: 'Later' });
  const { ID } = await carry(a, b, [File]);
  Manager.SetAvailability(a.socket, { Disabled: true, Offers: [] });
  assert.equal((await b.reach(ID, 'failed')).Code, 'refused', 'switched off on the one it is from');
  Manager.SetAvailability(a.socket, OFFER);
  const Next = await carry(a, b, [File]);
  broadcast.emit('ClientDeleted', 'a');
  assert.equal((await b.reach(Next.ID, 'failed')).Error, 'The client was removed');
});
