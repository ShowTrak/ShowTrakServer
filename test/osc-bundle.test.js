// A real OSC bundle, over UDP.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadOSC } = require('../test-support/osc-harness');

test('a real OSC bundle runs its messages', async () => {
  const osc = require('node-osc');
  let instance;
  class Local extends osc.Server {
    constructor(_p, _h, cb) {
      super(0, '127.0.0.1', cb);
      instance = this;
    }
  }
  const { broadcastEvents } = loadOSC({ 'node-osc': { Server: Local } });
  await new Promise((r) => setTimeout(r, 100));
  const client = new osc.Client('127.0.0.1', instance._sock.address().port);
  const send = (m) => new Promise((r) => client.send(m, r));
  await send(new osc.Message('/API/Group/main/RunScript/script1'));
  await new Promise((r) => setTimeout(r, 150));
  const plain = broadcastEvents.length;
  broadcastEvents.length = 0;
  await send(new osc.Bundle(['/API/Group/main/RunScript/script1']));
  await new Promise((r) => setTimeout(r, 150));
  client.close();
  instance.close();
  assert.ok(plain > 0, 'control: the plain message works');
  assert.ok(broadcastEvents.length > 0, 'the bundle produced no action and no traffic entry');
});

test('a message that never finishes does not hold up the rest of its bundle', async () => {
  const { OSC, handlers } = loadOSC();
  const Started = [];
  OSC.CreateRoute('/Test/Dead', () => {
    Started.push('dead');
    return new Promise(() => {});
  });
  OSC.CreateRoute('/Test/Alive', async () => {
    Started.push('alive');
    return true;
  });
  void handlers.bundle({ elements: [['/Test/Dead'], { elements: [['/Test/Alive']] }] }, {});
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(Started, ['dead', 'alive']);
});
