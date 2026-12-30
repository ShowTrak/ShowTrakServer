const test = require('node:test');
const assert = require('node:assert/strict');

// Covers the parts of the Files tab that are not the page itself: what is known of files
// and paths (files-model.ts), where it is and how it got there (files-browser.ts), and
// what is done with files (files-actions.ts).
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const Lib = '../dist-test/UI/js/app/lib';
const Model = require(`${Lib}/files-model.js`);
const { FilesBrowser } = require(`${Lib}/files-browser.js`);
const { TidyRows } = require(`${Lib}/files-menu.js`);
const { ShortenCrumbs } = require(`${Lib}/files-path.js`);
const { StarredFolders } = require(`${Lib}/files-places.js`);
const Rows = require(`${Lib}/files-rows.js`);
const Toasts = require(`${Lib}/toasts.js`);
const { FilesActions } = require(`${Lib}/files-actions.js`);

const item = (Name, Kind = 'f', Size = 0, Modified = 0, Flags = '') =>
  Model.ReadEntry([Name, Kind, Size, Modified, Flags]);
const names = (Items) => Items.map(({ Name }) => Name);
const settle = async () => {
  for (let Turn = 0; Turn < 20; Turn++) await Promise.resolve();
};

test('what a file is, from its name and its flags', () => {
  assert.deepEqual(
    ['Rain.WAV', 'archive.tar.gz', '.bashrc', 'README', 'cue.xyz', 'v1.2 final mix'].map((Name) =>
      Model.DescribeType(item(Name))
    ),
    ['WAV Audio', 'GZ Archive', 'File', 'File', 'XYZ File', 'File']
  );
  assert.equal(Model.DescribeType(item('a.wav', 'd')), 'Folder');
  const App = item('QLab.app', 'd', 0, 0, 'p');
  assert.deepEqual([App.IsFolder, Model.DescribeType(App)], [false, 'Application']);
  const Locked = item('root', 'd', 0, 0, 'xh');
  assert.deepEqual([Locked.Blocked, Locked.Hidden, Locked.Admin], [true, true, false]);
  assert.match(Model.DescribeItem(Locked), /No permission to open it/);
  assert.deepEqual(
    ['a.wav', '.env', 'b'].map((Name) => Model.StemLength(item(Name))),
    [1, 4, 1]
  );
  assert.equal(Model.StemLength(item('show.d', 'd')), 6);
});

test('folders come first, and numbers count as numbers', () => {
  const Items = [
    item('b10', 'f', 1, 30),
    item('b9', 'f', 9, 10),
    item('z', 'd', 0, 5),
    item('A', 'd', 0, 9),
  ];
  const Sorted = (Key, Down) => names(Model.SortItems(Items, { Key, Down }));
  assert.deepEqual(Sorted('name', false), ['A', 'z', 'b9', 'b10']);
  assert.deepEqual(Sorted('name', true), ['z', 'A', 'b10', 'b9']);
  assert.deepEqual(Sorted('size', true), ['A', 'z', 'b9', 'b10']);
  assert.deepEqual(Sorted('modified', false), ['z', 'A', 'b9', 'b10']);
});

test('paths are cut as their own system does', () => {
  const { ParentOf, IsInside, CrumbsOf, JoinPath } = Model;
  assert.deepEqual(
    ['C:\\a\\b', 'C:\\a', 'C:\\', '\\\\nas\\show\\a', '\\\\nas\\show'].map((Path) =>
      ParentOf(Path, '\\')
    ),
    ['C:\\a', 'C:\\', null, '\\\\nas\\show\\', null]
  );
  assert.deepEqual(
    ['/a/b', '/a', '/'].map((Path) => ParentOf(Path, '/')),
    ['/a', '/', null]
  );
  assert.equal(JoinPath('C:\\', 'a', '\\'), 'C:\\a');
  assert.deepEqual(
    [IsInside('/ab', '/a', '/'), IsInside('/a/b', '/a', '/'), IsInside('c:\\A\\b', 'C:\\a', '\\')],
    [false, true, true]
  );
  const Drives = [
    { Path: '/', Name: 'System' },
    { Path: '/media/stick', Name: 'STICK' },
  ];
  assert.deepEqual(CrumbsOf('/media/stick/a/b', Drives, '/'), [
    { Name: 'STICK', Path: '/media/stick' },
    { Name: 'a', Path: '/media/stick/a' },
    { Name: 'b', Path: '/media/stick/a/b' },
  ]);
  assert.deepEqual(names(CrumbsOf('D:\\Show', [], '\\')), ['D:', 'Show']);
  const Long = Model.CrumbsOf('/a/b/c/d/e/f/g/h', [], '/');
  const Short = ShortenCrumbs(Long);
  assert.ok(Short.length < Long.length);
  assert.equal(Short[1].Name, '...');
  assert.deepEqual(Short.at(-1), Long.at(-1));
});

