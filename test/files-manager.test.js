const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

// Modules/FilesManager: asking a client about its files, listings that come in several
// messages, and what is done there: how far it is, what the audit log says of it, and what
// ends it.

const { loadWithMocks } = require('../test-support/load-with-mocks');
const { silentLogger } = require('../test-support/remote-desktop-harness');
const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const UUID = 'client-1';
const settle = () => new Promise((Done) => setImmediate(Done));

function rig(t, { client = {}, answer = () => ({ Ok: true }) } = {}) {
  const state = {
    asked: [],
    said: [],
    audit: [],
    views: [],
    stopped: [],
    carried: [],
    enabled: true,
  };
  const broadcast = new EventEmitter();
  const Client = {
    UUID,
    Nickname: 'FOH',
    Online: true,
    Files: { Available: true, Reason: null },
    ...client,
  };
  state.answer = answer;
  state.socket = {
    UUID,
    Proven: true,
    emit: (...Args) => state.said.push(Args),
    timeout: () => ({
      emit(Event, Request, Reply) {
        state.asked.push([Event, Request]);
        const Said = state.answer(Request, Event);
        if (Said instanceof Error) setImmediate(() => Reply(Said));
        else setImmediate(() => Reply(null, Said));
      },
    }),
  };
  const { Manager } = loadWithMocks(dist('FilesManager', 'index.js'), {
    '../Logger': silentLogger([]),
    '../Broadcast': { Manager: broadcast },
    '../ClientManager': { Manager: { Get: async () => [null, Client] } },
    '../FileTransferManager': {
      Manager: {
        SocketForFiles: () => state.socket,
        StopPurpose: (...Args) => state.stopped.push(Args),
        Carry: async (...Args) => (state.carried.push(Args), [null, { TransferID: 'f1' }]),
      },
    },
    '../SettingsManager': { Manager: { GetValue: async () => state.enabled } },
    '../AuditLog/edits': { RecordAction: (Entry) => state.audit.push(Entry) },
    '../Shared/audit-names': { AuditStep: async (Fn) => Fn() },
  });
  t.after(() => Manager._reset());
  Manager.Watch(UUID, 'window-1', (View) => state.views.push(View));
  const says = () => state.audit.map(({ Summary }) => Summary.map((Part) => Part.T).join(''));
  return { Manager, Client, broadcast, state, says };
}

test('a client that cannot be looked through is not asked, and the reason is said', async (t) => {
  for (const [Client, Why] of [
    [{ Online: false }, /offline/],
    [{ Files: null }, /needs ShowTrak Client/],
    [{ Files: { Available: false, Reason: 'client-disabled' } }, /off on this client/],
    [{ Files: { Available: false, Reason: 'unencrypted' } }, /Encryption/],
  ]) {
    const { Manager, state } = rig(t, { client: Client });
    const Reply = await Manager.Request(UUID, { Op: 'places' });
    assert.equal(Reply.Ok, false);
    assert.match(Reply.Error, Why);
    assert.match((await Manager.StartJob(UUID, { Action: 'delete', Paths: ['/a'] }))[0], Why);
    assert.deepEqual(state.asked, []);
  }
  const { Manager, state } = rig(t);
  state.enabled = false;
  assert.match((await Manager.Request(UUID, { Op: 'places' })).Error, /switched off/);
  state.enabled = true;
  state.socket = null;
  assert.match((await Manager.Request(UUID, { Op: 'places' })).Error, /not connected/);
});

const entry = (Name) => [Name, 'f', 1, 2, ''];
const page = (Names, Next, Stamp = 's1') => ({
  Ok: true,
  Path: '/show',
  Separator: '/',
  Stamp,
  Entries: Names.map(entry),
  Next,
  Writable: true,
  Free: 5,
});

test('a long listing arrives in pieces and is handed on whole', async (t) => {
  const Pages = { 0: page(['a', 'b'], 2), 2: page(['c'], 3), 3: page(['d'], null) };
  const { Manager, state } = rig(t, { answer: ({ From = 0 }) => Pages[From] });
  const Reply = await Manager.Request(UUID, { Op: 'list', Path: '/show' });
  assert.deepEqual(
    Reply.Entries.map(([Name]) => Name),
    ['a', 'b', 'c', 'd']
  );
  assert.equal(Reply.Next, null);
  assert.deepEqual(state.asked[1][1], { Op: 'list', Path: '/show', Unless: 's1', From: 2 });
});

test('a folder that changes while it is fetched is fetched again, and then given up on', async (t) => {
  let Tries = 0;
  const { Manager, state } = rig(t, {
    answer: ({ From }) => {
      if (From)
        return Tries < 2 ? { Ok: false, Code: 'failed', Error: 'It changed' } : page(['z'], null);
      Tries += 1;
      return page([`a${Tries}`], 1);
    },
  });
  const Reply = await Manager.Request(UUID, { Op: 'list', Path: '/show' });
  assert.deepEqual(
    Reply.Entries.map(([Name]) => Name),
    ['a2', 'z']
  );
  state.answer = ({ From }) =>
    From ? { Ok: false, Code: 'failed', Error: 'It changed' } : page(['a'], 1);
  assert.equal((await Manager.Request(UUID, { Op: 'list', Path: '/show' })).Error, 'It changed');
  // One that never gets any further ends all the same.
  state.answer = () => page(['a'], 1);
  assert.equal((await Manager.Request(UUID, { Op: 'list', Path: '/show' })).Entries.length, 2);
});

