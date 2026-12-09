const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CreateRefusalTracker,
  NormaliseAddress,
  REFUSAL_THRESHOLD,
  REFUSAL_WINDOW_MS,
  REFUSAL_HOLD_MS,
} = require('../dist/Modules/SecureTransport/certificate-refusals');

// Telling a client that refuses this server's certificate from anything else
// that opens a TLS connection and leaves: it is the same address doing it
// again and again.

const T0 = 1_800_000_000_000;

test('one abandoned connection is nothing; the same address again soon is a refusal', () => {
  const Tracker = CreateRefusalTracker();
  assert.equal(REFUSAL_THRESHOLD, 2);
  assert.equal(Tracker.Note('10.0.0.21', T0), false);
  assert.equal(Tracker.IsRefusing('10.0.0.21', T0), false);
  assert.equal(Tracker.Note('10.0.0.21', T0 + 5_000), true);
  assert.equal(Tracker.IsRefusing('10.0.0.21', T0 + 5_000), true);
  // And it stays one for as long as it keeps at it.
  assert.equal(Tracker.Note('10.0.0.21', T0 + 60_000), true);
});

test('addresses are counted apart', () => {
  const Tracker = CreateRefusalTracker();
  assert.equal(Tracker.Note('10.0.0.21', T0), false);
  assert.equal(Tracker.Note('10.0.0.22', T0 + 1), false);
  assert.equal(Tracker.Note('10.0.0.22', T0 + 2), true);
  assert.equal(Tracker.IsRefusing('10.0.0.21', T0 + 2), false);
});

test('two that are far apart are two separate ones', () => {
  const Tracker = CreateRefusalTracker();
  Tracker.Note('10.0.0.21', T0);
  assert.equal(Tracker.Note('10.0.0.21', T0 + REFUSAL_WINDOW_MS + 1), false);
  assert.equal(Tracker.Note('10.0.0.21', T0 + REFUSAL_WINDOW_MS + 2), true);
});

test('an address that stops is no longer refusing after a while', () => {
  const Tracker = CreateRefusalTracker();
  Tracker.Note('10.0.0.21', T0);
  Tracker.Note('10.0.0.21', T0 + 1);
  assert.equal(Tracker.IsRefusing('10.0.0.21', T0 + REFUSAL_HOLD_MS), true);
  assert.equal(Tracker.IsRefusing('10.0.0.21', T0 + 1 + REFUSAL_HOLD_MS + 1), false);
});

test('an address that connects properly starts from nothing', () => {
  const Tracker = CreateRefusalTracker();
  Tracker.Note('10.0.0.21', T0);
  Tracker.Note('10.0.0.21', T0 + 1);
  Tracker.Forget('::ffff:10.0.0.21');
  assert.equal(Tracker.IsRefusing('10.0.0.21', T0 + 2), false);
  assert.equal(Tracker.Note('10.0.0.21', T0 + 3), false);
});

test('an IPv4 address is the same address however the socket spells it', () => {
  assert.equal(NormaliseAddress('::ffff:10.0.0.21'), '10.0.0.21');
  assert.equal(NormaliseAddress('::FFFF:10.0.0.21'), '10.0.0.21');
  assert.equal(NormaliseAddress(' 10.0.0.21 '), '10.0.0.21');
  assert.equal(NormaliseAddress('FE80::1'), 'fe80::1');
  assert.equal(NormaliseAddress('::ffff:abcd'), '::ffff:abcd');
  assert.equal(NormaliseAddress(null), '');
  const Tracker = CreateRefusalTracker();
  Tracker.Note('::ffff:10.0.0.21', T0);
  assert.equal(Tracker.Note('10.0.0.21', T0 + 1), true);
  assert.equal(Tracker.Note('', T0), false);
});

test('what it remembers is bounded, and the busiest addresses are the ones kept', () => {
  const Tracker = CreateRefusalTracker();
  Tracker.Note('10.9.9.9', T0);
  Tracker.Note('10.9.9.9', T0 + 1);
  for (let i = 0; i < 600; i += 1) {
    Tracker.Note(`10.1.${Math.floor(i / 250)}.${i % 250}`, T0 + 2 + i);
    // Still at it, so never the oldest.
    if (i % 100 === 0) Tracker.Note('10.9.9.9', T0 + 2 + i);
  }
  assert.equal(Tracker.IsRefusing('10.9.9.9', T0 + 700), true);
  // The first of the crowd has been dropped: it counts from one again.
  assert.equal(Tracker.Note('10.1.0.0', T0 + 701), false);
});
