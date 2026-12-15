const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// src/common/client-platform.ts: the operating system a client reports, read
// the same way by the server (which scripts to send, whether a software update
// can be sent at all) and by the renderer (what the Update Manager offers).

const { NormalizeClientPlatform, IsManualUpdatePlatform, MANUAL_UPDATE_PLATFORM_MESSAGE } = require(
  path.join(__dirname, '..', 'dist', 'common', 'client-platform.js')
);

test('released clients report exactly Windows, macOS or Linux', () => {
  assert.equal(NormalizeClientPlatform('Windows'), 'Windows');
  assert.equal(NormalizeClientPlatform('macOS'), 'macOS');
  assert.equal(NormalizeClientPlatform('Linux'), 'Linux');
});

test('the reported string is read loosely: any case, padding, a distribution by name', () => {
  assert.equal(NormalizeClientPlatform(' WINDOWS 11 '), 'Windows');
  assert.equal(NormalizeClientPlatform('Mac OS X'), 'macOS');
  // "darwin" contains "win": it is a Mac all the same
  assert.equal(NormalizeClientPlatform('Darwin'), 'macOS');
  for (const Value of ['linux', 'LINUX', 'Ubuntu 24.04', 'debian', 'Raspbian GNU/Linux 12']) {
    assert.equal(NormalizeClientPlatform(Value), 'Linux', Value);
  }
});

test('an absent or unrecognised operating system is no platform at all', () => {
  for (const Value of ['', '   ', null, undefined, 'Integrated', 'Android', 0, {}]) {
    assert.equal(NormalizeClientPlatform(Value), null, `value ${JSON.stringify(Value)}`);
  }
});

test('only a Linux client needs its updates installed by hand because of its platform', () => {
  for (const Value of ['Linux', 'linux', 'Ubuntu', 'Debian', 'Raspbian']) {
    assert.equal(IsManualUpdatePlatform(Value), true, Value);
  }
  // A client that never said what it runs on is not held back.
  for (const Value of ['Windows', 'macOS', 'Integrated', '', null, undefined]) {
    assert.equal(IsManualUpdatePlatform(Value), false, `value ${JSON.stringify(Value)}`);
  }
});

test('the sentence for the operator names the fix and uses no em or en dash', () => {
  assert.equal(
    MANUAL_UPDATE_PLATFORM_MESSAGE,
    'ShowTrak Client cannot update itself on Linux. Download the new package from showtrak.co.uk and install it on the machine.'
  );
  assert.doesNotMatch(MANUAL_UPDATE_PLATFORM_MESSAGE, /[\u2013\u2014]/);
});
