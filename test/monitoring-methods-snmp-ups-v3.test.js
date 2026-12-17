// snmp-ups-v3 on the same net-snmp stub as the v1/v2c tests: the credentials
// each security level needs, the user and session it builds, protocol
// fallbacks, the context, the shared probe and its Debug panel.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  OID,
  healthyUps,
  makeSnmp,
  loadUps,
  loadUpsV3,
} = require('../test-support/snmp-ups-harness');

const v3target = (Settings = {}, Address = '10.0.0.30') => ({
  Address,
  Settings: {
    Username: 'showtrak',
    AuthPassword: 'authpass',
    PrivPassword: 'privpass',
    ...Settings,
  },
});

test('v3 refuses to probe without the credentials its level requires', async () => {
  const Snmp = makeSnmp({ values: healthyUps() });
  const V3 = loadUpsV3(Snmp);

  const Cases = [
    [{ Username: '' }, /No SNMPv3 username/],
    [{ AuthPassword: '' }, /Auth password required/],
    [{ PrivPassword: '' }, /Priv password required/],
  ];
  for (const [Settings, Expected] of Cases) {
    const Result = await V3.Run(v3target(Settings));
    assert.equal(Result.Success, false);
    assert.match(Result.Error, Expected);
  }
  assert.equal(Snmp.created.length, 0, 'a session was opened with incomplete credentials');
});

test('v3 rejects a missing address and a bad port like the v2c method', async () => {
  const Snmp = makeSnmp({ values: healthyUps() });
  const V3 = loadUpsV3(Snmp);

  assert.match((await V3.Run(v3target({}, ''))).Error, /No address configured/);
  assert.match((await V3.Run(v3target({ Port: 70000 }))).Error, /Invalid port/);
  assert.equal(Snmp.created.length, 0);
});

test('v3 builds an authPriv user by default', async () => {
  const Snmp = makeSnmp({ values: healthyUps() });
  const V3 = loadUpsV3(Snmp);

  await V3.Run(v3target());

  const [Created] = Snmp.created;
  assert.equal(Created.kind, 'v3');
  assert.deepEqual(Created.user, {
    name: 'showtrak',
    level: 'authPriv',
    authProtocol: 'auth:sha',
    authKey: 'authpass',
    privProtocol: 'priv:aes',
    privKey: 'privpass',
  });
  assert.equal(Created.options.version, 'V3');
});

test('privacy is forced off when authentication is off', async () => {
  // Priv without auth is not valid SNMPv3. Letting the two disagree produces a
  // user the card rejects, which reads to the operator as "UPS offline".
  const Snmp = makeSnmp({ values: healthyUps() });
  const V3 = loadUpsV3(Snmp);

  await V3.Run(v3target({ AuthProtocol: 'none', PrivProtocol: 'aes256b', AuthPassword: '' }));

  assert.deepEqual(Snmp.created[0].user, { name: 'showtrak', level: 'noAuthNoPriv' });
});

test('auth without privacy yields authNoPriv and omits the priv fields', async () => {
  const Snmp = makeSnmp({ values: healthyUps() });
  const V3 = loadUpsV3(Snmp);

  await V3.Run(v3target({ PrivProtocol: 'none' }));

  assert.deepEqual(Snmp.created[0].user, {
    name: 'showtrak',
    level: 'authNoPriv',
    authProtocol: 'auth:sha',
    authKey: 'authpass',
  });
});

test('an unrecognised protocol falls back to a strong default, never to none', () => {
  // Downgrading an unknown value to 'none' would silently drop authentication
  // and encryption on a check the operator configured as secure.
  const V3 = loadUpsV3(makeSnmp());
  const Config = V3._internal.ParseConfig(
    v3target({ AuthProtocol: 'rot13', PrivProtocol: 'rot13' })
  );
  assert.equal(Config.AuthProtocol, 'sha');
  assert.equal(Config.PrivProtocol, 'aes');
});

test('every offered protocol maps to a real net-snmp constant', () => {
  const V3 = loadUpsV3(makeSnmp());
  const { ParseConfig, BuildUser } = V3._internal;

  for (const Auth of ['sha', 'sha224', 'sha256', 'sha384', 'sha512', 'md5']) {
    const User = BuildUser(ParseConfig(v3target({ AuthProtocol: Auth })));
    assert.equal(User.authProtocol, `auth:${Auth}`, `auth protocol ${Auth}`);
  }
  for (const Priv of ['aes', 'aes256b', 'aes256r', 'des']) {
    const User = BuildUser(ParseConfig(v3target({ PrivProtocol: Priv })));
    assert.equal(User.privProtocol, `priv:${Priv}`, `priv protocol ${Priv}`);
  }
});

test('a context is only sent when one is configured', async () => {
  const Snmp = makeSnmp({ values: healthyUps() });
  const V3 = loadUpsV3(Snmp);

  await V3.Run(v3target());
  assert.ok(!('context' in Snmp.created[0].options));

  await V3.Run(v3target({ Context: 'ups-a' }));
  assert.equal(Snmp.created[1].options.context, 'ups-a');
});

test('v3 runs the same probe and health evaluation as v2c', async () => {
  const V3 = loadUpsV3(makeSnmp({ values: healthyUps({ [OID.OutputSource]: 5 }) }));
  const Result = await V3.Run(v3target({ OutputIndex: 2 }));

  assert.equal(Result.Success, true);
  assert.equal(Result.Degraded, true);
  assert.match(Result.DegradedReason, /On battery/);
});

test('the v3 debug panel names the user and its effective security level', () => {
  const V3 = loadUpsV3(makeSnmp());
  const Result = { Success: true };

  assert.match(V3.Debug(Result, v3target()), /showtrak · authPriv \(sha\/aes\)/);
  assert.match(
    V3.Debug(Result, v3target({ PrivProtocol: 'none' })),
    /showtrak · authNoPriv \(sha\)/
  );
  assert.match(
    V3.Debug(Result, v3target({ AuthProtocol: 'none' })),
    /showtrak · noAuthNoPriv(?! \()/
  );
});

test('the v3 debug panel escapes the username', () => {
  const V3 = loadUpsV3(makeSnmp());
  const Html = V3.Debug({ Success: true }, v3target({ Username: '<script>x</script>' }));
  assert.doesNotMatch(Html, /<script>/);
});

test('the v3 method advertises its own credential settings', () => {
  const V3 = loadUpsV3(makeSnmp());
  assert.equal(V3.ID, 'snmp-ups-v3');
  const Keys = V3.Settings.map((S) => S.Key);
  for (const Key of ['Username', 'AuthProtocol', 'AuthPassword', 'PrivProtocol', 'PrivPassword']) {
    assert.ok(Keys.includes(Key), `${Key} is not offered in the editor`);
  }
  assert.ok(!Keys.includes('Community'), 'v3 must not offer a community string');
});

test('both methods share the same interval and report a name and description', () => {
  const Ups = loadUps(makeSnmp());
  const V3 = loadUpsV3(makeSnmp());
  assert.equal(Ups.DefaultInterval, V3.DefaultInterval);
  for (const M of [Ups, V3]) {
    assert.ok(M.Name.length > 0);
    assert.ok(M.Description.length > 0);
  }
});