test('no answer, and nonsense, are said and not thrown', async (t) => {
  const { Manager, state } = rig(t, { answer: () => new Error('timeout') });
  assert.match((await Manager.Request(UUID, { Op: 'places' })).Error, /did not answer/);
  state.answer = () => 'what';
  assert.equal((await Manager.Request(UUID, { Op: 'places' })).Ok, false);
});

test('what is changed or opened goes into the audit log, and looking does not', async (t) => {
  const { Manager, says } = rig(t, {
    answer: ({ Op }) => (Op === 'list' ? page([], null) : { Ok: true, Path: '/show/New' }),
  });
  await Manager.Request(UUID, { Op: 'list', Path: '/show' });
  await Manager.Request(UUID, { Op: 'show', Path: '/show/New' });
  await Manager.Request(UUID, { Op: 'make', Folder: '/show', Name: 'New' });
  await Manager.Request(UUID, { Op: 'rename', Path: '/show/Old', Name: 'New' });
  await Manager.Request(UUID, { Op: 'open', Path: '/show/New' });
  await settle();
  assert.deepEqual(says(), [
    'Created the folder New on FOH',
    'Renamed Old to New on FOH',
    'Opened New on FOH',
  ]);
});

const COPY = { Action: 'copy', Paths: ['/a/one.wav'], Folder: '/b', Conflicts: 'keep-both' };

test('a job is followed until it is over, by its own client only', async (t) => {
  const { Manager, state, says } = rig(t);
  const [Err, View] = await Manager.StartJob(UUID, COPY);
  assert.equal(Err, null);
  assert.deepEqual([View.Name, View.Count, View.State], ['one.wav', 1, 'running']);
  assert.equal(state.asked[0][1].JobID, View.JobID);
  const Progress = { ...View, DoneBytes: 5 };
  Manager.HandleProgress({ UUID: 'client-2', Proven: true }, Progress);
  Manager.HandleProgress({ UUID, Proven: false }, Progress);
  Manager.HandleProgress({ UUID, Proven: true }, { ...Progress, JobID: 'other' });
  assert.equal(state.views.length, 0);
  Manager.HandleProgress(state.socket, Progress);
  Manager.HandleProgress(state.socket, { ...Progress, State: 'done', DoneFiles: 1 });
  Manager.HandleProgress(state.socket, Progress);
  assert.deepEqual(
    state.views.map(({ State }) => State),
    ['running', 'done']
  );
  await Manager.CloseAll();
  assert.deepEqual(says(), ['Copied one.wav on FOH']);
  assert.equal(
    Manager.Watch(UUID, 'window-2', () => {}).length,
    1,
    'a window opened later sees it'
  );
});

test('a job the client refuses, or says nothing about, was never there', async (t) => {
  const { Manager, state } = rig(t, {
    answer: () => ({ Ok: false, Code: 'denied', Error: 'Not allowed' }),
  });
  assert.equal((await Manager.StartJob(UUID, COPY))[0], 'Not allowed');
  state.answer = () => new Error('timeout');
  assert.match((await Manager.StartJob(UUID, COPY))[0], /did not answer/);
  assert.deepEqual(
    Manager.Watch(UUID, 'window-2', () => {}),
    []
  );
});

test('cancelling is asked of the client, which says when it has', async (t) => {
  const { Manager, state, says } = rig(t);
  const [, View] = await Manager.StartJob(UUID, COPY);
  Manager.CancelJob(View.JobID);
  assert.deepEqual(state.said, [['FileJobCancel', View.JobID]]);
  assert.equal(state.views.length, 0);
  Manager.HandleProgress(state.socket, {
    ...View,
    State: 'failed',
    Cancelled: true,
    Error: 'It was cancelled',
  });
  await Manager.CloseAll();
  assert.deepEqual(says(), ['Cancelled copying one.wav on FOH']);
  const [, Second] = await Manager.StartJob(UUID, COPY);
  state.socket = null;
  Manager.CancelJob(Second.JobID);
  assert.equal(state.views.at(-1).Error, 'The client is offline');
});

test('a client that is away for a while says how it went when it is back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Manager, state, broadcast } = rig(t);
  const [, View] = await Manager.StartJob(UUID, COPY);
  broadcast.emit('ClientFilesOffer', UUID, false);
  t.mock.timers.tick(60_000);
  broadcast.emit('ClientFilesOffer', UUID, true);
  Manager.HandleProgress(state.socket, { ...View, DoneBytes: 9 });
  t.mock.timers.tick(60_000);
  assert.equal(state.views.at(-1).State, 'running');
  // Started again meanwhile, it knows nothing of it.
  broadcast.emit('ClientFilesOffer', UUID, true);
  t.mock.timers.tick(5000);
  assert.equal(state.views.at(-1).Error, 'ShowTrak Client was restarted');
  await Manager.StartJob(UUID, COPY);
  broadcast.emit('ClientFilesOffer', UUID, false);
  t.mock.timers.tick(10 * 60_000);
  assert.equal(state.views.at(-1).Error, 'The client did not come back');
});

