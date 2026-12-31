const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Which ShowTrak Client releases this server supports (src/common/client-support),
// and the version comparison underneath (src/common/client-version).
const Support = require('../dist/common/client-support');
const { ParseVersionTuple, IsVersionAtLeast } = require('../dist/common/client-version');

test('the published requirement and the running server name the same version', () => {
  // An installed server goes by the file on the release, the new one by the
  // constant. If they differed, an update would leave clients outdated without
  // having asked for them, or hold back for clients the new server supports.
  const Published = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'update-requirements.json'), 'utf8')
  );
  assert.deepEqual(Published, { minimumClientVersion: Support.MINIMUM_CLIENT_VERSION });
  // Whole minor versions only: the release workflow counts in those.
  assert.match(Support.MINIMUM_CLIENT_VERSION, /^\d+\.\d+\.0$/);
  assert.equal(`${Support.MINIMUM_CLIENT_VERSION_LABEL}.0`, Support.MINIMUM_CLIENT_VERSION);
});

test('a client is outdated below the minimum, and not from its first pre-release on', () => {
  const Outdated = (Version, More) =>
    Support.IsOutdatedClient({ Version, OperatingSystem: 'Windows', ...More }, '3.30.0');
  for (const Version of ['3.29.9', '3.4.0', '3.0.0', 'v3.28.2', '3.9.0']) {
    assert.equal(Outdated(Version), true, Version);
  }
  for (const Version of [
    '3.30.0',
    '3.30.0-beta.1',
    '3.31.0',
    '3.100.0',
    '4.0.0',
    'v3.32.1-beta11',
  ]) {
    assert.equal(Outdated(Version), false, Version);
  }
  // Without a second argument it goes by what this server supports.
  assert.equal(Support.IsOutdatedClient({ Version: '3.29.1' }), true);
  assert.equal(Support.IsOutdatedClient({ Version: Support.MINIMUM_CLIENT_VERSION }), false);
});

test('an SDK app and a client that has not said its version are never outdated', () => {
  const Old = { Version: '3.1.0' };
  assert.equal(Support.IsOutdatedClient({ ...Old, Integrated: true }), false);
  assert.equal(Support.IsOutdatedClient({ ...Old, OperatingSystem: 'Integrated' }), false);
  // The SDK's own version, before the app has said what it is.
  assert.equal(Support.IsOutdatedClient({ Version: '1.8.1' }), false);
  for (const Version of [null, undefined, '', 'dev', '3.1']) {
    assert.equal(Support.IsOutdatedClient({ Version }), false, String(Version));
  }
  assert.equal(Support.IsOutdatedClient(null), false);
});

test('a client is only asked for something before adoption when it is known to be supported', () => {
  assert.equal(Support.IsSupportedClientVersion('3.30.0'), true);
  for (const Version of ['3.29.9', '1.8.1', null, '', 'dev']) {
    assert.equal(Support.IsSupportedClientVersion(Version), false, String(Version));
  }
});

test('a minor version is written as people say it', () => {
  assert.equal(Support.FormatMinorVersion('3.30.0'), '3.30');
  assert.equal(Support.FormatMinorVersion('v3.30.0'), '3.30');
  assert.equal(Support.FormatMinorVersion('3.30.2'), '3.30.2');
});

test('ParseVersionTuple reads a full three-part version, or nothing', () => {
  assert.deepEqual(ParseVersionTuple('  v3.14.0-beta.1 '), [3, 14, 0]);
  assert.deepEqual(ParseVersionTuple('ShowTrak Client 10.20.30 (build 9)'), [10, 20, 30]);
  for (const Version of ['3.14', 'not a version', '', null, undefined]) {
    assert.equal(ParseVersionTuple(Version), null, String(Version));
  }
});

test('IsVersionAtLeast compares numerically, most significant first, and fails closed', () => {
  assert.equal(IsVersionAtLeast('3.7.0', [3, 7, 0]), true);
  assert.equal(IsVersionAtLeast('4.0.0', [3, 7, 9]), true);
  assert.equal(IsVersionAtLeast('3.6.9', [3, 7, 0]), false);
  assert.equal(IsVersionAtLeast('2.99.99', [3, 7, 0]), false);
  // '10' < '9' as text.
  assert.equal(IsVersionAtLeast('3.10.0', [3, 9, 0]), true);
  assert.equal(IsVersionAtLeast('3.9.0', [3, 10, 0]), false);
  assert.equal(IsVersionAtLeast('3.7.0', [3]), true);
  for (const Version of ['unknown', '', null, undefined]) {
    assert.equal(IsVersionAtLeast(Version, [3, 7, 0]), false, String(Version));
  }
});
