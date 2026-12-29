const test = require('node:test');
const assert = require('node:assert/strict');

// What a window may ask of Remote Desktop, and above all what it may send to a
// client's mouse and keyboard (Modules/IPCValidation/remote-desktop-validators).

const { Manager } = require('../dist/Modules/IPCValidation');
const Input = (...Events) => Manager.RemoteDesktopInput(Events);
const UUID = '8b1f4d6e-2c3a-4f5b-9d7e-1a2b3c4d5e6f';

test('every kind of input event is passed on, and nothing else of it', () => {
  const Good = [
    { t: 'm', x: 0.25, y: 0.75 },
    { t: 'b', b: 0, d: true, x: 0, y: 1 },
    { t: 'b', b: 4, d: false, x: 1, y: 0 },
    { t: 'w', dx: 0, dy: -1.5 },
    { t: 'k', c: 'KeyA', d: true },
    { t: 'k', c: 'ShiftLeft', d: false },
    { t: 'k', c: 'F12', d: true },
    { t: 'x', s: 'Héllo\n\ttab 😀' },
  ];
  assert.deepEqual(Input(...Good), Good);
  assert.deepEqual(Input({ t: 'm', x: 0, y: 0, extra: 'no', __proto__: { b: 1 } }), [
    { t: 'm', x: 0, y: 0 },
  ]);
});

test('numbers are kept within what they mean', () => {
  assert.deepEqual(Input({ t: 'm', x: -3, y: 1.0001 }), [{ t: 'm', x: 0, y: 1 }]);
  assert.deepEqual(Input({ t: 'w', dx: 1e9, dy: -1e9 }), [{ t: 'w', dx: 100, dy: -100 }]);
});

test('an event that is not what it says is left out, and the rest go on', () => {
  const Release = { t: 'k', c: 'ControlLeft', d: false };
  const Bad = [
    null,
    'm',
    7,
    [],
    {},
    { t: 'z' },
    { t: 'm', x: NaN, y: 0 },
    { t: 'm', x: '0.5', y: 0 },
    { t: 'm', x: Infinity, y: 0 },
    { t: 'm', x: 0 },
    { t: 'b', b: 5, d: true, x: 0, y: 0 },
    { t: 'b', b: -1, d: true, x: 0, y: 0 },
    { t: 'b', b: 0.5, d: true, x: 0, y: 0 },
    { t: 'b', b: 0, d: 1, x: 0, y: 0 },
    { t: 'b', b: 0, d: true },
    { t: 'w', dx: 0, dy: 0 },
    { t: 'w', dx: null, dy: 1 },
    { t: 'k', c: 'KeyA' },
    { t: 'k', c: '', d: true },
    { t: 'k', c: 'Key A', d: true },
    { t: 'k', c: 'constructor', d: true },
    { t: 'k', c: 'K'.repeat(33), d: true },
    { t: 'k', c: ['KeyA'], d: true },
    { t: 'x', s: '' },
    { t: 'x', s: 'x'.repeat(4097) },
    { t: 'x', s: { toString: () => 'rm' } },
  ];
  for (const Event of Bad) {
    assert.deepEqual(Input(Event, Release), [Release], JSON.stringify(Event));
  }
});

test('text keeps whole characters only', () => {
  assert.deepEqual(Input({ t: 'x', s: 'a\uD83Db\uDE00c\0d' }), [{ t: 'x', s: 'abcd' }]);
  assert.deepEqual(Input({ t: 'x', s: '\uD83D' }), [], 'nothing left of it');
  assert.equal(Input({ t: 'x', s: '😀'.repeat(2048) })[0].s.length, 4096);
});

test('one message carries so many events and no more', () => {
  const Many = Array.from({ length: 300 }, () => ({ t: 'm', x: 0, y: 0 }));
  assert.equal(Manager.RemoteDesktopInput(Many).length, 256);
  // Holes, and an array that lies about its length, cost nothing.
  assert.deepEqual(Manager.RemoteDesktopInput(new Array(4e9)), []);
  for (const Bad of [null, undefined, 'mmm', { length: 3 }, 7]) {
    assert.deepEqual(Manager.RemoteDesktopInput(Bad), []);
  }
});

test('how to open a session', () => {
  const Options = Manager.RemoteDesktopOpenOptions;
  const Nothing = { ScreenNumber: null, Quality: null };
  assert.deepEqual(Options(undefined), Nothing);
  assert.deepEqual(Options({}), Nothing);
  assert.deepEqual(Options({ ScreenNumber: 2, Quality: 'auto', Token: 'x' }), {
    ScreenNumber: 2,
    Quality: 'auto',
  });
  for (const Bad of [
    'sharp',
    [],
    { ScreenNumber: 0 },
    { ScreenNumber: 65 },
    { ScreenNumber: '1' },
    { ScreenNumber: 1.5 },
    { Quality: 'ultra' },
    { Quality: 'constructor' },
    { Quality: {} },
  ]) {
    assert.throws(() => Options(Bad), Error, JSON.stringify(Bad));
  }
  assert.equal(Manager.RemoteDesktopQuality('minimal'), 'minimal');
  for (const Bad of ['', null, 'Sharp', ['sharp']]) {
    assert.equal(Manager.RemoteDesktopQuality(Bad), null);
  }
});

test('what the wall shows', () => {
  const Wall = Manager.RemoteDesktopWall;
  const Good = { Tiles: [{ UUID }], IntervalSeconds: 2, MaxWidth: 320, MaxHeight: 180 };
  assert.equal(Wall(null), null);
  assert.deepEqual(Wall(Good), {
    Tiles: [{ UUID, ScreenNumber: null }],
    IntervalMs: 2000,
    MaxWidth: 320,
    MaxHeight: 180,
  });
  // Never quicker than once a second, nor larger than a tile.
  const Greedy = Wall({ ...Good, IntervalSeconds: 0.001, MaxWidth: 99999, MaxHeight: 1 });
  assert.deepEqual([Greedy.IntervalMs, Greedy.MaxWidth, Greedy.MaxHeight], [1000, 1280, 64]);
  assert.equal(Wall({ ...Good, IntervalSeconds: 1e9 }).IntervalMs, 300_000);
  for (const Bad of [
    7,
    {},
    { ...Good, Tiles: 'all' },
    { ...Good, Tiles: [null] },
    { ...Good, Tiles: [{ UUID: '' }] },
    { ...Good, Tiles: [{ UUID, ScreenNumber: -1 }] },
    { ...Good, Tiles: Array.from({ length: 201 }, () => ({ UUID })) },
    { ...Good, IntervalSeconds: 'soon' },
    { ...Good, MaxWidth: NaN },
    { ...Good, MaxHeight: 0 },
  ]) {
    assert.throws(() => Wall(Bad), Error, JSON.stringify(Bad).slice(0, 80));
  }
});