test('a name nothing has, places, and what is chosen', () => {
  assert.equal(
    Model.FreeName('New Folder', [item('new folder'), item('New Folder 2')]),
    'New Folder 3'
  );
  const [Home, Drive, Tape] = Model.PlaceRows({
    Folders: [{ Kind: 'home', Name: 'tk', Path: '/home/tk' }],
    Drives: [
      { Kind: 'fixed', Name: '', Path: '/', Total: 100, Free: 25 },
      { Kind: 'network', Name: 'nas', Path: '/nas', Total: null, Free: null },
    ],
  });
  assert.deepEqual(
    [Home.Group, Drive.Name, Drive.Used, Drive.Detail],
    ['folders', '/', 0.75, '1 KB free']
  );
  assert.deepEqual([Tape.Used, Tape.Detail], [null, '']);
  const Items = [item('a', 'f', 1024), item('b', 'f', 1024), item('c', 'd')];
  assert.equal(Model.DescribeSelection(Items, []), '3 items');
  assert.equal(Model.DescribeSelection(Items, Items.slice(0, 2)), '2 of 3 selected, 2 KB');
  assert.equal(Model.DescribeSelection(Items, Items), '3 of 3 selected');
  assert.equal(Model.SystemWords('macos').Bin, 'Trash');
  assert.equal(Model.SystemWords('windows').Browser, 'File Explorer');
});

test('a menu has no line that parts nothing', () => {
  const Entry = { Title: 'Open', Run() {} };
  assert.deepEqual(TidyRows(['-', false, Entry, '-', '-', false, Entry, '-']), [Entry, '-', Entry]);
  assert.deepEqual(TidyRows(['-', '-']), []);
});

// --- Where it is ------------------------------------------------------------------------

const PLACES = {
  Ok: true,
  Platform: 'linux',
  Folders: [{ Kind: 'home', Name: 'tk', Path: '/home/tk' }],
  Drives: [{ Kind: 'fixed', Name: '/', Path: '/', Total: 1, Free: 1 }],
};
const listing = (Path, Names, Stamp = 's1') => ({
  Ok: true,
  Path,
  Separator: '/',
  Stamp,
  Entries: Names.map((Name) => [Name, 'f', 1, 1, '']),
  Next: null,
  Writable: true,
  Free: 1,
});

async function browser(t, answer) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Saved = globalThis.document;
  globalThis.document = { hidden: false };
  t.after(() => (globalThis.document = Saved));
  const state = { asked: [], changes: 0, busy: false, answer };
  const It = new FilesBrowser({
    Ask: async (Request) => {
      if (Request.Op === 'places') return state.places ?? PLACES;
      state.asked.push(Request);
      return state.answer(Request);
    },
    OnChange: () => (state.changes += 1),
    IsBusy: () => state.busy,
  });
  t.after(() => It.Pause());
  It.Start();
  await settle();
  return { It, state };
}

test('it starts at home, and goes back, forward and up', async (t) => {
  const { It, state } = await browser(t, ({ Path }) => listing(Path, ['a']));
  assert.equal(It.Here, '/home/tk');
  It.Go('/home/tk/Show');
  await settle();
  It.Up();
  await settle();
  assert.equal(It.Here, '/home/tk');
  It.Back();
  assert.equal(It.Here, '/home/tk/Show');
  assert.ok(It.Folder, 'a folder seen before is there at once');
  It.Back();
  assert.deepEqual([It.CanGoBack, It.CanGoForward], [false, true]);
  It.Forward();
  await settle();
  assert.equal(It.Here, '/home/tk/Show');
  It.Go('/');
  assert.equal(It.CanGoForward, false);
  await settle();
  assert.equal(It.Parent, null);
  assert.equal(state.asked.at(-2).Unless, 's1', 'what is known is asked about by its stamp');
});

