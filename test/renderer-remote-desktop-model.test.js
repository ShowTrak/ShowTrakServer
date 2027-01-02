const test = require('node:test');
const assert = require('node:assert/strict');

// Covers what a Remote Desktop session says and offers
// (src/UI/js/app/lib/remote-desktop-model.ts), and the wall of client screens:
// who has a tile, what is asked for and what is remembered
// (src/UI/js/app/lib/remote-desktop-wall-model.ts).
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const {
  BuildViewerModel,
  FormatFigures,
  GetClientRemoteDesktopDisplay,
  ParseQuality,
  FollowScreen,
  PickScreen,
  ScreenChoices,
  QualityLabel,
  QUALITIES,
  ScreenOptions,
} = require('../dist-test/UI/js/app/lib/remote-desktop-model');
const { REMOTE_DESKTOP_QUALITY_NAMES } = require('../dist-test/common/remote-desktop');
const {
  BuildWallTiles,
  BuildWallRequest,
  ParseWallSettings,
  WarningLabel,
} = require('../dist-test/UI/js/app/lib/remote-desktop-wall-model');
const {
  BuildWallChoices,
  FilterWallTiles,
  SortWallTiles,
  TogglePick,
} = require('../dist-test/UI/js/app/lib/remote-desktop-wall-filter');

const Report = (Extra = {}) => ({
  Available: true,
  Reason: null,
  Control: true,
  ControlReason: null,
  SecureDesktop: 'available',
  ...Extra,
});
const Display = (ScreenNumber, Width, Height, Extra = {}) => ({
  ScreenNumber,
  Width,
  Height,
  ScaleFactor: 1,
  Label: '',
  Primary: false,
  ...Extra,
});
const Client = (Extra = {}) => ({
  UUID: 'a',
  Online: true,
  RemoteDesktop: Report(),
  DisplayList: [Display(1, 1920, 1080)],
  ...Extra,
});
const View = (Extra = {}) =>
  BuildViewerModel({
    Client: Client(),
    FeatureEnabled: true,
    State: 'open',
    Control: 'off',
    Refused: null,
    Desktop: null,
    Notice: null,
    LetGoKeys: 'Ctrl+Alt+Shift+X',
    IsPopout: false,
    ...Extra,
  });

// --- The viewer ------------------------------------------------------------------

test('screens carry the numbers Identify shows, and their size in real pixels', () => {
  const Options = ScreenOptions([
    Display(2, 1280, 720, { ScaleFactor: 1.5, Label: 'DELL U2720Q', Primary: true }),
    Display(1, 1920, 1080),
  ]);
  assert.deepEqual(
    Options.map(({ Number, Label }) => [Number, Label]),
    [
      [1, 'Screen 1 (1920x1080)'],
      [2, 'Screen 2 (1920x1080)'],
    ]
  );
  assert.equal(Options[1].Title, 'Screen 2 (1920x1080) - DELL U2720Q');
  assert.deepEqual([Options[1].Name, Options[1].Size], ['DELL U2720Q', '1920x1080']);
  assert.deepEqual(ScreenOptions(null), []);
});

test('the screen shown is the one wanted, else the primary one, else the first', () => {
  const Options = ScreenOptions([Display(1, 10, 10), Display(2, 10, 10, { Primary: true })]);
  assert.equal(PickScreen(Options, 1), 1);
  assert.equal(PickScreen(Options, 3), 2);
  assert.equal(PickScreen(Options, null), 2);
  assert.equal(PickScreen(ScreenOptions([Display(4, 10, 10)]), null), 4);
  assert.equal(PickScreen([], 1), null);
  // Several wanted: the first that is there.
  assert.equal(PickScreen(Options, undefined, 3, 1), 1);
});

test('the client editor offers the screens, and keeps a saved one that is not connected', () => {
  const Displays = [Display(1, 10, 10, { Label: 'LG' }), Display(2, 10, 10)];
  const Primary = { Value: '', Label: 'Primary Screen' };
  const Known = [
    { Value: '1', Label: 'Screen 1 (10x10) - LG' },
    { Value: '2', Label: 'Screen 2 (10x10)' },
  ];
  assert.deepEqual(ScreenChoices(Displays, null), [Primary, ...Known]);
  assert.deepEqual(ScreenChoices(Displays, 2), [Primary, ...Known]);
  assert.deepEqual(ScreenChoices(Displays, 3), [
    Primary,
    ...Known,
    { Value: '3', Label: 'Screen 3 (Not Connected)' },
  ]);
  assert.deepEqual(ScreenChoices(null, null), [Primary]);
});

