// The Web UI's `window.API` when the connection drops while requests are out.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { createWebApi } = require(
  path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'web-api-shim.js')
);

/** A Socket.IO client whose requests are answered by hand. */
function connect() {
  const Bus = new EventEmitter();
  const Requests = [];
  const API = createWebApi({
    on: (Event, Handler) => Bus.on(Event, Handler),
    off: (Event, Handler) => Bus.off(Event, Handler),
    connect() {},
    disconnect() {},
    emit: (_Event, Channel, Args, Ack) => Requests.push({ Channel, Args, Ack }),
  });
  return { API, Requests, drop: () => Bus.emit('disconnect', 'transport close') };
}

test('a save that is out when the connection drops ends with an error', async () => {
  const { API, Requests, drop } = connect();
  const Save = API.UpdateMonitoringTarget(1, { Nickname: 'Projector' });
  await Promise.resolve();
  drop();
  const [Err, Value] = await Save;
  assert.match(Err, /connection to the server dropped/);
  assert.equal(Value, null);

  // The next one goes out and is answered as usual.
  const Again = API.UpdateMonitoringTarget(1, { Nickname: 'Projector' });
  await Promise.resolve();
  Requests.at(-1).Ack({ result: [null, { TargetID: 1 }] });
  assert.deepEqual(await Again, [null, { TargetID: 1 }]);
});

test('a read that has no place for an error is rejected, not answered with one', async () => {
  const { API, Requests, drop } = connect();
  const Read = API.GetMonitoringTarget('1');
  const Answered = API.GetAllMonitoringTargets();
  await Promise.resolve();
  Requests.at(-1).Ack({ result: [] });
  drop();
  await assert.rejects(Read, /connection to the server dropped/);
  assert.deepEqual(await Answered, [], 'one that was answered stays answered');
});
