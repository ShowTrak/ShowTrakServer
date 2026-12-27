// A LivePremier Take that names no screen is refused wherever it comes from, while a
// Load Memory without one loads to screen 1. The real action catalogue behind OSC, HTTP (the same routes), /sdk, and the channel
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

test('OSC and HTTP refuse a Take that names no screen, and load a memory to screen 1', async () => {
  const { handlers, actionCalls, broadcastEvents } = loadOSC(Real);
  const Errors = () =>
    broadcastEvents.filter(([Event, , Level]) => Event === 'Notify' && Level === 'error');
  const Base = `/API/Monitor/proj-sl/${LP}`;
  for (const Message of [[`${Base}/transition.take`], [`${Base}/transition.take`, '']]) {
    const Before = Errors().length;
    await handlers.message(Message);
    assert.equal(Errors().length, Before + 1, Message.join(' '));
    assert.match(Errors().at(-1)[1], /needs a value for Screen/);
  }
  assert.deepEqual(actionCalls, []);
  await handlers.message([`${Base}/transition.take`, 2]);
  await handlers.message([`${Base}/memory.program/5`, 2, 3]);
  await handlers.message([`${Base}/memory.program/5`]);
  await handlers.message([`${Base}/memory.preview`, 5, '']);
  assert.deepEqual(
    actionCalls.map(([, , ActionID, Params]) => [ActionID, Params]),
    [
      ['transition.take', { Screen: 2 }],
      ['memory.program', { Memory: '5', Screens: [2, 3] }],
      ['memory.program', { Memory: '5' }],
      ['memory.preview', { Memory: 5 }],
    ]
  );
});

test('/sdk, the desktop and the Web UI do the same, for a starred action too', async () => {
  const IPC = loadWithMocks(dist('IPCValidation', 'index.js'), Real);
  const Validation = IPC.Manager;
  for (const Params of [{}, { Screen: '' }, null]) {
    assert.throws(
      () => Validation.MonitoringActionParams(LP, 'transition.take', Params),
      /Screen must be a number/
    );
  }
  for (const Params of [{ Memory: '5' }, { Memory: '5', Screens: '' }]) {
    assert.deepEqual(Validation.MonitoringActionParams(LP, 'memory.program', Params).Screens, [
      '1',
    ]);
  }
  // What the action's form opens with.
  const Load = Methods.Manager.GetAction(LP, 'memory.program').Params[1];
  assert.deepEqual([Load.Default, !!Load.Required], [[1], false]);

  const { ControlService, actionCalls } = loadControlService({ ...Real, '../IPCValidation': IPC });
  const Take = await ControlService.RunMonitorAction('proj-sl', LP, 'transition.take', '');
  assert.deepEqual([Take.ok, Take.detail], [false, 'Take: Screen must be a number']);
  assert.deepEqual(actionCalls, []);
  // Companion has one Value field, which is the memory.
  const Sent = await ControlService.RunMonitorAction('proj-sl', LP, 'memory.program', '5');
  assert.equal(Sent.ok, true, Sent.detail);
  assert.deepEqual(actionCalls.at(-1)[3].Screens, ['1']);
});
