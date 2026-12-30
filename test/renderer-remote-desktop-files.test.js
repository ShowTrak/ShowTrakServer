const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/UI/js/app/lib/remote-desktop-files.ts: files dropped on the viewer and the
// card that asks; and transfer-bar.ts, which says how far it is there and in the Files
// tab. The page is a stand-in that knows only the parts the modules name.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const Files = require('../dist-test/UI/js/app/lib/remote-desktop-files.js');
const Bar = require('../dist-test/UI/js/app/lib/transfer-bar.js');
const { PageActivities } = require('../dist-test/UI/js/app/lib/activities.js');

const MB = 1024 * 1024;
const FOH = { UUID: 'client-1', Nickname: 'FOH' };

let Count = 0;
const view = (State, More = {}) => ({
  TransferID: `f${++Count}`,
  UUID: 'client-1',
  Purpose: 'remote-desktop',
  Direction: 'to-client',
  State,
  Name: 'show.wav',
  Total: { Files: 1, Folders: 0, Bytes: 100 * MB },
  DoneBytes: 0,
  DoneFiles: 0,
  BytesPerSecond: 0,
  Failed: 0,
  Problems: [],
  Code: null,
  Error: null,
  ...More,
});

class Part extends EventTarget {
  constructor(Page, Classes = []) {
    super();
    const Has = new Set(Classes);
    Object.assign(this, { Page, Has, dataset: {}, style: {}, textContent: '', title: '' });
    this.classList = {
      add: (Name) => Has.add(Name),
      remove: (Name) => Has.delete(Name),
      toggle: (Name, On) => (On ? Has.add(Name) : Has.delete(Name)),
    };
  }
  set className(Names) {
    for (const Name of Names.split(' ')) this.Has.add(Name);
  }
  set innerHTML(Html) {
    this.Own = this.Page.make(Html);
  }
  insertAdjacentHTML(_Where, Html) {
    this.Page.make(Html);
  }
  setAttribute() {}
  after() {}
  contains(Other) {
    return !!Other && Other !== 'elsewhere';
  }
  querySelector() {
    return new Part(this.Page);
  }
  querySelectorAll() {
    return this.Page.Root === this ? [...this.Page.Parts.values()] : (this.Own ?? []);
  }
  focus() {
    this.Page.activeElement = this;
  }
  get isShown() {
    return !this.Has.has('d-none');
  }
}

async function rig(t, { prepared, there = [], paths = (File) => File.path } = {}) {
  const Saved = {
    document: globalThis.document,
    window: globalThis.window,
    ResizeObserver: globalThis.ResizeObserver,
  };
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Page = { Parts: new Map(), activeElement: null };
  Page.make = (Html) => {
    const All = [];
    for (const [Tag, Name] of Html.matchAll(/<[^>]*data-rdf="([^"]+)"[^>]*>/g)) {
      const Made = new Part(Page, Tag.includes('d-none') ? ['d-none'] : []);
      Made.dataset.rdf = Name;
      Page.Parts.set(Name, Made);
      All.push(Made);
    }
    return All;
  };
  Page.createElement = () => {
    const Made = new Part(Page);
    Page.Bar ??= Made;
    return Made;
  };
  Page.Root = new Part(Page);
  globalThis.document = Page;
  const Calls = [];
  const Said = [];
  let Tell;
  let TellJob;
  let Next = prepared;
  globalThis.window = {
    API: {
      PathOfDroppedFile: paths,
      OnFileTransferChanged: (Fn) => ((Tell = Fn), () => Calls.push(['Unsubscribed'])),
      OnFileJobChanged: (Fn) => ((TellJob = Fn), () => Calls.push(['Unsubscribed'])),
      GetFileTransfers: async () => there,
      GetFileJobs: async () => [],
      CancelFileJob: async (...Args) => void Calls.push(['CancelJob', ...Args]),
      ShowDownload: async (...Args) => void Calls.push(['Show', ...Args]),
      PrepareFileTransfer: async (...Args) => (Calls.push(['Prepare', ...Args]), Next),
      StartFileTransfer: async (...Args) => (Calls.push(['Start', ...Args]), [null, {}]),
      CancelFileTransfer: async (...Args) => void Calls.push(['Cancel', ...Args]),
    },
  };
  const Stop = new AbortController();
  const Viewer = new Files.RemoteDesktopFiles(
    Page.Root,
    new Part(Page),
    { Say: (Text) => Said.push(Text), OnClosed: () => Calls.push(['Closed']) },
    Stop.signal
  );
  t.after(() => {
    Stop.abort();
    Object.assign(globalThis, Saved);
  });
  const settle = async () => {
    for (let Turn = 0; Turn < 8; Turn++) await Promise.resolve();
  };
  Viewer.SetClient(FOH);
  await settle();
  const part = (Name) => Page.Parts.get(Name);
  const drag = async (Type, { types = ['Files'], files = [], relatedTarget = null } = {}) => {
    const Made = Object.assign(new Event(Type, { cancelable: true }), { relatedTarget });
    Made.dataTransfer = { types, files };
    Page.Root.dispatchEvent(Made);
    await settle();
    return Made;
  };
  const press = async (Name) => {
    part(Name).dispatchEvent(new Event('click'));
    await settle();
  };
  return {
    Bar: Page.Bar,
    Calls,
    Said,
    Stop,
    Viewer,
    drag,
    drop: (...Names) => drag('drop', { files: Names.map((Name) => ({ path: Name })) }),
    part,
    prepares: (Result) => (Next = Result),
    press,
    settle,
    tell: (View) => Tell(View),
    tellJob: (View) => TellJob(View),
  };
}