test('it follows what the client has, but not while somebody is busy with it', async (t) => {
  let Now = listing('/home/tk', ['a']);
  const { It, state } = await browser(t, ({ Unless }) =>
    Unless === Now.Stamp ? { ...Now, Entries: [], Same: true } : Now
  );
  const Before = state.changes;
  t.mock.timers.tick(2600);
  await settle();
  assert.equal(state.asked.length, 2);
  assert.equal(state.changes, Before, 'the same is no news');
  Now = listing('/home/tk', ['a', 'b'], 's2');
  state.busy = true;
  t.mock.timers.tick(2600);
  await settle();
  assert.deepEqual(names(It.Folder.Items), ['a']);
  state.busy = false;
  t.mock.timers.tick(2600);
  await settle();
  assert.deepEqual(names(It.Folder.Items), ['a', 'b']);
  // Nobody can see it.
  document.hidden = true;
  const Asked = state.asked.length;
  t.mock.timers.tick(2600);
  await settle();
  assert.equal(state.asked.length, Asked);
  document.hidden = false;
  It.Pause();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(state.asked.length, Asked);
});

test('a lost connection takes nothing away, a refusal does and is not asked again', async (t) => {
  const { It, state } = await browser(t, ({ Path }) => listing(Path, ['a']));
  state.answer = () => ({ Ok: false, Code: 'failed', Error: 'offline' });
  t.mock.timers.tick(2600);
  await settle();
  assert.equal(It.Refused, null);
  assert.deepEqual(names(It.Folder.Items), ['a']);
  state.answer = () => ({ Ok: false, Code: 'denied', Error: 'No permission' });
  It.Go('/root');
  await settle();
  assert.deepEqual([It.Folder, It.Refused.Code], [null, 'denied']);
  const Asked = state.asked.length;
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(state.asked.length, Asked);
  It.Refresh();
  assert.equal(state.asked.length, Asked + 1, 'asked by hand it is');
});

test('an answer that comes too late is not shown', async (t) => {
  const { It, state } = await browser(t, ({ Path }) => listing(Path, ['a']));
  let Late;
  state.answer = ({ Path }) =>
    Path === '/slow' ? new Promise((Done) => (Late = Done)) : listing(Path, ['fast']);
  It.Go('/slow');
  assert.notEqual(It.WaitingSince, null);
  It.Go('/fast');
  await settle();
  Late(listing('/slow', ['slow']));
  await settle();
  assert.deepEqual([It.Here, ...names(It.Folder.Items)], ['/fast', 'fast']);
});

// --- What is done with files --------------------------------------------------------------

function actions(t, { folder = '/show', chosen = [], platform = 'linux', items = [] } = {}) {
  const state = { asked: [], calls: [], said: [], refreshed: [], went: [], there: [], answers: [] };
  const Questions = [];
  const Real = Toasts.ConfirmationDialog;
  Object.defineProperty(Toasts, 'ConfirmationDialog', {
    configurable: true,
    writable: true,
    value: async (Text, Labels) => {
      Questions.push([Text, Labels.ConfirmLabel]);
      return state.answers.shift() ?? false;
    },
  });
  const Saved = { window: globalThis.window, navigator: globalThis.navigator };
  const call =
    (Name) =>
    async (...Args) => {
      state.calls.push([Name, ...Args]);
      return [null, { TransferID: 'f1', JobID: 'j1' }];
    };
  globalThis.window = {
    API: {
      UploadFiles: call('Upload'),
      CarryFiles: call('Carry'),
      DownloadFiles: call('Download'),
      StartFileJob: call('Job'),
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (Text) => void (state.clipboard = Text) } },
  });
  t.after(() => {
    globalThis.window = Saved.window;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: Saved.navigator });
    Object.defineProperty(Toasts, 'ConfirmationDialog', {
      configurable: true,
      writable: true,
      value: Real,
    });
  });
  const Stage = {
    UUID: 'client-1',
    ClientName: 'FOH',
    Platform: platform,
    Folder: { Path: folder, Separator: '/', Items: items, Writable: true, Free: 1, Stamp: 's' },
    Chosen: chosen,
    Ask: async (Request) => {
      state.asked.push(Request);
      if (state.refuse) return { Ok: false, Code: 'failed', Error: state.refuse };
      if (Request.Op === 'exists') return { Ok: true, Names: state.there };
      return { Ok: true, Path: `/show/${Request.Name ?? 'x'}` };
    },
    Go: (Path) => state.went.push(Path),
    Refresh: (Names) => state.refreshed.push(Names),
    StartRename: (Name) => (state.renaming = Name),
    Say: (Text) => state.said.push(Text),
    OnClipboard: () => {},
  };
  return { It: new FilesActions(Stage), Stage, state, Questions };
}