test('the monitor being shown is followed when the numbers move up', () => {
  const Three = ['a', 'b', 'c'].map((SessionID, At) => Display(At + 1, 10, 10, { SessionID }));
  const Options = ScreenOptions([
    { ...Three[1], ScreenNumber: 1 },
    { ...Three[2], ScreenNumber: 2 },
  ]);
  assert.equal(FollowScreen(Options, { Number: 3, ID: 'c' }), 2);
  assert.equal(FollowScreen(Options, { Number: 2, ID: 'b' }), 1);
  assert.equal(FollowScreen(Options, { Number: 1, ID: 'a' }), 1, 'gone itself');
  assert.equal(FollowScreen(Options, { Number: 2, ID: null }), 2, 'an older report');
  assert.equal(FollowScreen(ScreenOptions([]), { Number: null, ID: null }), null);
});

test('every quality has a plain name, and Auto says what it settled on', () => {
  assert.deepEqual(
    QUALITIES.map((Quality) => [Quality, REMOTE_DESKTOP_QUALITY_NAMES[Quality]]),
    [
      ['auto', 'Auto'],
      ['sharp', 'High'],
      ['balanced', 'Medium'],
      ['low', 'Low'],
      ['minimal', 'Very Low'],
    ]
  );
  assert.equal(ParseQuality('low'), 'low');
  assert.equal(ParseQuality('ultra'), 'auto');
  assert.equal(ParseQuality(null), 'auto');
  assert.equal(QualityLabel('auto', 'balanced'), 'Auto (Medium)');
  assert.equal(QualityLabel('auto', null), 'Auto');
  assert.equal(QualityLabel('sharp', 'low'), 'High');
});

test('the figures leave out a delay that is not known', () => {
  assert.equal(FormatFigures({ Fps: 29.6, LatencyMs: 45.2 }), '30 fps \u00b7 45 ms');
  assert.equal(FormatFigures({ Fps: 0, LatencyMs: null }), '0 fps');
  assert.equal(FormatFigures(null), '');
});

test('a session only shows the screen until the client grants control', () => {
  const Viewing = View();
  assert.equal(Viewing.InControl, false);
  assert.equal(Viewing.CanTakeControl, true);
  assert.equal(View({ Control: 'asked' }).InControl, false);
  const Holding = View({ Control: 'on' });
  assert.equal(Holding.InControl, true);
  assert.match(Viewing.ControlHelp, /mouse and keyboard.*Ctrl\+Alt\+Shift\+X lets go/);
  // The controls say only what somebody there has to know.
  const Note = (Changes) => View(Changes).Note;
  assert.equal(Viewing.Note, null);
  assert.equal(Note({ Control: 'asked' }).Text, 'Asking for control...');
  assert.equal(Holding.Note, null);
  const Elevated = Note({
    Control: 'on',
    Desktop: { desktop: 'normal', visible: true, elevated: true },
  });
  assert.match(Elevated.Text, /^Runs as administrator\. /);
  assert.match(Elevated.Title, /^The program in front runs as administrator\. /);
  // Control needs a picture to work on.
  assert.equal(View({ State: 'waiting' }).CanTakeControl, false);
  assert.equal(View({ State: 'ended', Control: 'on' }).InControl, false);
});

test('why control is not available is said, not only shown', () => {
  for (const [ControlReason, Words] of [
    ['view-only', /Control is off on this client/],
    ['permission', /does not allow.*under Access/],
    ['unsupported', /only be viewed/],
  ]) {
    const Model = View({
      Client: Client({ RemoteDesktop: Report({ Control: false, ControlReason }) }),
    });
    assert.equal(Model.CanTakeControl, false);
    assert.match(Model.ControlHelp, Words);
  }
  // Refused only when it was asked for.
  assert.match(View({ Refused: 'permission' }).ControlHelp, /under Access/);
});