test('files over the picture are offered to be sent, anything else is left alone', async (t) => {
  const H = await rig(t);
  const Text = await H.drag('dragover', { types: ['text/plain'] });
  assert.equal(Text.defaultPrevented, false);
  assert.equal(H.part('drop').isShown, false);
  const Over = await H.drag('dragover');
  assert.equal(Over.defaultPrevented, true);
  assert.equal(Over.dataTransfer.dropEffect, 'copy');
  assert.equal(H.part('drop-text').textContent, 'Send to FOH');
  assert.equal(H.part('drop').isShown, true);
  await H.drag('dragleave', { relatedTarget: H.part('card') });
  assert.equal(H.part('drop').isShown, true, 'only onto another part of the viewer');
  await H.drag('dragleave', { relatedTarget: 'elsewhere' });
  assert.equal(H.part('drop').isShown, false);
});

test('nothing is sent before it was counted and confirmed', async (t) => {
  const Counting = view('counting', { Total: { Files: 0, Folders: 0, Bytes: 0 } });
  const H = await rig(t, { prepared: [null, Counting] });
  await H.drop('/a/show.wav');
  assert.deepEqual(H.Calls, [['Prepare', 'client-1', 'remote-desktop', ['/a/show.wav']]]);
  assert.equal(H.part('title').textContent, 'Send show.wav to FOH?');
  assert.equal(H.part('detail').textContent, 'Counting...');
  assert.equal(H.part('yes').disabled, true);
  H.tell({ ...Counting, State: 'ready', Total: { Files: 1, Folders: 0, Bytes: 100 * MB } });
  assert.equal(H.part('detail').textContent, '100 MB');
  assert.equal(H.part('yes').disabled, false);
  assert.equal(H.Bar.isShown, false, 'the bar waits until it is sent');
  await H.press('yes');
  assert.deepEqual(H.Calls.slice(1), [['Closed'], ['Start', Counting.TransferID, 'reveal']]);
  assert.equal(H.part('card').isShown, false);
});

test('a card that is dismissed, replaced or closed with its viewer forgets the files', async (t) => {
  const [First, Second, Third] = [view('ready'), view('ready'), view('ready')];
  const H = await rig(t, { prepared: [null, First] });
  await H.drop('/a');
  H.prepares([null, Second]);
  await H.drop('/b');
  await H.press('no');
  H.prepares([null, Third]);
  await H.drop('/c');
  H.Stop.abort();
  const Cancelled = H.Calls.filter(([Name]) => Name === 'Cancel').map(([, ID]) => ID);
  assert.deepEqual(
    Cancelled,
    [First, Second, Third].map(({ TransferID }) => TransferID)
  );
  assert.equal(H.Calls.filter(([Name]) => Name === 'Start').length, 0);
  assert.equal(H.Calls.filter(([Name]) => Name === 'Unsubscribed').length, 2);
});

test('why something cannot be sent is said', async (t) => {
  const H = await rig(t, { prepared: ['This client does not take files.', null] });
  await H.drop('/a');
  assert.equal(H.part('card').isShown, false);
  await H.drag('drop', { files: [{ path: '' }] });
  const Gone = view('counting');
  H.prepares([null, Gone]);
  await H.drop('/b');
  H.tell({ ...Gone, State: 'failed', Error: 'It is not there' });
  assert.equal(H.part('card').isShown, false);
  assert.equal(H.Bar.isShown, false);
  // It may even be over before the viewer hears which one it is.
  const Early = view('failed', { Error: 'Nor is that' });
  H.tell(Early);
  H.prepares([null, { ...Early, State: 'counting', Error: null }]);
  await H.drop('/c');
  assert.equal(H.part('card').isShown, false);
  assert.equal(H.Bar.isShown, false);
  assert.deepEqual(H.Said, [
    'This client does not take files.',
    'Only files and folders can be sent.',
    'It is not there',
    'Nor is that',
  ]);
});

