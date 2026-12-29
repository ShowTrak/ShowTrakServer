const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Covers the Send Keys menu of a Remote Desktop session: which combinations a
// client's system gets, and what is sent for one.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const {
  SECURE_ATTENTION,
  SHORTCUTS,
  ShortcutEvents,
  ShortcutsFor,
} = require('../dist-test/UI/js/app/lib/remote-desktop-shortcuts.js');
const { RemoteDesktopInput } = require('../dist-test/UI/js/app/lib/remote-desktop-input.js');

const Down = (c) => ({ t: 'k', c, d: true });
const Up = (c) => ({ t: 'k', c, d: false });
const Everything = Object.values(SHORTCUTS).flat();
const Sent = Everything.filter((Entry) => Entry.Codes !== SECURE_ATTENTION);

const KEYS = [
  ...['Escape', 'Tab', 'Space', 'Delete', 'ArrowUp', 'F2', 'F4'],
  ...['ControlLeft', 'ShiftLeft', 'AltLeft', 'MetaLeft'],
  ...['KeyD', 'KeyE', 'KeyF', 'KeyP', 'KeyQ', 'KeyR', 'KeyT', 'KeyW'],
];

test('every key in the menu is one the client can press', (t) => {
  const Used = new Set(Sent.flatMap((Entry) => Entry.Codes.split(' ')));
  assert.deepEqual([...Used].sort(), [...KEYS].sort());
  // The list above against the client's own table, where that is at hand.
  const Table = path.join(__dirname, '../../ShowTrakClient/native/remote-desktop/src/keys.rs');
  if (!fs.existsSync(Table)) return t.diagnostic('no ShowTrakClient beside this folder');
  const Known = new Set(
    [...fs.readFileSync(Table, 'utf8').matchAll(/\bkey\("(\w+)"/g)].map((Match) => Match[1])
  );
  assert.deepEqual(
    KEYS.filter((Code) => !Known.has(Code)),
    []
  );
});

test('the menu goes by the system of the client', () => {
  assert.equal(ShortcutsFor('Windows')[0].Codes, SECURE_ATTENTION);
  assert.equal(ShortcutsFor('macOS')[0].Keys, 'Cmd+Tab');
  assert.equal(ShortcutsFor('Linux').at(-1).Codes, 'ControlLeft AltLeft Delete');
  for (const Unknown of [null, undefined, '', 'Integrated']) {
    assert.deepEqual(ShortcutsFor(Unknown), []);
  }
  // Only Windows has a key combination that no keyboard event can make.
  assert.equal(Everything.length - Sent.length, 1);
});

test('the modifiers go down first, and everything comes up again in reverse', () => {
  assert.deepEqual(ShortcutEvents('ControlLeft ShiftLeft Escape'), [
    ...[Down('ControlLeft'), Down('ShiftLeft'), Down('Escape')],
    ...[Up('Escape'), Up('ShiftLeft'), Up('ControlLeft')],
  ]);
  for (const { Keys, Codes } of Sent) {
    const Order = Codes.split(' ');
    const Modifiers = Order.map((Code) => /^(Control|Shift|Alt|Meta)/.test(Code));
    assert.ok(Modifiers.slice(0, -1).every(Boolean), `${Keys}: modifiers first`);
    assert.equal(Order.length, Keys.split('+').length, Keys);
    const Held = new Set();
    for (const { c, d } of ShortcutEvents(Codes)) d ? Held.add(c) : Held.delete(c);
    assert.equal(Held.size, 0, `${Keys}: nothing stays down`);
  }
});

test('a modifier the operator holds does not mix in, and is not left down', () => {
  const Messages = [];
  const Input = new RemoteDesktopInput((Events) => Messages.push(Events), 'linux', {
    Now: () => 0,
    After: () => () => undefined,
  });
  const Shift = { code: 'ShiftLeft', key: 'Shift', shiftKey: true };
  const Plain = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
  Input.KeyDown({ ...Plain, ...Shift });
  Messages.length = 0;
  Input.Shortcut('AltLeft Tab');
  assert.deepEqual(Messages.flat(), [
    Up('ShiftLeft'),
    ...[Down('AltLeft'), Down('Tab'), Up('Tab'), Up('AltLeft')],
  ]);
  // Letting go of it afterwards, or of the Enter that chose the entry, is nothing new.
  Messages.length = 0;
  Input.KeyUp({ ...Plain, code: 'ShiftLeft', key: 'Shift' });
  Input.KeyDown({ ...Plain, code: 'Enter', key: 'Enter', repeat: true });
  Input.KeyUp({ ...Plain, code: 'Enter', key: 'Enter' });
  assert.deepEqual(Messages.flat(), []);
});