test('Ctrl+Alt+Del on Windows works in control with the desktop service', () => {
  assert.equal(View().SecureAttention.Enabled, false);
  assert.equal(View({ Control: 'on' }).SecureAttention.Enabled, true);
  const Without = View({
    Client: Client({ RemoteDesktop: Report({ SecureDesktop: 'not-installed' }) }),
    Control: 'on',
  }).SecureAttention;
  assert.equal(Without.Enabled, false);
  assert.match(Without.Help, /need the desktop service/);
});

test('a program running as administrator in front is said while in control', () => {
  const Desktop = { desktop: 'normal', visible: true, elevated: true };
  const Without = Client({ RemoteDesktop: Report({ SecureDesktop: 'not-installed' }) });
  const { Title } = View({ Client: Without, Control: 'on', Desktop }).Note;
  assert.match(Title, /runs as administrator/);
  assert.match(Title, /needs the desktop service/);
  assert.match(View({ Control: 'on', Desktop }).Note.Title, /Reconnect to control it/);
  assert.equal(View({ Client: Without, Desktop }).Note, null);
});

test('a UAC prompt that cannot be seen is said in place of the picture, with what would fix it', () => {
  const Hidden = { desktop: 'secure', visible: false };
  const Missing = View({
    Client: Client({ RemoteDesktop: Report({ SecureDesktop: 'not-installed' }) }),
    Desktop: Hidden,
  }).Overlay;
  assert.equal(Missing.Kind, 'hidden-desktop');
  assert.match(Missing.Text, /^UAC prompt or lock screen\. It needs the desktop service\.$/);
  assert.equal(Missing.Button, null);
  assert.equal(View({ Desktop: Hidden }).Overlay.Button.Label, 'Reconnect');
  assert.equal(View({ Desktop: { desktop: 'secure', visible: true } }).Overlay, null);
  assert.equal(View({ Desktop: { desktop: 'default', visible: true } }).Overlay, null);
});

test('without a picture there is one line, and a button if there is something to press', () => {
  const Shown = (Input) => {
    const { Overlay, CanDisconnect } = View(Input);
    return [Overlay.Kind, Overlay.Text, Overlay.Button?.Label ?? null, CanDisconnect];
  };
  // It can be called off.
  const Busy = ['busy', 'Connecting...', null, true];
  assert.deepEqual(Shown({ State: 'connecting' }), Busy);
  assert.deepEqual(Shown({ State: 'waiting' }), Busy);
  // What the operator did themselves needs no explaining.
  const Over = ['ended', 'Disconnected', 'Connect', false];
  assert.deepEqual(Shown({ State: 'idle' }), Over);
  assert.deepEqual(Shown({ State: 'ended' }), Over);
  const Notice = 'The client went offline.';
  assert.deepEqual(Shown({ State: 'ended', Notice }), ['ended', Notice, 'Connect', false]);
  assert.equal(View().Overlay, null);
});

test('a client that cannot be shown says why, but an open session is left alone', () => {
  const Offline = Client({ Online: false });
  const Notice = 'The client went offline.';
  const Ended = View({ Client: Offline, State: 'ended', Notice });
  assert.equal(Ended.Blocked, 'This client is offline.');
  assert.equal(Ended.Overlay.Text, Notice);
  assert.equal(Ended.Overlay.Button.Disabled, true);
  const Never = View({ Client: Offline, State: 'idle' });
  assert.deepEqual([Never.Overlay.Text, Never.Overlay.Button], ['This client is offline.', null]);
  assert.equal(View({ Client: Offline }).Blocked, null);
  assert.match(View({ State: 'idle', FeatureEnabled: false }).Overlay.Text, /switched off/);
});

test('a client in a window of its own is brought back from everywhere else', () => {
  const PoppedOut = Client({ RemoteDesktop: Report({ Popout: true }) });
  for (const State of ['idle', 'ended']) {
    const Model = View({ Client: PoppedOut, State });
    assert.equal(Model.Elsewhere, true);
    assert.deepEqual(Model.Overlay, {
      Kind: 'elsewhere',
      Text: 'In its own window',
      Button: { Label: 'Show Window', Action: 'show-window', Disabled: false },
    });
  }
  // Not in that window itself, nor while the session is still on its way there.
  assert.equal(View({ Client: PoppedOut, State: 'ended', IsPopout: true }).Elsewhere, false);
  assert.equal(View({ Client: PoppedOut, State: 'open' }).Overlay, null);
});

