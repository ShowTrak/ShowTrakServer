// The FreeKiosk Monitoring cards of a bulk edit, over the server's own list of
// readings and the settings a new terminal starts with.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BuildDefaultAlarmSettings,
  BuildFreeKioskAlarmFields,
} = require('../dist/Modules/FreeKiosk/alarm-fields');
const { FREEKIOSK_METRICS, FREEKIOSK_METRIC_GROUPS } = require('../dist/Modules/FreeKiosk/metrics');
const { FieldLookup } = require('../dist-test/UI/js/app/lib/bulk-edit-fields');
const Kiosk = require('../dist-test/UI/js/app/lib/bulk-edit-kiosk');
const { PlanBulkEdit } = require('../dist-test/UI/js/app/lib/bulk-edit-plan');
const { KioskMonitoringSections } = require('../dist-test/UI/js/app/lib/bulk-edit-settings');

const Catalogue = {
  Metrics: FREEKIOSK_METRICS,
  AlarmFields: BuildFreeKioskAlarmFields(),
  Groups: FREEKIOSK_METRIC_GROUPS,
};

/** Three terminals, each with its own settings over the usual ones. */
function open(...Own) {
  const Kiosks = [0, 1, 2].map((n) => ({
    UUID: `k${n + 1}`,
    Nickname: `Tablet ${n + 1}`,
    Settings: { ...BuildDefaultAlarmSettings(), ...Own[n] },
  }));
  const Targets = {
    Clients: [],
    SdkClients: [],
    Monitors: [],
    Checks: [],
    Dummies: [],
    Kiosks,
    Count: 3,
  };
  const Fields = KioskMonitoringSections(Targets, { FreeKiosk: Catalogue }).flatMap(
    (Section) => Section.Fields
  );
  const Draft = new Map();
  const Sections = Kiosk.KioskMonitorSections(Catalogue, Fields);
  const section = (Key) => Sections.find((Section) => Section.Key === Key);
  const row = (Key) =>
    Sections.flatMap((Section) => Section.Rows).find((Row) => Row.Metric.Key === Key);
  return {
    Draft,
    Sections,
    section,
    row,
    state: (Key) => Kiosk.SummariseKioskRow(row(Key), Draft, FieldLookup(Fields, Draft)),
    set: (Key, Part, Value) => Kiosk.SetKioskCondition(row(Key), Part, Draft, Value),
    /** The settings each terminal is sent, by terminal. */
    saved: () =>
      Object.fromEntries(
        PlanBulkEdit({
          Targets,
          Fields,
          Items: [],
          Tags: [],
          Edits: { Settings: Draft, Tags: new Map(), Items: new Map() },
        }).map((Job) => [Job.Steps[0].UUID, Job.Steps[0].Settings])
      ),
  };
}

test('every reading that can alert is offered, in the sections of a terminal', () => {
  const { Sections } = open();
  const Offered = Sections.flatMap((Section) => Section.Rows.map((Row) => Row.Metric.Key));
  const Alarmable = FREEKIOSK_METRICS.filter((Metric) => Metric.Operators.length);
  assert.deepEqual(Offered.sort(), Alarmable.map((Metric) => Metric.Key).sort());
  const Locked = Sections.filter((Section) => !Section.Toggle).map((Section) => Section.Key);
  assert.deepEqual(
    Locked,
    FREEKIOSK_METRIC_GROUPS.filter((Group) => Group.Fixed).map((Group) => Group.Key)
  );
});

test('the Monitor toggle goes round and ends where it began', () => {
  const { Draft, section } = open({ G_Network_On: false });
  const State = () => Kiosk.SummariseKioskSection(section('Network'), Draft).State;
  const Seen = [State()];
  for (let i = 0; i < 3; i++) {
    Kiosk.CycleKioskSection(section('Network'), Draft);
    Seen.push(State());
  }
  assert.deepEqual(Seen, ['some', 'on', 'off', 'some']);
  assert.equal(Draft.size, 0);
});

test('a threshold is the one of the terminals that use it', () => {
  const { state } = open({ A_battery_level_On: true, A_battery_level_V: 55 });
  const Before = state('battery_level');
  assert.equal(Before.Checked, 'some');
  assert.equal(Before.Values.V, '55');
  const Two = open(
    { A_battery_level_On: true, A_battery_level_V: 55 },
    { A_battery_level_On: true, A_battery_level_V: 30 }
  );
  assert.equal(Two.state('battery_level').Values.V, null, 'the two that use one differ');
});

test('setting a threshold monitors it everywhere, and saves what each one lacks', () => {
  const { set, state, saved } = open({ A_battery_level_On: true, A_battery_level_V: 55 });
  set('battery_level', 'V', '40');
  assert.equal(state('battery_level').Checked, true);
  assert.deepEqual(saved(), {
    k1: { A_battery_level_V: 40 },
    k2: { A_battery_level_On: true, A_battery_level_V: 40 },
    k3: { A_battery_level_On: true, A_battery_level_V: 40 },
  });
});

test('ticking a condition keeps every threshold that is there', () => {
  const { set, state, saved } = open({ A_battery_level_On: true, A_battery_level_V: 55 });
  set('battery_level', 'On', true);
  assert.equal(state('battery_level').Values.V, null, 'they will differ');
  assert.deepEqual(saved(), {
    k2: { A_battery_level_On: true },
    k3: { A_battery_level_On: true },
  });
});

test('an emptied threshold is a change of mind, or the usual one', () => {
  const Mixed = open({ A_battery_level_On: true, A_battery_level_V: 55 });
  Mixed.set('battery_level', 'V', '40');
  Mixed.set('battery_level', 'V', '');
  assert.equal(Mixed.Draft.has('KioskSetting_A_battery_level_V'), false);
  const Shared = open(...Array(3).fill({ A_battery_level_On: true, A_battery_level_V: 55 }));
  Shared.set('battery_level', 'V', '');
  const Usual = BuildDefaultAlarmSettings().A_battery_level_V;
  assert.equal(Shared.saved().k1.A_battery_level_V, Usual);
});

test('the operator decides which thresholds there are', () => {
  const { set, state, saved } = open();
  assert.deepEqual(
    [state('screen_brightness').ShowLimit, state('screen_brightness').ShowUpper],
    [true, false]
  );
  set('screen_brightness', 'Op', 'outside');
  assert.equal(state('screen_brightness').ShowUpper, true);
  set('screen_brightness', 'V2', '90');
  set('screen_brightness', 'Op', 'below');
  assert.equal(state('screen_brightness').ShowUpper, false);
  assert.equal('A_screen_brightness_V2' in saved().k1, false, 'and only those are saved');
});

test('letting a section go saves the switch alone, whatever was set in it', () => {
  const { Draft, section, set, saved } = open();
  set('battery_level', 'V', '40');
  Kiosk.CycleKioskSection(section('Battery'), Draft);
  assert.deepEqual(saved().k1, { G_Battery_On: false });
  Kiosk.ResetKioskSection(section('Battery'), Draft);
  assert.deepEqual(saved(), {});
});

test('a threshold out of range is refused in words', () => {
  const { set, state } = open();
  set('battery_level', 'V', '140');
  assert.match(state('battery_level').Error, /^Enter a number from 0 to 100$/);
});
