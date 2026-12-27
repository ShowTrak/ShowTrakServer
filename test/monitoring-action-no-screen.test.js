// A LivePremier action that names no screen is refused wherever it comes from: the
// real action catalogue behind OSC, HTTP (the same routes), /sdk, and the channel
// the desktop and the Web UI run and star actions through.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const { loadOSC } = require('../test-support/osc-harness');
const { loadControlService } = require('../test-support/control-service-harness');

const dist = (...Parts) => path.join(__dirname, '..', 'dist', 'Modules', ...Parts);
const quiet = new Proxy({}, { get: () => () => {} });
const Methods = loadWithMocks(dist('MonitoringMethods', 'index.js'), {
  '../Logger': { CreateLogger: () => quiet },
});
const Real = { '../MonitoringMethods': Methods };
const LP = 'analogway-livepremier';

test('OSC and HTTP refuse a Take or a Load Memory that names no screen', async () => {
  const { handlers, actionCalls, broadcastEvents } = loadOSC(Real);
  const Errors = () =>
    broadcastEvents.filter(([Event, , Level]) => Event === 'Notify' && Level === 'error');
  const Base = `/API/Monitor/proj-sl/${LP}`;
  for (const Message of [
    [`${Base}/transition.take`],
    [`${Base}/transition.take`, ''],
    [`${Base}/memory.program/5`],
    [`${Base}/memory.preview`, 5, ''],
  ]) {
    const Before = Errors().length;
    await handlers.message(Message);
    assert.equal(Errors().length, Before + 1, Message.join(' '));
    assert.match(Errors().at(-1)[1], /needs a value for Screen/);
  }
  assert.deepEqual(actionCalls, []);
  await handlers.message([`${Base}/transition.take`, 2]);
  await handlers.message([`${Base}/memory.program/5`, 2, 3]);
  assert.deepEqual(
    actionCalls.map(([, , ActionID, Params]) => [ActionID, Params]),
    [
      ['transition.take', { Screen: 2 }],
      ['memory.program', { Memory: '5', Screens: [2, 3] }],
    ]
  );
});

test('/sdk, the desktop and the Web UI refuse them too, and they cannot be starred', async () => {
  const IPC = loadWithMocks(dist('IPCValidation', 'index.js'), Real);
  const Validation = IPC.Manager;
  for (const Params of [{}, { Screen: '' }, null]) {
    assert.throws(
      () => Validation.MonitoringActionParams(LP, 'transition.take', Params),
      /Screen must be a number/
    );
  }
  assert.throws(
    () => Validation.MonitoringActionParams(LP, 'memory.program', { Memory: '5', Screens: '' }),
    /Screens must be numbers/
  );

  const { ControlService, actionCalls } = loadControlService({ ...Real, '../IPCValidation': IPC });
  const Take = await ControlService.RunMonitorAction('proj-sl', LP, 'transition.take', '');
  assert.deepEqual([Take.ok, Take.detail], [false, 'Take: Screen must be a number']);
  const Load = await ControlService.RunMonitorAction('proj-sl', LP, 'memory.program', '5');
  assert.deepEqual(
    [Load.ok, Load.detail],
    [false, 'Load Memory to Program: Screens must be numbers']
  );
  assert.deepEqual(actionCalls, []);
});