test('the bar follows a transfer from any window, and goes when it is done', async (t) => {
  const Running = view('running', { DoneBytes: 25 * MB, BytesPerSecond: 25 * MB });
  const Waiting = view('waiting', { Name: 'next.wav' });
  const H = await rig(t, { there: [Running, Waiting] });
  assert.equal(H.Bar.isShown, true);
  assert.equal(H.part('name').title, 'Sending show.wav, 1 more waiting');
  assert.equal(H.part('tail').textContent, ', 1 more waiting');
  assert.equal(H.part('state').textContent, '25 MB of 100 MB - 25 MB/s - 3 s left');
  assert.equal(H.part('fill').style.transform, 'scaleX(0.25)');
  H.tell(view('running', { UUID: 'client-2', Name: 'other.wav' }));
  const Between = { From: { UUID: 'client-1', Name: 'FOH' }, To: { UUID: 'client-2', Name: 'B' } };
  const Out = view('waiting', { UUID: 'client-2', Name: 'out.wav', Between });
  H.tell(Out);
  assert.equal(H.part('name').title, 'Sending show.wav, 2 more waiting', 'it goes from here');
  H.tell({ ...Out, State: 'failed', Code: 'cancelled' });
  await H.press('stop');
  assert.deepEqual(H.Calls, [['Cancel', Running.TransferID]]);
  H.tell({ ...Running, State: 'failed', Code: 'cancelled', Error: 'It was cancelled' });
  assert.equal(H.part('name').title, 'Sending next.wav');
  H.tell({ ...Waiting, State: 'done', DoneBytes: 100 * MB });
  assert.equal(H.part('name').title, 'Sent next.wav');
  t.mock.timers.tick(6000);
  assert.equal(H.Bar.isShown, false);
  const Failed = view('failed', { Code: 'space', Error: 'Not enough disk space' });
  H.tell({ ...Failed, State: 'connecting', Code: null, Error: null });
  H.tell(Failed);
  t.mock.timers.tick(60_000);
  assert.equal(H.Bar.isShown, true, 'a problem stays until it was seen');
  await H.press('stop');
  assert.equal(H.Bar.isShown, false);
  assert.equal(H.Calls.length, 1, 'closing it cancels nothing');
});

test('a page has one list: of every client, and closed in one place is closed in all', async (t) => {
  const H = await rig(t);
  const List = PageActivities();
  let Told = 0;
  const Leave = List.Listen(() => (Told += 1));
  const names = () => List.Shown.map(({ Name }) => Name);
  H.tell(view('counting', { Name: 'asked.wav' }));
  assert.deepEqual(names(), [], 'nobody has said yes to that');
  const Other = view('running', { UUID: 'client-2', Name: 'other.wav' });
  const Ours = view('running', { Name: 'ours.wav' });
  H.tell(Other);
  assert.equal(H.Bar.isShown, false, 'the bar has one client');
  H.tell(Ours);
  H.tell({ ...Ours, State: 'failed', Error: 'The disk is full' });
  assert.deepEqual(names(), ['other.wav', 'ours.wav']);
  assert.equal(H.Bar.isShown, true);
  await H.press('stop');
  assert.deepEqual(names(), ['other.wav']);
  assert.equal(Told, 5);
  // The viewer goes, and somebody still listens.
  H.Stop.abort();
  assert.deepEqual(names(), ['other.wav']);
  assert.equal(H.Calls.length, 0);
  Leave();
  assert.equal(H.Calls.length, 2, 'nobody does any more');
  assert.notEqual(PageActivities(), List);
  PageActivities().Listen(() => {})();
});

test('between two clients, the bar of each names the other', () => {
  const Between = {
    From: { UUID: 'client-1', Name: 'FOH' },
    To: { UUID: 'client-2', Name: 'Lighting' },
    Move: false,
  };
  const says = (State, UUID, More, Waiting = 0) => {
    const View = view(State, { UUID: 'client-2', Between, ...More });
    const { Name, Tail } = Bar.DescribeProgress(View, Waiting, UUID);
    return Name + Tail;
  };
  const Moving = { Between: { ...Between, Move: true } };
  assert.equal(says('running', 'client-2'), 'Copying show.wav from FOH');
  assert.equal(says('running', 'client-1', {}, 2), 'Copying show.wav to Lighting, 2 more waiting');
  assert.equal(says('running', 'client-1', Moving), 'Moving show.wav to Lighting');
  assert.equal(says('done', 'client-2', Moving), 'Moved show.wav from FOH');
  assert.equal(says('failed', 'client-2', Moving), 'show.wav from FOH not moved');
  const Partly = {
    Name: 'show',
    Total: { Files: 9, Folders: 1, Bytes: MB },
    DoneFiles: 8,
    Failed: 1,
  };
  assert.equal(
    says('done', 'client-2', { ...Moving, ...Partly }),
    'Copied show from FOH, except 1',
    'the originals are still there'
  );
});