test('the Info tab says in a few words what Remote Desktop can do', () => {
  const Say = (Extra, Enabled = true) => GetClientRemoteDesktopDisplay(Client(Extra), Enabled).Text;
  const Reported = (Extra) => Say({ RemoteDesktop: Report(Extra) });
  assert.equal(Reported({}), 'View and control, with UAC prompts and the lock screen');
  assert.equal(
    Reported({ SecureDesktop: 'not-installed' }),
    'View and control, without UAC prompts and the lock screen'
  );
  assert.equal(Reported({ SecureDesktop: null }), 'View and control');
  assert.equal(
    Reported({ Control: false, ControlReason: 'view-only' }),
    'View only - set on this client'
  );
  assert.equal(Say({ RemoteDesktop: null }), 'Needs ShowTrak Client 3.32.1 or newer');
  assert.equal(Say({ Online: false }), 'Unknown while offline');
  assert.equal(Say({}, false), 'Switched off in ShowTrak Preferences');
  assert.match(Reported({ Available: false, Reason: 'wayland' }), /Wayland/);
});

// --- The wall --------------------------------------------------------------------

const GROUPS = [
  { GroupID: 7, Title: 'Second', Weight: 2 },
  { GroupID: 3, Title: 'First', Weight: 1 },
];
const CLIENTS = [
  Client({ UUID: 'loose', Hostname: 'LOOSE', GroupID: null, Weight: 0 }),
  Client({ UUID: 'b2', Nickname: 'B2', Hostname: 'X', GroupID: 7, Weight: 2 }),
  Client({ UUID: 'b1', Hostname: 'B1', GroupID: 7, Weight: 1 }),
  Client({
    UUID: 'a1',
    GroupID: 3,
    Weight: 9,
    DisplayList: [Display(1, 10, 10, { Primary: true }), Display(2, 10, 10)],
  }),
  Client({ UUID: 'old', Hostname: 'OLD', GroupID: 3, RemoteDesktop: null }),
  Client({
    UUID: 'wayland',
    GroupID: 3,
    RemoteDesktop: Report({ Available: false, Reason: 'wayland' }),
    RemoteDesktopSeen: true,
  }),
  Client({ UUID: 'off', Hostname: 'OFF', GroupID: 7, Weight: 3, Online: false }),
  Client({
    UUID: 'left',
    Hostname: 'LEFT',
    GroupID: 99,
    Weight: 5,
    Online: false,
    RemoteDesktop: null,
    RemoteDesktopSeen: true,
  }),
  Client({ UUID: 'sdk', Hostname: 'SDK', Integrated: true, RemoteDesktop: null }),
];

test('the wall has the clients with Remote Desktop, in the order of the main window', () => {
  const Tiles = BuildWallTiles(CLIENTS, GROUPS, new Map(Object.entries({ a1: 2, b1: 5 })), true);
  assert.deepEqual(
    Tiles.map(({ UUID, Name, Group, Screen, Offline }) => [UUID, Name, Group, Screen, Offline]),
    [
      ['a1', 'a1', 'First', 2, false],
      ['b1', 'B1', 'Second', 1, false],
      ['b2', 'B2', 'Second', 1, false],
      ['loose', 'LOOSE', 'No Group', 1, false],
      // Offline, and its screen could be seen when it was last here.
      ['left', 'LEFT', 'No Group', 1, true],
    ]
  );
  assert.deepEqual(BuildWallTiles(CLIENTS, GROUPS, new Map(), false), []);
});

