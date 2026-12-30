const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// What a window and a client may say about the files of that client, and the words for it.

const { loadWithMocks } = require('../test-support/load-with-mocks');
const dist = (...p) => path.join(__dirname, '..', 'dist', ...p);
const { Manager: SocketValidation } = require(dist('Modules', 'SocketValidation', 'index.js'));
const Words = require(dist('common', 'files.js'));

const UUID = '8b1f4d6e-2c3a-4f5b-9d7e-1a2b3c4d5e6f';
const Hex = '0a'.repeat(16);
const Here = path.resolve('/show/a.wav');
const Home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-home-'));
test.after(() => fs.rmSync(Home, { recursive: true, force: true }));

function load() {
  const handlers = {};
  const calls = [];
  const Chosen = { canceled: false, filePaths: ['/chosen'] };
  const Record =
    (Name, Answer) =>
    (...Args) => (calls.push([Name, ...Args]), Answer);
  const There = { Path: '/downloads/a.wav', IsFolder: false };
  const { register } = loadWithMocks(dist('main', 'registrars', 'files.js'), {
    electron: {
      app: { getPath: (Name) => path.join(Home, Name) },
      BrowserWindow: { fromWebContents: () => null },
      dialog: { showOpenDialog: async () => Chosen },
      shell: { openPath: Record('openPath'), showItemInFolder: Record('showItemInFolder') },
    },
    '../rpc': { RPC: { handle: (Channel, Fn) => (handlers[Channel] = Fn) } },
    '../../Modules/FilesManager': {
      Manager: {
        Request: Record('Request', { Ok: true, Path: '/x' }),
        Upload: Record('Upload', [null, {}]),
        Carry: Record('Carry', [null, {}]),
        Download: Record('Download', [null, {}]),
        StartJob: Record('StartJob', [null, {}]),
        CancelJob: Record('CancelJob'),
        DownloadedTo: () => There,
        Watch: Record('Watch', []),
        Unwatch: Record('Unwatch'),
      },
    },
    '../ipc/desktop-streams': {
      CreateStreamTracker: () => ({ Track: () => {} }),
      StreamKeyOf: (Sender) => `desktop:${Sender.id}`,
      StreamSenderOf: (Event) => Event?.sender ?? null,
    },
  });
  register();
  const Sender = { id: 7, sent: [], pasted: 0, isDestroyed: () => false };
  Sender.send = (...Args) => Sender.sent.push(Args);
  Sender.paste = () => (Sender.pasted += 1);
  return { handlers, calls, Chosen, There, Sender, event: { sender: Sender } };
}

test('only a window of ShowTrak Server gets at the files of a client', async () => {
  const { handlers, calls } = load();
  const Reply = await handlers['Files:Request'](null, UUID, { Op: 'places' });
  assert.equal(Reply.Ok, false);
  assert.match(Reply.Error, /only available in the ShowTrak Server window/);
  for (const Channel of ['Files:Upload', 'Files:Carry', 'Files:Download', 'Files:StartJob']) {
    const [Err, Value] = await handlers[Channel](null, UUID, [Here], '/show');
    assert.match(Err, /only available in the ShowTrak Server window/);
    assert.equal(Value, null);
  }
  assert.deepEqual(await handlers['Files:Watch'](null, UUID), []);
  for (const Channel of ['Files:CancelJob', 'Files:ShowDownload', 'Files:Paste']) {
    assert.equal(await handlers[Channel](null, `j${Hex}`), null);
  }
  assert.deepEqual(calls, []);
});

test('a request is taken for what it is, and nothing else is passed on', async () => {
  const { handlers, calls, event } = load();
  const Ask = (Request) => handlers['Files:Request'](event, UUID, Request);
  for (const Wrong of [
    null,
    { Op: 'run', Path: '/bin/sh' },
    { Op: 'list' },
    { Op: 'list', Path: '/a\0b' },
    { Op: 'list', Path: 'x'.repeat(40_000) },
    { Op: 'exists', Folder: '/', Names: [] },
    { Op: 'make', Folder: '/' },
  ]) {
    assert.equal((await Ask(Wrong)).Ok, false, JSON.stringify(Wrong)?.slice(0, 60));
  }
  assert.deepEqual(calls, []);
  await Ask({ Op: 'list', Path: 'D:\\Show', Unless: 's1', From: 5, Other: 1 });
  await Ask({ Op: 'rename', Path: '/a', Name: 'b' });
  assert.deepEqual(calls, [
    ['Request', UUID, { Op: 'list', Path: 'D:\\Show', Unless: 's1' }],
    ['Request', UUID, { Op: 'rename', Path: '/a', Name: 'b' }],
  ]);
});

