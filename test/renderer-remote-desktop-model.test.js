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
  QualityLabel,
  QUALITIES,
  ScreenOptions,
} = require('../dist-test/UI/js/app/lib/remote-desktop-model');
const { REMOTE_DESKTOP_QUALITY_NAMES } = require('../dist-test/common/remote-desktop');
const {
  BuildWallModel,
  BuildWallRequest,
  IntervalLabel,
  ParseWallSettings,
} = require('../dist-test/UI/js/app/lib/remote-desktop-wall-model');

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
    HasKeyboard: true,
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
  assert.equal(
    FormatFigures({ Fps: 29.6, Kbps: 1240.4, LatencyMs: 45.2 }),
    '30 fps \u00b7 1,240 kbit/s \u00b7 45 ms'
  );
  assert.equal(FormatFigures({ Fps: 0, Kbps: 0, LatencyMs: null }), '0 fps \u00b7 0 kbit/s');
  assert.equal(FormatFigures(null), '');
  assert.equal(FormatFigures({ Fps: 30, Kbps: 1240, LatencyMs: 45 }, true), '30 fps \u00b7 45 ms');
});

test('a session only shows the screen until the client grants control', () => {
  const Viewing = View();
  assert.deepEqual([Viewing.Status, Viewing.InControl], ['View only', false]);
  assert.equal(Viewing.CanTakeControl, true);
  assert.equal(View({ Control: 'asked' }).InControl, false);
  const Holding = View({ Control: 'on' });
  assert.equal(Holding.InControl, true);
  assert.equal(Holding.Status, 'In control. Ctrl+Alt+Shift+X lets go.');
  assert.match(View({ Control: 'on', HasKeyboard: false }).Status, /Click the picture to type/);
  assert.match(Viewing.ControlHelp, /mouse and keyboard.*Ctrl\+Alt\+Shift\+X lets go/);
  // The floating controls say only what somebody there has to know.
  const Note = (Changes) => View(Changes).Note;
  assert.equal(Viewing.Note, null);
  assert.equal(Note({ Control: 'asked' }).Text, 'Asking for control...');
  assert.deepEqual([Holding.Note.Text, Holding.Note.Passing], ['Ctrl+Alt+Shift+X lets go', true]);
  const Clicked = Note({ Control: 'on', HasKeyboard: false });
  assert.deepEqual([Clicked.Text, Clicked.Passing], ['Click the picture to type', false]);
  const Elevated = Note({
    Control: 'on',
    Desktop: { desktop: 'normal', visible: true, elevated: true },
  });
  assert.match(Elevated.Text, /^Runs as administrator\. /);
  assert.match(Elevated.Title, /^The program in front runs as administrator\. /);
  assert.equal(Elevated.Passing, false);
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
    assert.match(Model.Status, Words);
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
  const { Status } = View({ Client: Without, Control: 'on', Desktop });
  assert.match(Status, /runs as administrator/);
  assert.match(Status, /needs the desktop service/);
  assert.match(View({ Control: 'on', Desktop }).Status, /Reconnect to control it/);
  assert.equal(View({ Client: Without, Desktop }).Status, 'View only');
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
    const { Overlay, Status, CanDisconnect } = View(Input);
    return [Overlay.Kind, Overlay.Text, Overlay.Button?.Label ?? null, CanDisconnect, Status];
  };
  // It can be called off.
  const Busy = ['busy', 'Connecting...', null, true, ''];
  assert.deepEqual(Shown({ State: 'connecting' }), Busy);
  assert.deepEqual(Shown({ State: 'waiting' }), Busy);
  // What the operator did themselves needs no explaining.
  const Over = ['ended', 'Disconnected', 'Connect', false, ''];
  assert.deepEqual(Shown({ State: 'idle' }), Over);
  assert.deepEqual(Shown({ State: 'ended' }), Over);
  const Notice = 'The client went offline.';
  assert.deepEqual(Shown({ State: 'ended', Notice }), ['ended', Notice, 'Connect', false, '']);
  assert.equal(View().Overlay, null);
});