test('opening goes into a folder, and runs a file on the client', async (t) => {
  const { It, state } = actions(t);
  await It.Open(item('Cues', 'd'));
  await It.Open(item('root', 'd', 0, 0, 'x'));
  await It.Open(item('a.wav'));
  await It.OnClient('show', '/show/a.wav');
  assert.deepEqual(state.went, ['/show/Cues']);
  assert.deepEqual(state.said, [
    'No permission to open root.',
    'Opened on FOH.',
    'Shown in File Browser on FOH.',
  ]);
  await It.MakeFolder();
  assert.equal(state.renaming, 'New Folder');
  state.refuse = 'The disk is full';
  await It.Rename(item('a.wav'), 'b.wav');
  assert.equal(state.said.at(-1), 'The disk is full');
  assert.deepEqual(state.refreshed.at(-1), ['a.wav']);
});

test('names that are there already are asked about before anything is sent', async (t) => {
  const { It, state, Questions } = actions(t);
  await It.Upload(['/here/a.wav'], '/show');
  assert.deepEqual(state.calls.pop(), [
    'Upload',
    'client-1',
    ['/here/a.wav'],
    '/show',
    'keep-both',
  ]);
  assert.equal(Questions.length, 0);
  state.there = ['a.wav'];
  await It.Upload(['/here/a.wav'], '/show');
  assert.equal(state.calls.length, 0, 'called off');
  state.answers = [true, 'alt'];
  await It.Upload(['/here/a.wav'], '/show');
  assert.equal(state.calls.pop().at(-1), 'replace');
  await It.Upload(['/here/a.wav'], '/show');
  assert.equal(state.calls.pop().at(-1), 'keep-both');
  assert.deepEqual(Questions[0], ['a.wav is already in show.', 'Replace']);
  await It.Upload([], '/show');
  assert.equal(state.said.at(-1), 'Only files and folders can be sent.');
});

test('copying and moving on the client', async (t) => {
  const { It, state } = actions(t);
  assert.equal(await It.Transfer('move', ['/show/a'], '/show/a/b'), false);
  assert.equal(await It.Transfer('copy', ['/show/a'], '/show/a'), false);
  assert.equal(state.said.at(-1), 'A folder cannot go into itself.');
  assert.equal(await It.Transfer('move', ['/show/a'], '/show'), true, 'it is there already');
  assert.equal(state.calls.length, 0);
  state.there = ['a'];
  await It.Transfer('copy', ['/show/a'], '/show');
  assert.deepEqual(state.calls.pop()[2], {
    Action: 'copy',
    Paths: ['/show/a'],
    Folder: '/show',
    Conflicts: 'keep-both',
  });
  assert.equal(await It.Transfer('move', ['/show/a'], '/other'), false, 'called off');
});

test('deleting is confirmed, and again where there is no bin', async (t) => {
  const { It, state, Questions } = actions(t, {
    chosen: [item('a.wav'), item('b?', 'f', 0, 0, 'u')],
    platform: 'windows',
  });
  await It.Delete(false);
  assert.deepEqual(Questions.pop(), [
    'Move a.wav to the Recycle Bin on FOH?',
    'Move to Recycle Bin',
  ]);
  assert.equal(state.calls.length, 0);
  state.answers = [true];
  await It.Delete(false);
  assert.deepEqual(state.calls.pop()[2], { Action: 'delete', Paths: ['/show/a.wav'] });
  Questions.length = 0;
  state.answers = [true];
  const Over = { JobID: 'j1', State: 'done', NotBinned: ['/show/a.wav'] };
  It.Hear(Over);
  await settle();
  assert.deepEqual(Questions, [
    ['a.wav cannot go to the Recycle Bin. Permanently delete it?', 'Delete Permanently'],
  ]);
  assert.equal(state.calls.pop()[2].Forever, true);
  // That of another window is not this one's to ask about.
  It.Hear({ ...Over, JobID: 'j9' });
  await settle();
  assert.equal(Questions.length, 1);
});