test('files go up, come down, and are worked with there', async () => {
  const { handlers, calls, event, Chosen } = load();
  await handlers['Files:Upload'](event, UUID, [Here], 'D:\\Show', 'replace');
  await handlers['Files:Upload'](event, UUID, [Here], 'D:\\Show', 'whatever');
  await handlers['Files:Download'](event, UUID, ['D:\\a'], false);
  await handlers['Files:Download'](event, UUID, ['D:\\a'], true);
  Chosen.canceled = true;
  assert.deepEqual(await handlers['Files:Download'](event, UUID, ['D:\\a'], true), [null, null]);
  await handlers['Files:StartJob'](event, UUID, { Action: 'delete', Paths: ['/a'], Folder: '/b' });
  await handlers['Files:StartJob'](event, UUID, { Action: 'move', Paths: ['/a'], Folder: '/b' });
  assert.deepEqual(calls, [
    ['Upload', UUID, [Here], 'D:\\Show', 'replace'],
    ['Upload', UUID, [Here], 'D:\\Show', 'keep-both'],
    ['Download', UUID, ['D:\\a'], path.join(Home, 'downloads')],
    ['Download', UUID, ['D:\\a'], '/chosen'],
    ['StartJob', UUID, { Action: 'delete', Paths: ['/a'], Forever: false }],
    ['StartJob', UUID, { Action: 'move', Paths: ['/a'], Folder: '/b', Conflicts: 'keep-both' }],
  ]);
  // It was not there: a home folder may have none.
  assert.ok(fs.statSync(path.join(Home, 'downloads')).isDirectory());
  calls.length = 0;
  for (const Wish of [null, { Action: 'run', Paths: ['/a'] }, { Action: 'copy', Paths: ['/a'] }]) {
    assert.ok((await handlers['Files:StartJob'](event, UUID, Wish))[0]);
  }
  const Many = Array.from({ length: 10_001 }, () => '/a');
  const [Err] = await handlers['Files:StartJob'](event, UUID, { Action: 'delete', Paths: Many });
  assert.match(Err, /too much/);
  await assert.rejects(handlers['Files:CancelJob'](event, '../x'));
  assert.deepEqual(calls, []);
});

test('files go from one client to another', async () => {
  const { handlers, calls, event } = load();
  const Wish = { From: 'client-2', Paths: ['/a'], Folder: 'D:\\Show', Conflicts: 'replace' };
  await handlers['Files:Carry'](event, UUID, { ...Wish, Move: true, Other: 1 });
  await handlers['Files:Carry'](event, UUID, { ...Wish, Move: 'yes', Conflicts: 'x' });
  assert.deepEqual(calls, [
    ['Carry', UUID, { ...Wish, Move: true }],
    ['Carry', UUID, { ...Wish, Move: false, Conflicts: 'keep-both' }],
  ]);
  calls.length = 0;
  for (const Wrong of [
    null,
    { ...Wish, From: '' },
    { ...Wish, Paths: [] },
    { ...Wish, Folder: 5 },
  ]) {
    assert.ok((await handlers['Files:Carry'](event, UUID, Wrong))[0]);
  }
  assert.deepEqual(calls, []);
});

test('a download is shown where it is, and a window hears of the jobs', async () => {
  const { handlers, calls, event, There, Sender } = load();
  await handlers['Files:ShowDownload'](event, `f${Hex}`);
  There.IsFolder = true;
  await handlers['Files:ShowDownload'](event, `f${Hex}`);
  assert.deepEqual(calls, [
    ['showItemInFolder', '/downloads/a.wav'],
    ['openPath', '/downloads/a.wav'],
  ]);
  await handlers['Files:Paste'](event);
  assert.equal(Sender.pasted, 1);
  await handlers['Files:Watch'](event, UUID);
  const [, Watched, Key, Sink] = calls.at(-1);
  assert.deepEqual([Watched, Key], [UUID, 'desktop:7']);
  Sink({ JobID: 'j1' });
  assert.deepEqual(Sender.sent, [['Files:JobChanged', { JobID: 'j1' }]]);
  Sender.isDestroyed = () => true;
  assert.throws(() => Sink({}), /destroyed/);
});

