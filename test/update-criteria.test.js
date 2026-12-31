const test = require('node:test');
const assert = require('node:assert/strict');

// The rows Software Update shows for what an update needs (src/main/update-criteria.ts).
const { EvaluateUpdateCriteria } = require('../dist/main/update-criteria');

const NEEDS = { minimumClientVersion: '3.31.0' };

function client(Nickname, Version, More = {}) {
  return { UUID: Nickname, Nickname, Version, Online: true, OperatingSystem: 'Windows', ...More };
}

test('with every client new enough the row is ticked and says nothing more', () => {
  assert.deepEqual(
    EvaluateUpdateCriteria(NEEDS, [client('FOH', '3.31.0'), client('LX', '3.32.1-beta11')]),
    [{ Id: 'minimum-client-version', Label: 'Clients on 3.31 or newer', Met: true }]
  );
  assert.equal(EvaluateUpdateCriteria(NEEDS, [])[0].Met, true, 'no clients at all');
});

test('an online client that is too old holds the update up, and is named', () => {
  const [Row] = EvaluateUpdateCriteria(NEEDS, [
    client('FOH', '3.30.2'),
    client('LX', '3.32.0'),
    client(null, '3.28.2', { UUID: 'u-3', Hostname: 'STAGE-PC' }),
  ]);
  assert.equal(Row.Met, false);
  assert.equal(Row.Detail, 'Update first: FOH (3.30.2), STAGE-PC (3.28.2).');
});

test('an offline client is named, but does not hold the update up', () => {
  const Away = client('Spare', '3.29.1', { Online: false });
  const [Row] = EvaluateUpdateCriteria(NEEDS, [Away]);
  assert.equal(Row.Met, true);
  assert.equal(Row.Detail, 'Offline, can be updated later: Spare (3.29.1).');

  const [Both] = EvaluateUpdateCriteria(NEEDS, [Away, client('FOH', '3.30.2')]);
  assert.equal(Both.Met, false);
  assert.equal(
    Both.Detail,
    'Update first: FOH (3.30.2).\nOffline, can be updated later: Spare (3.29.1).'
  );
});

test('SDK apps, empty slots and clients without a version are left out', () => {
  const [Row] = EvaluateUpdateCriteria(NEEDS, [
    client('Kiosk app', '1.8.1', { Integrated: true, OperatingSystem: 'Integrated' }),
    client('Slot 1', '3.1.0', { Unassigned: true, Online: false }),
    client('Just adopted', null),
  ]);
  assert.deepEqual([Row.Met, Row.Detail], [true, undefined]);
});

test('a long list is cut short', () => {
  const Many = Array.from({ length: 8 }, (_, Index) => client(`PC${Index + 1}`, '3.29.1'));
  const [Row] = EvaluateUpdateCriteria(NEEDS, Many);
  assert.match(Row.Detail, /PC5 \(3\.29\.1\) and 3 more\.$/);
  assert.doesNotMatch(Row.Detail, /PC6/);
});

test('a release that needs nothing has no rows; one that cannot be understood is refused', () => {
  // A later release may ask for things this server has not heard of.
  assert.deepEqual(EvaluateUpdateCriteria({}, [client('FOH', '3.0.0')]), []);
  assert.deepEqual(EvaluateUpdateCriteria({ somethingNew: 1 }, []), []);
  for (const Bad of ['soon', 3.31, {}]) {
    assert.throws(() => EvaluateUpdateCriteria({ minimumClientVersion: Bad }, []), /not a version/);
  }
});