test('what came of it is chosen when it is there, unless that took long', async (t) => {
  const { It, Stage, state } = actions(t);
  await It.Upload(['/here/a.wav'], '/show');
  It.Hear({ TransferID: 'f1', State: 'running' });
  assert.equal(state.refreshed.length, 0);
  It.Hear({ TransferID: 'f1', State: 'done' });
  assert.deepEqual(state.refreshed, [['a.wav']]);
  await It.Upload(['/here/a.wav'], '/show');
  Stage.Folder = { ...Stage.Folder, Path: '/elsewhere' };
  It.Hear({ TransferID: 'f1', State: 'done' });
  assert.deepEqual(state.refreshed.at(-1), undefined);
});

test('what was copied last is what is pasted', async (t) => {
  const { It, Stage, state } = actions(t, { chosen: [item('a.wav')] });
  const text = (Text) => ({ Paths: [], HasFiles: false, Text });
  await It.Paste(text(''));
  assert.equal(state.said.at(-1), 'There are no files to paste.');
  It.Copy(true);
  await settle();
  assert.equal(state.clipboard, '/show/a.wav');
  assert.deepEqual([...It.CutIn(Stage.Folder)], ['a.wav']);
  await It.Paste(text('something typed'));
  assert.equal(state.said.at(-1), 'There are no files to paste.');
  await It.Paste({ Paths: ['/here/b.wav'], HasFiles: true, Text: '' });
  assert.equal(state.calls.pop()[0], 'Upload');
  Stage.UUID = 'client-2';
  await It.Paste(text('/show/a.wav'));
  const [Name, To, Wish] = state.calls.pop();
  assert.deepEqual([Name, To, Wish.From, Wish.Move], ['Carry', 'client-2', 'client-1', true]);
  assert.deepEqual(Wish.Paths, ['/show/a.wav']);
  assert.equal(It.Uncut(), false, 'moved once');
  Stage.UUID = 'client-1';
  It.Copy(true);
  Stage.Folder = { ...Stage.Folder, Path: '/other', Writable: false };
  await It.Paste(text('/show/a.wav'));
  assert.equal(state.said.at(-1), 'No permission to write to other.');
  Stage.Folder.Writable = true;
  await It.Paste(text('/show/a.wav'));
  assert.equal(state.calls.pop()[2].Action, 'move');
  assert.equal(It.CutIn({ Path: '/show', Separator: '/' }).size, 0, 'moved once');
  It.Copy(true);
  assert.equal(It.Uncut(), true);
  assert.equal(It.Uncut(), false);
});

test('rows of a grid are as high as the longest name in them', () => {
  const Heights = [78, 94, 94, 78, 78, 78, 94];
  const Grid = Rows.RowsOf(Heights, 3, (Height) => Height, 8);
  assert.deepEqual([Grid.Count, Grid.Height], [3, 94 + 8 + 78 + 8 + 94]);
  assert.deepEqual([Grid.TopOf(1), Grid.HeightOf(1), Grid.TopOf(2)], [102, 78, 188]);
  assert.deepEqual([-5, 0, 101, 102, 187, 188, 9999].map(Grid.RowAt), [0, 0, 0, 1, 1, 2, 2]);
  // From within a gutter, the one above is not touched.
  assert.deepEqual(Rows.RowsTouched(Grid, 97, 150), [1, 1]);
  assert.deepEqual(Rows.RowsTouched(Grid, 90, 190), [0, 2]);
  const None = Rows.RowsOf([], 3, (Height) => Height, 8);
  assert.deepEqual([None.Count, None.Height, None.RowAt(50)], [0, 0, 0]);
  const List = Rows.EvenRows(4, 30);
  assert.deepEqual([List.Height, List.TopOf(2), List.RowAt(65), List.RowAt(999)], [120, 60, 2, 3]);
});