test('what the bar and the card say', () => {
  const says = (State, More, Waiting = 0) => {
    const {
      Name,
      Tail,
      State: Text,
      Percent,
      Kind,
    } = Bar.DescribeProgress(view(State, More), Waiting);
    return [Name + Tail, Text, Percent, Kind];
  };
  assert.deepEqual(says('connecting'), ['Sending show.wav', 'Connecting...', 0, 'busy']);
  assert.deepEqual(says('resuming', { DoneBytes: 50 * MB }), [
    'Sending show.wav',
    'Connection lost. Trying again...',
    50,
    'busy',
  ]);
  const Empty = { Name: null, Total: { Files: 4, Folders: 0, Bytes: 0 }, DoneFiles: 1 };
  assert.deepEqual(says('running', Empty).slice(0, 3), ['Sending 4 files', '0 KB of 0 KB', 25]);
  const Problems = [{ Path: 'show/a.wav', Error: 'No permission to read it' }];
  const Folder = { Name: 'show', Total: { Files: 9, Folders: 1, Bytes: MB }, Problems };
  assert.equal(says('done', { ...Folder, DoneFiles: 9, Failed: 12 })[0], 'Sent show, except 12');
  assert.deepEqual(says('done', { ...Folder, DoneFiles: 8, Failed: 1 }), [
    'Sent show, except 1',
    'show/a.wav: No permission to read it',
    null,
    'problem',
  ]);
  assert.deepEqual(says('done', { Failed: 1, Problems }).slice(0, 2), [
    'show.wav not sent',
    'No permission to read it',
  ]);
  assert.deepEqual(says('failed', { Error: null }).slice(0, 2), [
    'show.wav not sent',
    'It did not work',
  ]);
  assert.equal(
    Files.DescribeOffer(view('ready', { ...Folder, Failed: 2 })),
    '9 files, 1 MB, 2 cannot be read'
  );
  assert.equal(Bar.PickActivity([view('ready')]), null, 'not what is only being asked about');
});

const job = (State, More = {}) => ({
  JobID: `j${++Count}`,
  UUID: 'client-1',
  Action: 'copy',
  Name: null,
  Count: 3,
  State,
  Total: { Files: 0, Folders: 0, Bytes: 0 },
  DoneBytes: 0,
  DoneFiles: 0,
  Failed: 0,
  Problems: [],
  Error: null,
  ...More,
});

test('what is done on the client is in the bar too, once it takes a moment', async (t) => {
  const H = await rig(t);
  const Quick = job('running');
  H.tellJob(Quick);
  H.tellJob({ ...Quick, State: 'done' });
  t.mock.timers.tick(1000);
  assert.equal(H.Bar.isShown, false, 'over before it was worth a word');
  const Slow = job('running');
  H.tellJob(Slow);
  assert.equal(H.Bar.isShown, false);
  t.mock.timers.tick(500);
  assert.equal(H.part('name').title, 'Copying 3 items');
  H.tellJob({ ...Slow, Total: { Files: 9, Folders: 0, Bytes: 10 * MB }, DoneBytes: 5 * MB });
  assert.equal(H.part('state').textContent, '5 MB of 10 MB');
  await H.press('stop');
  assert.deepEqual(H.Calls, [['CancelJob', Slow.JobID]]);
  H.tellJob({ ...Slow, State: 'failed', Cancelled: true, Error: 'It was cancelled' });
  assert.equal(H.Bar.isShown, false);
  // What went wrong is said however quick it was.
  const Problems = [{ Path: 'a.wav', Error: 'No permission' }];
  H.tellJob(job('done', { Action: 'delete', Failed: 1, DoneFiles: 2, Problems }));
  assert.equal(H.part('name').title, 'Deleted 3 items, except 1');
  assert.equal(H.part('state').textContent, 'a.wav: No permission');
});

test('what was downloaded can be shown', async (t) => {
  const Down = view('running', { Purpose: 'files', Direction: 'to-server' });
  const H = await rig(t, { there: [Down] });
  assert.equal(H.part('name').title, 'Downloading show.wav');
  assert.equal(H.part('show').isShown, false);
  H.tell({ ...Down, State: 'done', DoneFiles: 1 });
  assert.equal(H.part('name').title, 'Downloaded show.wav');
  assert.equal(H.part('show').isShown, true);
  await H.press('show');
  assert.deepEqual(H.Calls, [['Show', Down.TransferID]]);
  assert.equal(H.Bar.isShown, false);
});
