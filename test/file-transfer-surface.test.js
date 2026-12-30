const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// What a window and a client may say about file transfers, and the words for it.

const { loadWithMocks } = require('../test-support/load-with-mocks');
const dist = (...p) => path.join(__dirname, '..', 'dist', ...p);
const { Manager: SocketValidation } = require(dist('Modules', 'SocketValidation', 'index.js'));
const Words = require(dist('common', 'file-transfer.js'));

const UUID = '8b1f4d6e-2c3a-4f5b-9d7e-1a2b3c4d5e6f';
const ID = `f${'0a'.repeat(16)}`;
const Here = path.resolve('/show/a.wav');

function load() {
  const handlers = {};
  const calls = [];
  const Record =
    (Name, Answer) =>
    (...Args) => (calls.push([Name, ...Args]), Answer);
  const Tracked = [];
  const { register } = loadWithMocks(dist('main', 'registrars', 'file-transfer.js'), {
    '../rpc': { RPC: { handle: (Channel, Fn) => (handlers[Channel] = Fn) } },
    '../../Modules/FileTransferManager/purposes': { AddPurposes: Record('AddPurposes') },
    '../../Modules/FileTransferManager': {
      Manager: {
        Prepare: async (...Args) => (calls.push(['Prepare', ...Args]), [null, { TransferID: ID }]),
        Start: Record('Start', [null, { TransferID: ID }]),
        Cancel: Record('Cancel'),
        Watch: Record('Watch', []),
        Unwatch: Record('Unwatch'),
      },
    },
    '../ipc/desktop-streams': {
      CreateStreamTracker: () => ({ Track: (Sender) => Tracked.push(Sender) }),
      StreamKeyOf: (Sender) => `desktop:${Sender.id}`,
      StreamSenderOf: (Event) => Event?.sender ?? null,
    },
  });
  register();
  calls.length = 0;
  return { handlers, calls, Tracked };
}

test('only a window of ShowTrak Server can send files', async () => {
  const { handlers, calls } = load();
  for (const Channel of ['FileTransfer:Prepare', 'FileTransfer:Start']) {
    const [Err, Value] = await handlers[Channel](null, UUID, 'remote-desktop', [Here]);
    assert.match(Err, /only be sent from the ShowTrak Server window/);
    assert.equal(Value, null);
  }
  assert.equal(await handlers['FileTransfer:Cancel'](null, ID), null);
  assert.deepEqual(await handlers['FileTransfer:Watch'](null, UUID), []);
  assert.deepEqual(calls, []);
});

test('what a window says is checked, and passed on', async () => {
  const { handlers, calls, Tracked } = load();
  const Sender = { id: 7, sent: [], isDestroyed: () => false };
  Sender.send = (...Args) => Sender.sent.push(Args);
  const event = { sender: Sender };
  for (const Paths of [[], null, ['a.wav'], [`${Here}\0`], [7]]) {
    const [Err] = await handlers['FileTransfer:Prepare'](event, UUID, 'remote-desktop', Paths);
    assert.match(Err, /Only files and folders/);
  }
  assert.ok((await handlers['FileTransfer:Prepare'](event, UUID, 'backup', [Here]))[0]);
  assert.ok((await handlers['FileTransfer:Start'](event, ID, 'print'))[0]);
  assert.ok((await handlers['FileTransfer:Start'](event, '../x', 'open'))[0]);
  assert.deepEqual(calls, []);

  await handlers['FileTransfer:Prepare'](event, UUID, 'remote-desktop', [Here]);
  await handlers['FileTransfer:Start'](event, ID, 'reveal');
  await handlers['FileTransfer:Cancel'](event, ID);
  await handlers['FileTransfer:Watch'](event, UUID);
  assert.deepEqual(calls.slice(0, 3), [
    ['Prepare', UUID, 'remote-desktop', [Here]],
    ['Start', ID, 'reveal'],
    ['Cancel', ID],
  ]);
  const [, Watched, Owner, Sink] = calls[3];
  assert.deepEqual([Watched, Owner, Tracked], [UUID, 'desktop:7', [Sender]]);
  Sink({ TransferID: ID });
  assert.deepEqual(Sender.sent, [['FileTransfer:Changed', { TransferID: ID }]]);
  Sender.isDestroyed = () => true;
  assert.throws(() => Sink({}), /destroyed/);
});

test('of what a client offers, only what this server knows is kept', () => {
  const Read = SocketValidation.FileTransferAvailability;
  assert.deepEqual(
    Read({
      Offers: [
        { Purpose: 'backup', Directions: ['to-server'] },
        { Purpose: 'remote-desktop', Directions: ['sideways', 'to-client'], More: 1 },
      ],
    }),
    { Offers: [{ Purpose: 'remote-desktop', Directions: ['to-client'] }] }
  );
  assert.deepEqual(Read({ Disabled: true }), { Disabled: true, Offers: [] });
  assert.deepEqual(Read({ Disabled: 'no', Offers: [] }), { Offers: [] });
  for (const Odd of [{}, { Offers: 'all' }, { Offers: [null, { Purpose: 'remote-desktop' }] }]) {
    assert.deepEqual(Read(Odd), { Offers: [] });
  }
  assert.throws(() => Read(null));
});

test('what a client says came of it is counted and cut short, never trusted', () => {
  assert.deepEqual(SocketValidation.FileTransferStartResult({ Ok: true, More: 1 }), { Ok: true });
  assert.deepEqual(SocketValidation.FileTransferStartResult('yes'), {
    Ok: false,
    Error: 'The client refused.',
    Final: false,
  });
  const Said = SocketValidation.FileTransferResult({
    Files: -1,
    Folders: 1.5,
    Bytes: '9',
    Failed: 3,
    Problems: [{ Path: 'a\nb', Error: 7 }, 'x', ...Array(50).fill({})],
  });
  assert.deepEqual([Said.Files, Said.Folders, Said.Bytes, Said.Failed], [0, 0, 0, 3]);
  assert.deepEqual(Said.Problems[0], { Path: 'a b', Error: 'It could not be transferred' });
  assert.equal(Said.Problems.length, 19);
  assert.equal(SocketValidation.FileTransferEnd('odd', null).Code, 'failed');
});

test('sizes, names and the time left in words', () => {
  const { FormatFileSize, DescribeTransfer, DescribeTimeLeft } = Words;
  assert.deepEqual([0, 5, 1536, 1024 ** 2 * 999.9, 1024 ** 5].map(FormatFileSize), [
    '0 KB',
    '1 KB',
    '1.5 KB',
    '1 GB',
    '1024 TB',
  ]);
  const Name = (Files, Folders, One = null) =>
    DescribeTransfer({ Name: One, Total: { Files, Folders } });
  assert.deepEqual(
    [Name(1, 0, 'a.wav'), Name(1, 0), Name(1200, 3), Name(0, 2)],
    ['a.wav', '1 file', '1,200 files', '2 folders']
  );
  assert.deepEqual(
    [0, 1, 59, 90, 2 * 3600, 4 * 86400].map((Seconds) => DescribeTimeLeft(Seconds * 10, 10)),
    ['1 s left', '1 s left', '59 s left', '2 min left', '2 h left', '4 days left']
  );
  assert.equal(DescribeTimeLeft(10, 0), null);
});