test("a tile shows the client's Multiview screen, and opens its Remote Desktop screen", () => {
  const DisplayList = [1, 2, 3].map((Number) => Display(Number, 10, 10, { Primary: Number === 1 }));
  const Shown = (Extra, Picked) => {
    const Entry = Client({ UUID: 'a', DisplayList, ...Extra });
    const [Tile] = BuildWallTiles([Entry], [], new Map(Picked ? [['a', Picked]] : []), true);
    return [Tile.Screen, Tile.LiveScreen];
  };
  assert.deepEqual(Shown({}), [1, 1]);
  assert.deepEqual(Shown({ MultiviewScreen: 2, RemoteDesktopScreen: 3 }), [2, 3]);
  assert.deepEqual(Shown({ RemoteDesktopScreen: 3 }), [1, 3]);
  // None of its own for Remote Desktop: what is on the tile.
  assert.deepEqual(Shown({ MultiviewScreen: 2 }), [2, 2]);
  // Picked on the tile: that is the one meant, for both.
  assert.deepEqual(Shown({ MultiviewScreen: 2, RemoteDesktopScreen: 3 }, 1), [1, 1]);
  // Not connected at the moment.
  assert.deepEqual(Shown({ MultiviewScreen: 9, RemoteDesktopScreen: 9 }), [1, 1]);
});

test('a tile says what is wrong with a client that is degraded, and only while it is online', () => {
  const Faulty = { Degraded: true, DegradedWarnings: ['QLab is not running'] };
  const Tiles = BuildWallTiles(
    [
      Client({ UUID: 'bad', ...Faulty }),
      Client({ UUID: 'gone', Online: false, RemoteDesktopSeen: true, ...Faulty }),
      Client({ UUID: 'fine', Degraded: false, DegradedWarnings: [] }),
    ],
    [],
    new Map(),
    true
  );
  assert.deepEqual(
    Tiles.map(({ UUID, Degraded, Warnings }) => [UUID, Degraded, Warnings]),
    [
      ['bad', true, ['QLab is not running']],
      ['gone', false, []],
      ['fine', false, []],
    ]
  );
  assert.equal(WarningLabel(['Low Disk Space']), 'Low Disk Space');
  assert.equal(WarningLabel(['Low Disk Space', 'USB', 'CPU']), 'Low Disk Space +2');
  assert.equal(WarningLabel([' ']), 'Degraded');
});

test('a client whose key is a different one keeps its tile, until the new key has brought it back', () => {
  const Alone = { EncryptionKeyChange: { Addresses: ['10.0.0.9'], Alone: true } };
  const Held = { ...Alone, RemoteDesktop: Report({ Available: false, Reason: 'unencrypted' }) };
  const Refused = { Online: false, RemoteDesktop: null, EncryptionBlock: 'key' };
  const Shown = (Extra, { Resetting = false, Enabled = true } = {}) => {
    const Entry = Client({ UUID: 'a', Degraded: true, DegradedWarnings: ['USB'], ...Extra });
    const [Tile] = BuildWallTiles([Entry], [], new Map(), Enabled, () => Resetting);
    return Tile ? [Tile.Key, Tile.Offline, Tile.Degraded] : null;
  };
  assert.deepEqual(Shown(Held), ['different', false, false]);
  assert.deepEqual(Shown({ ...Refused, RemoteDesktopSeen: true }), ['different', true, false]);
  // Its screen could not be seen with any key.
  assert.equal(Shown({ ...Held, RemoteDesktop: Report({ Available: false }) }), null);
  assert.equal(Shown(Refused), null);
  assert.equal(Shown(Held, { Enabled: false }), null);
  // The client itself is here as well: this is another machine.
  assert.deepEqual(Shown({ EncryptionKeyChange: { ...Alone.EncryptionKeyChange, Alone: false } }), [
    null,
    false,
    true,
  ]);

  const Resetting = { Resetting: true };
  for (const Step of [
    Held,
    Refused,
    { Online: false, RemoteDesktop: null },
    { RemoteDesktop: null },
  ]) {
    assert.equal(Shown(Step, Resetting)[0], 'reset');
  }
  assert.deepEqual(Shown({}, Resetting), [null, false, true]);
  const Off = Report({ Available: false, Reason: 'client-disabled' });
  assert.equal(Shown({ RemoteDesktop: Off }, Resetting), null);
  assert.equal(Shown({ RemoteDesktop: null }, { ...Resetting, Enabled: false }), null);

  const Tiles = BuildWallTiles([Client({ UUID: 'a', ...Held })], [], new Map(), true);
  const Drawn = { Width: 320, Height: 180, Scale: 1 };
  assert.equal(BuildWallRequest(Tiles, new Set(['a']), 1000, Drawn), null);
});

