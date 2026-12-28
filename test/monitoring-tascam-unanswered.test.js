// An MX-8A that takes a connection and the login, and then answers nothing: the
// state units are in shortly before they drop off the network. It accepts one
// connection, so with levels on a tile the connection in the way is ShowTrak's own.
const test = require('node:test');
const assert = require('node:assert/strict');
const { load, withUnit, target } = require('../test-support/tascam-mx8a-harness');

const TILE = { ShowTileLevels: true, TileChannels: ['out:1'], Timeout: 700 };

test('a unit that stops answering behind our own levels connection is not healthy', async () => {
  const M = load();
  // Slow to let a closed connection go, as such a unit is.
  await withUnit({ single: true, releaseMs: 4000, mute: true }, async (unit) => {
    const Target = target(unit.port, TILE);
    const frames = [];
    const stop = M.StartLiveLevels(Target, (f) => frames.push(f));
    // The first check rides on the levels connection. The next finds it closed and
    // the unit still holding it: "Another User Already Connected".
    for (let n = 1; n <= 3; n++) {
      const r = await M.Run(Target);
      assert.equal(r.Degraded, true, `check ${n}: ${JSON.stringify(r)}`);
      assert.match(r.DegradedReason, /did not finish|stopped answering/);
      assert.doesNotMatch(M.Debug(r, Target), /Another controller/);
    }
    const Pressed = await M.RunAction(Target, 'output.mute', { Channel: 1 });
    assert.equal(Pressed.Success, false);
    assert.doesNotMatch(Pressed.Error, /Another controller/);
    assert.match(Pressed.Error, /not answer|stopped answering/);
    stop();
    assert.equal(
      frames.find((f) => /Another controller/.test(f.Message)),
      undefined
    );
  });
});

test('a unit that never lets our levels connection log in is not healthy either', async () => {
  const M = load();
  await withUnit({ single: true, silentOn: '' }, async (unit) => {
    const Target = target(unit.port, TILE);
    const stop = M.StartLiveLevels(Target, () => {});
    const r = await M.Run(Target);
    assert.equal(r.Success, true, 'it did accept the connection');
    assert.equal(r.Degraded, true);
    assert.match(r.DegradedReason, /stopped answering/);
    assert.match(M.Debug(r, Target), /does not answer/);
    const Pressed = await M.RunAction(Target, 'identify', {});
    assert.match(Pressed.Error, /stopped answering on it\. The command was not sent/);
    assert.equal(unit.stats.connections, 1, 'no second connection was tried');
    stop();
  });
});
