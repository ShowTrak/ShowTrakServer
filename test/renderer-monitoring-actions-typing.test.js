const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { installHowl } = require('./helpers/renderer-stubs');
const { installMiniDom } = require('../test-support/renderer-mini-dom');

// Typing the value of a monitor's action, and what is then asked and sent.
//
// The part of the view that holds the field is redrawn on every key (the star
// beside it follows the value) and on every status push. It used to be replaced
// whole, which took the focus with it: "12" became "1", the question did not say
// so, and preset 1 went on air.

const page = installMiniDom('MONITOR_HISTORY_TIMELINES');
installHowl();
// A notification is taken away after five seconds; the run need not wait for it.
const KeepAliveTimeout = global.setTimeout;
global.setTimeout = (...Args) => KeepAliveTimeout(...Args).unref();

const cssPart = (Name) =>
  fs.readFileSync(path.join(__dirname, '..', 'src', 'UI', 'css', 'parts', Name), 'utf8');

const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const State = require(path.join(APP, 'state/index.js'));
const Actions = require(path.join(APP, 'monitoring-actions.js'));
const { RenderMonitoringHistoryModal } = require(path.join(APP, 'monitoring-history-modal.js'));
const { InitNumberSteppers } = require(path.join(APP, 'number-steppers.js'));
// It puts every number field on the page in a wrapper of its own.
InitNumberSteppers();
Actions.WireMonitoringActions(RenderMonitoringHistoryModal);

const field = (Key, Label = Key, Type = 'number', More = {}) => ({ Key, Label, Type, ...More });
const action = (ID, Label, Params, Destructive = true) => ({
  ID,
  Label,
  Icon: 'camera',
  Group: 'Main',
  Destructive,
  Params,
});
const INPUTS = [
  { value: '31', label: 'Digital 1' },
  { value: '32', label: 'Digital 2' },
];
const RECALL = action('preset.recall', 'Recall Preset', [field('Preset')]);
const SNAPSHOT = action('snapshot.load', 'Load Snapshot', [
  field('Bank', 'Snapshot bank', 'string'),
  field('Snapshot'),
  field('Ramp', 'Ramp (seconds)'),
]);
const UNMUTE = action('input.unmute', 'Unmute Input', [field('Channel', 'Input number')], false);
const INPUT = action('input.set', 'Set Input', [field('Input', 'Input', 'string')]);

let Sent = [];
let Pushes = 0;

/** Put a monitor with one check on show; `Check` overrides what its last probe said. */
function show(Check = {}) {
  Pushes += 1;
  State.setMonitoringTargets([
    {
      TargetID: 1,
      Nickname: 'ptz-camera',
      Online: true,
      Checks: [
        {
          CheckID: 10,
          TargetID: 1,
          Method: 'ptz',
          Address: '10.0.0.5',
          Online: true,
          LastChecked: Pushes,
          // Another reply time every push, so the Status tab is drawn anew.
          LastLatencyMs: Pushes,
          ActionOptions: {},
          ...Check,
        },
      ],
    },
  ]);
  RenderMonitoringHistoryModal();
  page.settle();
}

function open() {
  Sent = [];
  Actions.ResetActionParamDrafts();
  State.setMonitoringMethodsCache([
    { ID: 'ptz', Name: 'PTZ Camera', Actions: [RECALL, SNAPSHOT, UNMUTE, INPUT] },
  ]);
  State.setMonitoringActionFavourites([]);
  State.setMonitorHistoryModalContext({ type: 'target', id: 1 });
  global.window.API = {
    RunMonitoringAction: async (...Args) => {
      Sent.push(Args[3]);
      return [null, { Total: 1, Succeeded: 1, Failed: 0, Results: [{ Success: true }] }];
    },
  };
  page.focus(null);
  page.Host.innerHTML = '';
  show();
}

const PLACES = [
  { Name: 'the menu on the Status tab', Param: 'monitor-action-param', Run: 'monitor-action-btn' },
  {
    Name: 'the Actions tab',
    Param: 'monitor-group-action-param',
    Run: 'monitor-group-action-btn',
  },
];
const fieldOf = (Place, Action, Key) =>
  page.find(`.${Place.Param}[data-action-id="${Action.ID}"][data-param-key="${Key}"]`);