// --- Which of them, and in what order ---

const WallTag = (TagID, Slug, Scope) => ({
  TagID,
  Slug,
  Colour: 0,
  Icon: 'tag',
  Scope: { Workspace: false, Groups: [], Clients: [], Tags: [], ...Scope },
});
const WALL_SHOW = {
  Groups: [
    { GroupID: 7, Title: 'Second', Slug: 'second', Weight: 2 },
    { GroupID: 3, Title: 'First', Slug: 'first', Weight: 1 },
  ],
  Tags: [
    WallTag(1, 'qlab', { Clients: ['b1', 'loose'] }),
    WallTag(2, 'racks', { Groups: [7] }),
    WallTag(3, 'both', { Tags: [1, 2] }),
    WallTag(4, 'nobody', {}),
  ],
  Clients: new Map(CLIENTS.map((Entry) => [Entry.UUID, Entry])),
};
const None = { Groups: [], Tags: [], Clients: [] };
const AllWallTiles = () => BuildWallTiles(CLIENTS, WALL_SHOW.Groups, new Map(), true);

test('the filter shows what any of the picked groups, tags and clients has', () => {
  const Shown = (Filter, Show = WALL_SHOW) =>
    FilterWallTiles(AllWallTiles(), { ...None, ...Filter }, Show).map((Tile) => Tile.UUID);
  const All = ['a1', 'b1', 'b2', 'loose', 'left'];
  assert.deepEqual(Shown({}), All);
  assert.deepEqual(Shown({ Groups: ['second'] }), ['b1', 'b2']);
  // In no group, or in one that is gone.
  assert.deepEqual(Shown({ Groups: [''] }), ['loose', 'left']);
  assert.deepEqual(Shown({ Tags: ['qlab'] }), ['b1', 'loose']);
  assert.deepEqual(Shown({ Tags: ['both'] }), ['b1', 'b2', 'loose']);
  assert.deepEqual(Shown({ Tags: ['qlab'], Groups: ['first'], Clients: ['left'] }), [
    'a1',
    'b1',
    'loose',
    'left',
  ]);
  // Picked in another show: there is nothing of it here.
  assert.deepEqual(Shown({ Groups: ['foh'], Tags: ['video'], Clients: ['elsewhere'] }), All);
  // Here, and its screen cannot be seen: the others do not come back for that.
  assert.deepEqual(Shown({ Clients: ['old'] }), []);
  assert.deepEqual(Shown({ Tags: ['nobody'] }), []);
});

test('what can be picked says how many clients it has, and what a client is shown by', () => {
  const Filter = TogglePick(TogglePick(None, 'Tags', 'qlab', true), 'Clients', 'a1', true);
  const { Groups, Tags, Clients, Picked } = BuildWallChoices(AllWallTiles(), Filter, WALL_SHOW);
  const Line = ({ Label, Detail, On, Fixed }) => [Label, Detail, On, Fixed];
  assert.deepEqual(Groups.map(Line), [
    ['First', '1', false, false],
    ['Second', '2', false, false],
    ['No Group', '2', false, false],
  ]);
  assert.deepEqual(Tags.map(Line), [
    ['QLAB', '2', true, false],
    ['RACKS', '2', false, false],
    ['BOTH', '3', false, false],
  ]);
  assert.deepEqual(Clients.map(Line), [
    ['a1', '', true, false],
    ['B1', 'QLAB', true, true],
    ['B2', '', false, false],
    ['LOOSE', 'QLAB', true, true],
    ['LEFT', '', false, false],
  ]);
  assert.equal(Picked, 2);
  assert.deepEqual(
    TogglePick(TogglePick(Filter, 'Tags', 'qlab', false), 'Clients', 'a1', false),
    None
  );
});