test('an answer has to be one to what was asked', () => {
  const Read = SocketValidation.FileReply;
  assert.throws(() => Read({ Op: 'places' }, 'x'), /not an answer/);
  assert.deepEqual(Read({ Op: 'places' }, { Error: 'x'.repeat(900) }).Code, 'failed');
  assert.ok(Read({ Op: 'places' }, { Error: 'x'.repeat(900) }).Error.length <= 300);
  assert.deepEqual(
    Read(
      { Op: 'places' },
      {
        Ok: true,
        Platform: 'windows',
        Folders: [{ Kind: 'home', Name: 'tk', Path: 'C:\\Users\\tk' }, { Kind: 'what' }, 7],
        Drives: [
          { Kind: 'removable', Name: '', Path: 'E:\\', Total: -4, Free: 'x' },
          { Kind: 'floppy', Name: 'Old', Path: 'A:\\', Total: 9, Free: 1 },
          { Name: 'No path' },
        ],
      }
    ),
    {
      Ok: true,
      Platform: 'windows',
      Folders: [{ Kind: 'home', Name: 'tk', Path: 'C:\\Users\\tk' }],
      Drives: [
        { Kind: 'removable', Name: 'E:\\', Path: 'E:\\', Total: 0, Free: null },
        { Kind: 'fixed', Name: 'Old', Path: 'A:\\', Total: 9, Free: 1 },
      ],
    }
  );
  const Listed = Read(
    { Op: 'list', Path: '/a' },
    {
      Ok: true,
      Path: '/a',
      Stamp: 's1',
      Entries: [
        ['a', 'f', 1, 2, ''],
        ['b', 'z', 1, 2, ''],
        'c',
        ['', 'f', 1, 2, ''],
        ['d', 'd', 0, 0],
      ],
      Next: -1,
      Writable: 'yes',
    }
  );
  assert.deepEqual(Listed.Entries, [['a', 'f', 1, 2, '']]);
  assert.deepEqual(
    [Listed.Separator, Listed.Next, Listed.Writable, Listed.Free],
    ['/', null, false, null]
  );
  assert.throws(() => Read({ Op: 'list', Path: '/a' }, { Ok: true }), /path is missing/);
  assert.deepEqual(
    Read({ Op: 'exists', Folder: '/', Names: ['a'] }, { Ok: true, Names: ['a', 7] }),
    {
      Ok: true,
      Names: ['a'],
    }
  );
});

test('what a client says of a job is counted and cut short', () => {
  assert.throws(() => SocketValidation.FileJobProgress({}), /not a job/);
  const View = SocketValidation.FileJobProgress({
    JobID: 'j1',
    State: 'exploded',
    Total: 'x',
    DoneBytes: -5,
    NotBinned: ['/a', 7],
    Error: 'ignored while it runs',
  });
  assert.deepEqual(
    [View.State, View.Total.Files, View.DoneBytes, View.Error],
    ['running', 0, 0, null]
  );
  assert.deepEqual(View.NotBinned, ['/a']);
  assert.deepEqual(SocketValidation.FileJobStartResult(null).Ok, false);
  assert.deepEqual(SocketValidation.FileJobStartResult({ Ok: true, More: 1 }), { Ok: true });
});

test('there are words for every reason, and for what is worked with', () => {
  const Blocks = [
    [null, false, 'feature-disabled'],
    [{ Integrated: true, Online: true }, true, 'client-too-old'],
    [{ Online: false, Files: { Available: true, Reason: null } }, true, 'offline'],
    [{ Online: true }, true, 'client-too-old'],
    [{ Online: true, Files: { Available: false, Reason: null } }, true, 'unsupported'],
    [
      { Online: true, Files: { Available: false, Reason: 'client-disabled' } },
      true,
      'client-disabled',
    ],
    [{ Online: true, Files: { Available: true, Reason: null } }, true, null],
  ];
  for (const [Client, On, Why] of Blocks) assert.equal(Words.GetFilesBlock(Client, On), Why);
  assert.match(Words.DescribeFilesBlock('client-disabled'), /under Access/);
  assert.equal(
    Words.DescribeFilesBlock('of-a-later-client'),
    Words.DescribeFilesBlock('unsupported')
  );
  assert.deepEqual(['C:\\Show\\a.wav', '/show/b/', 'C:\\', '/'].map(Words.NameOf), [
    'a.wav',
    'b',
    'C:',
    '/',
  ]);
  assert.equal(Words.DescribeItems(null, 1200), '1,200 items');
});