const runOf = (Place, Action) => page.find(`.${Place.Run}[data-action-id="${Action.ID}"]`);

for (const Place of PLACES) {
  test(`both digits of a preset arrive in ${Place.Name}`, async () => {
    open();
    page.focus(fieldOf(Place, RECALL, 'Preset'));
    page.key('1');
    page.key('2');
    assert.equal(fieldOf(Place, RECALL, 'Preset').value, '12');

    const Pressed = page.fire(runOf(Place, RECALL), 'click');
    assert.equal(page.question(), 'Recall Preset 12 on "ptz-camera"?');
    page.confirm();
    await Pressed;
    assert.deepEqual(Sent, [{ Preset: '12' }]);
  });

  test(`a status push between two digits leaves the field alone in ${Place.Name}`, () => {
    open();
    const Field = fieldOf(Place, RECALL, 'Preset');
    page.focus(Field);
    page.key('1');
    // Online to degraded and offline: both tabs are drawn differently.
    show({ Degraded: true, LastError: 'Lens warning' });
    show({ Online: false });
    page.key('2');
    assert.equal(Field.parentElement.className, 'st-number');
    assert.equal(document.activeElement, Field, 'the same field still has the focus');
    assert.equal(fieldOf(Place, RECALL, 'Preset'), Field);
    assert.equal(Field.value, '12');

    // What is around the field is up to date all the same.
    assert.match(page.Host.innerHTML, /cannot reach the device/);
    assert.equal(runOf(Place, RECALL).hasAttribute('disabled'), true);
    // Left alone while it was in use, the field catches up once it is not.
    page.focus(null);
    show({ Online: false });
    assert.equal(fieldOf(Place, RECALL, 'Preset').hasAttribute('disabled'), true);
    assert.equal(fieldOf(Place, RECALL, 'Preset').value, '12');
  });

  test(`the question names every value given in ${Place.Name}`, async () => {
    open();
    page.focus(fieldOf(Place, SNAPSHOT, 'Bank'));
    for (const Key of 'Main') page.key(Key);
    page.focus(fieldOf(Place, SNAPSHOT, 'Snapshot'));
    page.key('4');
    page.key('0');
    const Pressed = page.fire(runOf(Place, SNAPSHOT), 'click');
    assert.equal(
      page.question(),
      'Load Snapshot - Snapshot bank Main, Snapshot 40 on "ptz-camera"?'
    );
    page.confirm();
    await Pressed;
    assert.deepEqual(Sent, [{ Bank: 'Main', Snapshot: '40', Ramp: '' }]);
  });

  test(`what was asked about is what is sent from ${Place.Name}`, async () => {
    open();
    show({ ActionOptions: { Input: INPUTS } });
    const Pressed = page.fire(runOf(Place, INPUT), 'click');
    const Question = page.question();
    // The device reports another list while the question is open.
    show({ ActionOptions: { Input: INPUTS.slice(1) } });
    page.confirm();
    await Pressed;
    assert.deepEqual(Sent, [{ Input: '31' }]);
    assert.equal(Question, 'Set Input - Digital 1 on "ptz-camera"?');
  });

  test(`an action that asks nothing still asks nothing in ${Place.Name}`, async () => {
    open();
    page.focus(fieldOf(Place, UNMUTE, 'Channel'));
    page.key('1');
    page.key('2');
    const Before = page.questions();
    await page.fire(runOf(Place, UNMUTE), 'click');
    assert.equal(page.questions(), Before);
    assert.deepEqual(Sent, [{ Channel: '12' }]);
  });
}

for (const Place of PLACES) {
  test(`a picked input that goes from the list still shows and is sent in ${Place.Name}`, async () => {
    open();
    show({ ActionOptions: { Input: INPUTS } });
    const Field = fieldOf(Place, INPUT, 'Input');
    Field.value = '32';
    await page.fire(Field, 'change');
    show({ ActionOptions: { Input: [{ value: '11', label: 'RGB 1' }] } });
    assert.equal(fieldOf(Place, INPUT, 'Input').value, '32');
    assert.match(fieldOf(Place, INPUT, 'Input').textContent, /32 \(not reported\)/);
    const Pressed = page.fire(runOf(Place, INPUT), 'click');
    page.confirm();
    await Pressed;
    assert.deepEqual(Sent, [{ Input: '32' }]);
  });
}