test('the tiles can be put in another order', () => {
  const Tile = (UUID, Fields) => ({
    UUID,
    Name: UUID,
    Group: 'No Group',
    GroupKey: '',
    IP: '',
    ...Fields,
  });
  const Order = (Tiles, Sort) => SortWallTiles(Tiles, Sort).map((Entry) => Entry.UUID);
  const Tiles = [
    Tile('Stage 10', { Group: 'Video', GroupKey: 'v', IP: '10.0.0.9' }),
    Tile('stage 2', { Offline: true, IP: '10.0.0.10' }),
    Tile('Audio', { Group: 'Video', GroupKey: 'v', Degraded: true }),
    Tile('Lights', { Group: 'Lights', GroupKey: 'l', IP: '9.0.0.1' }),
  ];
  assert.deepEqual(Order(Tiles, 'default'), ['Stage 10', 'stage 2', 'Audio', 'Lights']);
  assert.deepEqual(Order(Tiles, 'name'), ['Audio', 'Lights', 'stage 2', 'Stage 10']);
  assert.deepEqual(Order(Tiles, 'group'), ['Lights', 'Audio', 'Stage 10', 'stage 2']);
  assert.deepEqual(Order(Tiles, 'problems'), ['stage 2', 'Audio', 'Stage 10', 'Lights']);
  assert.deepEqual(Order(Tiles, 'ip'), ['Lights', 'Stage 10', 'stage 2', 'Audio']);
});

test('only the tiles on screen are asked for, at the size they are drawn', () => {
  const Tiles = BuildWallTiles(CLIENTS, GROUPS, new Map([['a1', 2]]), true);
  const Drawn = { Width: 300, Height: 169, Scale: 1.5 };
  assert.deepEqual(BuildWallRequest(Tiles, new Set(['b1', 'a1', 'left', 'gone']), 500, Drawn), {
    Tiles: [
      { UUID: 'a1', ScreenNumber: 2 },
      { UUID: 'b1', ScreenNumber: 1 },
    ],
    IntervalMs: 500,
    // In steps, so that a window being resized does not ask anew for each pixel.
    MaxWidth: 480,
    // As high as it is wide: a picture is cut to fill its tile, not fitted into it.
    MaxHeight: 480,
  });
  assert.equal(BuildWallRequest(Tiles, new Set(), 5, Drawn), null);
  assert.equal(BuildWallRequest(Tiles, new Set(['a1']), 5, { ...Drawn, Width: 0 }), null);
  const Many = Array.from({ length: 250 }, (_, Index) => ({ ...Tiles[0], UUID: `t${Index}` }));
  const All = new Set(Many.map((Tile) => Tile.UUID));
  assert.equal(BuildWallRequest(Many, All, 1, Drawn).Tiles.length, 200);
});

test('what the wall remembers is checked when it is read', () => {
  const Default = {
    Columns: 4,
    Filter: { Groups: [], Tags: [], Clients: [] },
    Sort: 'default',
  };
  assert.deepEqual(ParseWallSettings(null), Default);
  assert.deepEqual(ParseWallSettings('{nonsense'), Default);
  assert.deepEqual(
    ParseWallSettings(
      '{"IntervalSeconds":2,"Columns":13,"Screens":{"a":0,"b":"2"},"Sort":"x","Filter":{"Tags":[1]}}'
    ),
    Default
  );
  const Kept = {
    Columns: 12,
    Filter: { Groups: ['foh', ''], Tags: ['qlab'], Clients: ['a'] },
    Sort: 'problems',
  };
  assert.deepEqual(ParseWallSettings(JSON.stringify(Kept)), Kept);
});