test('another show, a client removed and the feature switched off end them all', async (t) => {
  const { Manager, state, broadcast } = rig(t);
  const Ends = [
    ['ReinitializeSystem', 'Another show was opened'],
    ['ClientDeleted', 'The client was removed'],
    ['FilesSettingChanged', 'File Management was switched off'],
  ];
  for (const [Event, Why] of Ends) {
    state.enabled = true;
    const [, View] = await Manager.StartJob(UUID, COPY);
    if (Event === 'FilesSettingChanged') {
      broadcast.emit(Event);
      await settle();
      assert.deepEqual(state.stopped, [], 'nothing ends when it is switched on');
      state.enabled = false;
    }
    broadcast.emit(Event, UUID);
    await settle();
    assert.equal(state.views.at(-1).Error, Why);
    assert.deepEqual(state.said.at(-1), ['FileJobCancel', View.JobID]);
  }
  assert.deepEqual(state.stopped, [['files', 'File Management was switched off']]);
});

test('what was moved to another client goes to the bin of the first, once all of it is there', async (t) => {
  const { Manager, broadcast, state } = rig(t);
  const Notices = [];
  broadcast.on('Notify', (Text, Kind) => Notices.push([Text, Kind]));
  const Wish = { From: UUID, Paths: ['/show/a.wav'], Folder: 'D:\\', Conflicts: 'replace' };
  const carry = async (Move, View, Paths = Wish.Paths) => {
    state.asked.length = 0;
    assert.equal((await Manager.Carry('client-2', { ...Wish, Paths, Move }))[0], null);
    const [Request, Target, Then] = state.carried.pop();
    assert.deepEqual(Request, {
      From: UUID,
      To: 'client-2',
      Purpose: 'files',
      Paths,
      Move,
    });
    assert.deepEqual(Target, { Folder: 'D:\\', Conflicts: 'replace' });
    Then({ State: 'done', Failed: 0, Between: { From: { UUID, Name: 'FOH' } }, ...View });
    await settle();
    await settle();
    return state.asked.map(([, Asked]) => Asked);
  };
  assert.deepEqual(await carry(false, {}), [], 'a copy leaves them where they are');
  assert.deepEqual(await carry(true, { Failed: 1 }), [], 'one of them is not there');
  assert.deepEqual(await carry(true, { State: 'failed' }), []);
  const [Job] = await carry(true, {});
  assert.deepEqual(
    { ...Job, JobID: null },
    { Action: 'delete', Paths: ['/show/a.wav'], JobID: null }
  );
  const Over = { State: 'done', DoneBytes: 1, DoneFiles: 1, Failed: 0, Problems: [], Error: null };
  Manager.HandleProgress(state.socket, { ...Over, JobID: Job.JobID });
  assert.deepEqual(Notices, []);

  // What the bin does not take is deleted for good, and nothing else is.
  const Paths = ['/show/a.wav', '/show/b.wav', '/show/c.wav'];
  const second = async (First, Second = {}) => {
    const [Job] = await carry(true, {}, Paths);
    state.asked.length = 0;
    Manager.HandleProgress(state.socket, { ...Over, JobID: Job.JobID, ...First });
    await settle();
    await settle();
    const Next = state.asked[0]?.[1];
    if (Next) Manager.HandleProgress(state.socket, { ...Over, JobID: Next.JobID, ...Second });
    return Next && { ...Next, JobID: null };
  };
  const Forever = { Action: 'delete', Paths: ['/show/b.wav'], Forever: true, JobID: null };
  assert.deepEqual(await second({ NotBinned: ['/show/b.wav'] }), Forever);
  assert.deepEqual(Notices, []);

  // What is still there after that is for somebody to know.
  await second({ NotBinned: ['/show/b.wav'] }, { Failed: 1 });
  assert.equal(Notices.pop()[0], 'b.wav was copied, but is still on FOH.');
  await second({ NotBinned: ['/show/b.wav'], Failed: 1 }, { Failed: 1 });
  assert.equal(Notices.pop()[0], '2 items were copied, but are still on FOH.');
  await second({ NotBinned: ['/show/b.wav'], Failed: 1 });
  assert.equal(Notices.pop()[0], '1 item was copied, but is still on FOH.');
  assert.equal(await second({ State: 'failed', Error: 'It was cancelled' }), undefined);
  assert.equal(Notices.pop()[0], '3 items were copied, but are still on FOH.');
  state.answer = () => ({ Ok: false, Code: 'failed', Error: 'No' });
  await carry(true, {});
  assert.deepEqual(Notices, [['a.wav was copied, but is still on FOH.', 'error']]);
  assert.match((await Manager.Carry(UUID, { ...Wish, Move: true }))[0], /on this client/);
});
