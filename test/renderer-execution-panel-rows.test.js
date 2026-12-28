// The rows of the execution panel (client-list-execution-rows.ts). A row is made once
// and patched after that, so what it shows has to follow the panel: a script run that
// was alone when its row was made says which script it is once a deployment, or a
// run of another script, is listed with it. A run that waits says what for.
//
// A small fake page that answers only what the rows ask of it (no jsdom, by decision).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');

const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const WAITING = 'Queued: waiting for script deployment';

function fakeNode() {
  const classes = new Set();
  const attributes = new Map();
  const parts = new Map();
  const node = {
    className: '',
    textContent: '',
    title: '',
    innerHTML: '',
    dataset: {},
    style: { setProperty() {} },
    children: [],
    parentElement: null,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name),
    },
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: (name) => attributes.get(name) ?? null,
    contains: (other) => node.children.includes(other),
    appendChild(child) {
      child.parentElement = node;
      node.children.push(child);
    },
    remove() {
      const siblings = node.parentElement.children;
      siblings.splice(siblings.indexOf(node), 1);
    },
    // A part of the row: there when the row's markup holds it, the same one each time.
    querySelector(selector) {
      if (!node.innerHTML.includes(selector.replace(/^[.[]|\]$/g, ''))) return null;
      if (!parts.has(selector)) parts.set(selector, fakeNode());
      return parts.get(selector);
    },
  };
  return node;
}

function openList() {
  global.document = { createElement: fakeNode, querySelector: () => null };
  const { RenderExecutionList } = loadWithMocks(path.join(APP, 'client-list-execution-rows.js'), {
    './state': { ScriptList: [] },
    './utils': { Safe: (value) => String(value) },
  });
  const list = fakeNode();
  // The rows as the operator reads them: the script's name where the row shows it, the
  // small text, and what hovering over that says.
  const read = (el, Request) => {
    const chip = el.querySelector('[data-script-chip]');
    const named =
      el.innerHTML.includes(`title="${Request.Script.Name}"`) &&
      !(chip && chip.classList.contains('d-none'));
    const inline = el.querySelector('[data-inline]');
    const hover = inline.title ? ` (hover: ${inline.title})` : '';
    return `${named ? `${Request.Script.Name}: ` : ''}${inline.textContent}${hover}`;
  };
  return {
    // Which rows give their text a line of its own, below the names.
    noted: () => list.children.map((el) => el.classList.contains('has-note')),
    show(oneScript, ...rows) {
      RenderExecutionList(list, null, rows, oneScript, () => {});
      return list.children.map((el) =>
        read(
          el,
          rows.find((Request) => Request.RequestID === el.getAttribute('data-request-id'))
        )
      );
    },
  };
}

const row = (RequestID, Name, Status, StatusText, Error = null) => ({
  RequestID,
  Status,
  Progress: 0,
  StatusText,
  Timer: { Start: 1000, End: null, Duration: null },
  Client: { UUID: 'u-1', Nickname: 'PC 1', Hostname: null },
  Script: { ID: Name, Name },
  Error,
});

test('a run that was listed alone names its script once a deployment is listed with it', () => {
  const list = openList();
  const Refused = row('1', 'Cues', 'Failed', 'Failed', 'Not started: no file');
  // Alone, under a panel title that names the script.
  assert.deepEqual(list.show('Cues', row('1', 'Cues', 'Pending', 'Queued')), ['Queued']);
  // The deployment that goes first is listed with it: which row is which?
  assert.deepEqual(
    list.show(null, Refused, row('2', 'Deploying Scripts', 'Failed', 'Failed', 'no file')),
    ['Cues: Not started: no file (hover: Not started: no file)', 'Deploying Scripts: '],
    'the run that was refused does not say which script it is'
  );
  // And alone again, once the deployment row has been cleared.
  assert.deepEqual(list.show('Cues', Refused), [
    'Not started: no file (hover: Not started: no file)',
  ]);
});

test('a run that waits for a deployment says so, and in full when the row cuts it off', () => {
  const list = openList();
  assert.deepEqual(
    list.show(
      null,
      row('1', 'Deploying Scripts', 'Pending', 'Pending'),
      row('2', 'Cues', 'Pending', WAITING)
    ),
    ['Deploying Scripts: Queued', `Cues: ${WAITING} (hover: ${WAITING})`]
  );
  // One that only waits for its turn has no more to say than the row shows.
  assert.deepEqual(list.show('Cues', row('3', 'Cues', 'Pending', 'Queued')), ['Queued']);
});

test('a reason or a waiting text goes below the names, and a reason is there in full', () => {
  const list = openList();
  const Reason = `Not started: the latest version of this script could not be deployed (${'x'.repeat(200)})`;
  const [refused] = list.show(
    null,
    row('1', 'Cues', 'Failed', 'Failed', Reason),
    row('2', 'Cues', 'Pending', WAITING),
    row('3', 'Cues', 'Pending', 'Queued')
  );
  assert.equal(refused, `Cues: ${Reason} (hover: ${Reason})`);
  assert.deepEqual(list.noted(), [true, true, false]);
  // Once it no longer waits, the row is an ordinary one again.
  list.show('Cues', row('2', 'Cues', 'Pending', 'Queued'));
  assert.deepEqual(list.noted(), [false]);
});