test("the popover has what the client's tile in the main window says and this one does not", () => {
  const { BuildWallDetails } = require('../dist-test/UI/js/app/lib/remote-desktop-wall-details');
  const All = { Name: true, Group: true, Warnings: true };
  const Scope = (Clients) => ({ Workspace: false, Groups: [], Clients, Tags: [] });
  const Tags = [
    { TagID: 1, Slug: 'foh', Scope: Scope(['a']) },
    { TagID: 2, Slug: 'secret', Scope: Scope(['a']), Display: 'hidden' },
    { TagID: 3, Slug: 'other', Scope: Scope(['b']) },
  ];
  const Online = Client({
    Nickname: 'Media 1',
    Hostname: 'PC-7',
    IP: '10.0.0.5',
    Version: '3.32.1',
    Vitals: { CPU: { UsagePercentage: 1.57 }, Ram: { UsagePercentage: '49.56' } },
  });
  const Said = (Of, Shows = All, Key = null) => {
    const Details = BuildWallDetails(Of, { Group: 'Racks', Key }, Tags, Shows, 75_000);
    const { Rows, Meters, Warnings, Tags: Badges } = Details;
    return {
      Rows: Rows.map(({ Label, Value }) => `${Label}: ${Value}`),
      Meters: Meters.map(({ Label, Percent }) => `${Label} ${Percent}`),
      Warnings,
      Tags: Badges.map((Tag) => Tag.Slug),
    };
  };
  assert.deepEqual(Said(Online), {
    Rows: ['Hostname: PC-7', 'IP Address: 10.0.0.5', 'Version: v3.32.1'],
    Meters: ['CPU 2', 'RAM 50'],
    Warnings: [],
    Tags: ['foh'],
  });
  // What the tile has no room for just now is said here.
  const Faulty = { ...Online, Nickname: 'PC-7', Degraded: true, DegradedWarnings: ['A', 'B'] };
  const Small = Said(Faulty, { Name: false, Group: false, Warnings: false });
  assert.deepEqual(Small.Rows.slice(0, 3), ['Name: PC-7', 'Group: Racks', 'IP Address: 10.0.0.5']);
  assert.deepEqual(Small.Warnings, ['A', 'B']);
  const Gone = Said({ ...Faulty, Online: false, LastSeen: 10_000, IP: null });
  assert.deepEqual(Gone.Rows.slice(0, 2), ['Status: Offline 00:01:05', 'IP Address: Unknown']);
  assert.deepEqual([Gone.Meters, Gone.Warnings], [[], []]);
  assert.equal(Said({ ...Online, Initialising: true }).Rows[0], 'Status: Starting Up');
  assert.match(
    Said(Online, All, 'different').Warnings.join(),
    /not the one on record.*reset the key/
  );
  assert.deepEqual(Said(Online, All, 'reset').Warnings, []);
});

// --- The toolbar -------------------------------------------------------------------

test('the toggle says View and Control, whichever of them is on', (t) => {
  const { CreateViewerParts } = require('../dist-test/UI/js/app/lib/remote-desktop-markup');
  const { DrawToolbar } = require('../dist-test/UI/js/app/lib/remote-desktop-toolbar');
  const Before = globalThis.document;
  t.after(() => (globalThis.document = Before));
  // A page in as much as it takes: every part is made of its own text in the markup.
  const Part = (textContent = '') => {
    const Attributes = {};
    return {
      textContent,
      Attributes,
      options: [],
      classList: { toggle: (Class, On) => Class === 'd-none' && (Attributes.gone = On) },
      style: { setProperty: () => undefined },
      dataset: {},
      append: () => undefined,
      querySelector: () => null,
      setAttribute: (Name, Value) => (Attributes[Name] = Value),
      querySelectorAll: () => [],
      replaceChildren: () => undefined,
      parentElement: {},
    };
  };
  globalThis.document = {
    createElement: () => ({
      innerHTML: '',
      querySelector(Selector) {
        const Name = /"(.*)"/.exec(Selector)[1];
        const Found = new RegExp(`<button[^>]*data-rd="${Name}"[^>]*>([^<]*)<`).exec(
          this.innerHTML
        );
        return Part(Found?.[1]);
      },
    }),
  };
  const Extra = {
    Screens: [],
    Shown: null,
    Quality: 'auto',
    Preset: null,
    LetGoKeys: 'X',
    Shortcuts: [],
  };
  for (const [Control, Asked, Pressed] of [
    ['off', false, ['true', 'false']],
    ['asked', true, ['false', 'true']],
    ['on', false, ['false', 'true']],
  ]) {
    const Parts = CreateViewerParts();
    DrawToolbar(Parts, View({ Control }), { ...Extra, Asked });
    const Buttons = [Parts.View, Parts.Control];
    assert.deepEqual(
      Buttons.map((Button) => Button.textContent),
      ['View', 'Control']
    );
    // What types on the client is there only for whoever controls it.
    assert.equal(Parts.Typing.Attributes.gone, Control === 'off');
    assert.deepEqual(
      Buttons.map((Button) => Button.Attributes['aria-pressed']),
      Pressed
    );
  }
});