test('a client that cannot be shown says why, but an open session is left alone', () => {
  const Offline = Client({ Online: false });
  const Notice = 'The client went offline.';
  const Ended = View({ Client: Offline, State: 'ended', Notice });
  assert.equal(Ended.Blocked, 'This client is offline.');
  assert.deepEqual([Ended.Overlay.Text, Ended.Status], [Notice, '']);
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
  Client({ UUID: 'off', Hostname: 'OFF', GroupID: 99, Online: false }),
  Client({ UUID: 'sdk', Hostname: 'SDK', Integrated: true, RemoteDesktop: null }),
];

test('the wall has the order of the main window, and lists apart what it cannot show', () => {
  const Model = BuildWallModel(CLIENTS, GROUPS, { a1: 2, b1: 5 }, true);
  assert.deepEqual(
    Model.Tiles.map(({ UUID, Name, Group, Screen }) => [UUID, Name, Group, Screen]),
    [
      ['a1', 'a1', 'First', 2],
      ['b1', 'B1', 'Second', 1],
      ['b2', 'B2', 'Second', 1],
      ['loose', 'LOOSE', 'No Group', 1],
    ]
  );
  // A program that uses the SDK has no screen, and is not listed as lacking one.
  assert.deepEqual(Model.Unavailable, [
    {
      UUID: 'old',
      Name: 'OLD',
      Group: 'First',
      Reason: 'Remote Desktop needs ShowTrak Client 3.32.1 or newer.',
    },
    { UUID: 'off', Name: 'OFF', Group: 'No Group', Reason: 'This client is offline.' },
  ]);
  assert.equal(BuildWallModel(CLIENTS, GROUPS, {}, false).Tiles.length, 0);
});

test('only the tiles on screen are asked for, at the size they are drawn', () => {
  const { Tiles } = BuildWallModel(CLIENTS, GROUPS, { a1: 2 }, true);
  const Drawn = { Width: 300, Height: 169, Scale: 1.5 };
  assert.deepEqual(BuildWallRequest(Tiles, new Set(['b1', 'a1', 'gone']), 5, Drawn), {
    Tiles: [
      { UUID: 'a1', ScreenNumber: 2 },
      { UUID: 'b1', ScreenNumber: 1 },
    ],
    IntervalSeconds: 5,
    // In steps, so that a window being resized does not ask anew for each pixel.
    MaxWidth: 480,
    MaxHeight: 256,
  });
  assert.equal(BuildWallRequest(Tiles, new Set(), 5, Drawn), null);
  assert.equal(BuildWallRequest(Tiles, new Set(['a1']), 5, { ...Drawn, Width: 0 }), null);
  const Many = Array.from({ length: 250 }, (_, Index) => ({ ...Tiles[0], UUID: `t${Index}` }));
  const All = new Set(Many.map((Tile) => Tile.UUID));
  assert.equal(BuildWallRequest(Many, All, 1, Drawn).Tiles.length, 200);
});

test('what the wall remembers is checked when it is read', () => {
  const Default = {
    IntervalSeconds: 2,
    Size: 'medium',
    ShowUnavailable: false,
    Screens: {},
  };
  assert.deepEqual(ParseWallSettings(null), Default);
  assert.deepEqual(ParseWallSettings('{nonsense'), Default);
  assert.deepEqual(
    ParseWallSettings('{"IntervalSeconds":0.1,"Size":"huge","Screens":{"a":0,"b":"2"}}'),
    Default
  );
  const Kept = { IntervalSeconds: 30, Size: 'large', ShowUnavailable: true, Screens: { a: 2 } };
  assert.deepEqual(ParseWallSettings(JSON.stringify(Kept)), Kept);
  assert.equal(IntervalLabel(1), 'Every second');
  assert.equal(IntervalLabel(10), 'Every 10 seconds');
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
      classList: { toggle: () => undefined },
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
    assert.deepEqual(
      Buttons.map((Button) => Button.Attributes['aria-pressed']),
      Pressed
    );
  }
});