test('leaving the field to press the run button does not swap the button away', async () => {
  open();
  const Place = PLACES[0];
  page.focus(fieldOf(Place, RECALL, 'Preset'));
  page.key('1');
  const Field = fieldOf(Place, RECALL, 'Preset');
  // Something that would be drawn differently by now.
  State.MonitoringTargets[0].Checks[0].LastLatencyMs = 999;
  const Run = runOf(Place, RECALL);
  await page.fire(Field, 'change');
  assert.equal(runOf(Place, RECALL), Run);
});

test('a field whose action is gone is taken away with it', () => {
  open();
  page.focus(fieldOf(PLACES[0], RECALL, 'Preset'));
  page.key('1');
  State.setMonitoringMethodsCache([{ ID: 'ptz', Name: 'PTZ Camera', Actions: [UNMUTE] }]);
  show();
  assert.equal(fieldOf(PLACES[0], RECALL, 'Preset'), null);
  assert.equal(document.activeElement, document.body);
});

test('the question reads like the action it is about', () => {
  const { DescribeActionWithParams } = require(path.join(APP, 'monitoring-actions-model.js'));
  const describe = (Action, Params, Options = []) =>
    DescribeActionWithParams(Action, Params, () => Options);
  assert.equal(describe(RECALL, { Preset: 12 }), 'Recall Preset 12');
  assert.equal(describe(RECALL, { Preset: '' }), 'Recall Preset');
  assert.equal(describe(UNMUTE, { Channel: '3' }), 'Unmute Input 3');
  assert.equal(
    describe(action('take', 'Take', [field('Screen')]), { Screen: '2' }),
    'Take - Screen 2'
  );
  // A picked value reads as its label, and a word is not said twice.
  assert.equal(
    describe(action('mute', 'Mute Channel', [field('Channel')]), { Channel: 'a' }, [
      { value: 'a', label: 'Channel A' },
    ]),
    'Mute Channel A'
  );
  assert.equal(
    describe(
      action('mute', 'Mute Output', [field('Channel', 'Output channel')]),
      { Channel: '3' },
      [{ value: '3', label: 'Channel 3' }]
    ),
    'Mute Output - Channel 3'
  );
});

test('a very long value scrolls inside the question and leaves its buttons on screen', () => {
  const Rule = /\.confirm-toast-msg \{([^}]*)\}/.exec(cssPart('04-1-confirm-dialogs.css'))[1];
  assert.match(Rule, /max-height: 50vh;/);
  assert.match(Rule, /overflow-y: auto;/);
  assert.match(Rule, /overflow-wrap: anywhere;/);
});

test('an action with several fields gives them a line under its name, kept while typing', () => {
  open();
  const Place = PLACES[0];
  const rowOf = (Action) => runOf(Place, Action).parentElement;
  assert.equal(rowOf(RECALL).className, 'monitor-action has-params');
  assert.equal(rowOf(SNAPSHOT).className, 'monitor-action has-params has-many-params');
  page.focus(fieldOf(Place, SNAPSHOT, 'Snapshot'));
  page.key('4');
  assert.equal(rowOf(SNAPSHOT).className, 'monitor-action has-params has-many-params');
  // A name wraps instead of making the menu scroll sideways.
  const Css = cssPart('05-6-check-actions-levels.css');
  assert.match(Css, /\n\.monitor-action-label \{[^}]*overflow-wrap: anywhere;/);
  assert.doesNotMatch(/\n\.monitor-action-label \{[^}]*/.exec(Css)[0], /nowrap/);
});

test('the mouse wheel has no spin button to step an action value with, in either place', () => {
  // The browser steps a focused number field through its spin button, hidden or
  // not; only one that is not drawn at all leaves the wheel to the page.
  const Css = cssPart('05-6-check-actions-levels.css');
  const Rule = /([^{}]*)\{\s*display: none;\s*\}/g;
  const Selectors = [...Css.matchAll(Rule)].map((Match) => Match[1]).join();
  for (const Place of PLACES) {
    assert.ok(Selectors.includes(`.${Place.Param}::-webkit-inner-spin-button`), Place.Name);
  }
});