function starred(t, answer) {
  const Kept = new Map();
  const Before = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (Key) => Kept.get(Key) ?? null,
    setItem: (Key, Value) => Kept.set(Key, Value),
  };
  t.after(() => (globalThis.localStorage = Before));
  const state = { asked: [], changes: 0, answer, kept: Kept };
  state.make = (UUID = 'a') => {
    const Stars = new StarredFolders(
      async (Request) => (state.asked.push(Request), state.answer(Request)),
      () => (state.changes += 1)
    );
    Stars.SetClient(UUID);
    return Stars;
  };
  return state;
}
const gone = (Stars) => Stars.Paths.filter((Path) => Stars.IsGone(Path));

test('starred folders are kept for each client, and taken away again', (t) => {
  const state = starred(t, () => ({ Ok: true, Names: [] }));
  const Stars = state.make();
  Stars.Toggle('C:\\Show', '\\');
  Stars.Toggle('C:\\Media', '\\');
  assert.ok(Stars.Has('c:\\show', '\\'));
  assert.deepEqual(state.make().Paths, ['C:\\Show', 'C:\\Media']);
  assert.deepEqual(state.make('b').Paths, []);
  Stars.Toggle('c:\\SHOW', '\\');
  assert.deepEqual(state.make().Paths, ['C:\\Media']);
  Stars.Toggle('C:\\Media', '\\');
  assert.deepEqual([...state.kept.values()], ['{}']);
  for (const Broken of ['nonsense', 'null', '[]', '{"a":3}']) {
    state.kept.set('showtrak.files.starred', Broken);
    assert.deepEqual(state.make().Paths, []);
  }
});

test('the client says which starred folders are gone', async (t) => {
  const There = new Set(['Show', 'Media']);
  const state = starred(t, ({ Folder, Names }) => {
    if (Folder === '/mnt/stick') return { Ok: false, Code: 'missing', Error: 'gone' };
    if (Folder === '/root') return { Ok: false, Code: 'denied', Error: 'no' };
    return { Ok: true, Names: Names.filter((Name) => There.has(Name)) };
  });
  const Stars = state.make();
  for (const Path of ['/a/Show', '/a/Media', '/mnt/stick/Act 1', '/root/x', '/etc']) {
    Stars.Toggle(Path, '/');
  }
  state.changes = 0;
  await Stars.Check('/');
  assert.deepEqual(gone(Stars), ['/mnt/stick/Act 1', '/etc']);
  assert.deepEqual([state.asked.length, state.changes], [4, 1], 'once for each folder');
  There.delete('Show');
  await Stars.Check('/');
  assert.deepEqual(gone(Stars), ['/a/Show', '/mnt/stick/Act 1', '/etc']);
  assert.equal(state.asked.length, 7, 'where it was refused is not asked about again');
  // Without an answer nothing changes.
  state.answer = () => ({ Ok: false, Code: 'failed', Error: 'offline' });
  await Stars.Check('/');
  assert.equal(gone(Stars).length, 3);
  There.add('Show').add('etc');
  state.answer = ({ Names }) => ({ Ok: true, Names });
  await Stars.Check('/');
  assert.deepEqual(gone(Stars), []);
});

test('the folder that is looked at says it at once', (t) => {
  const Stars = starred(t).make();
  for (const Path of ['/a/Show', '/a/Media/Act 1', '/b']) Stars.Toggle(Path, '/');
  const look = (Path, Items) =>
    Stars.Learn({
      Here: Path,
      Folder: Items && { Path, Items: Items.map((Name) => item(Name, 'd')) },
      Refused: Items ? null : { Code: 'missing' },
      Separator: '/',
    });
  look('/a', ['Media']);
  assert.deepEqual(gone(Stars), ['/a/Show']);
  look('/a', ['Show']);
  assert.deepEqual(gone(Stars), ['/a/Media/Act 1'], 'one above it is gone');
  look('/a', ['Show', 'Media']);
  assert.deepEqual(gone(Stars), ['/a/Media/Act 1'], 'what is in that one is not known');
  look('/a/Media/Act 1', []);
  assert.deepEqual(gone(Stars), []);
  look('/b', null);
  assert.deepEqual(gone(Stars), ['/b']);
});
