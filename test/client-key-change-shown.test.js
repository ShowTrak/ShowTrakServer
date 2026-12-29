const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// What an operator is shown while a connection is here as a client with a
// different encryption key from the one on record (the server keeps the record,
// and that connection gets no Live Terminal and no administrator scripts: see
// client-namespace-proven.test.js). It is in the audit log, on the client's
// Info tab, and in the few words a script menu has for a client it skips. Two
// cases read differently: that connection is all there is of the client (a
// client that was reset or reinstalled: the key can be accepted), or the client
// proven is here as well (the other one is another machine using its ID).

const ALONE = { Addresses: ['10.0.0.9'], Alone: true };
const BESIDE = { Addresses: ['10.0.0.9'], Alone: false };
// What an operator reads has no em dash, no en dash and no three dots in it.
const plain = (Words) => assert.doesNotMatch(Words, /[\u2014\u2013]|\.\.\./);

// --- The audit log -----------------------------------------------------------------

const { DiffClientStatus } = require('../dist/Modules/AuditLog/status');

const Text = (Entry) => Entry.Summary.map((Segment) => Segment.T).join('');
const Texts = (Entries) => Entries.map(Text);
const client = (O = {}) => ({ UUID: 'c-1', Nickname: 'CONSOLE-01', Online: true, ...O });

test('a connection with a different key is logged when it starts and when it is over', () => {
  const Before = DiffClientStatus(undefined, client());
  const Found = DiffClientStatus(Before.State, client({ EncryptionKeyChange: ALONE }));
  assert.deepEqual(Texts(Found.Entries), [
    'CONSOLE-01 has a connection with a different encryption key from the one on record',
  ]);
  const [Entry] = Found.Entries;
  assert.equal(Entry.Category, 'status');
  assert.equal(Entry.Severity, 'warning');
  assert.equal(Entry.EntityID, 'c-1');
  const Details = Entry.Details.join(' ');
  assert.match(Details, /Connected from: 10\.0\.0\.9\./);
  assert.match(Details, /The key on record was kept\./);
  assert.match(Details, /no Live Terminal and no administrator scripts until the key is accepted/);
  assert.match(Details, /Info tab/);
  plain(JSON.stringify(Entry));

  // Still so, from elsewhere or beside the client proven: nothing new to say.
  const Moved = DiffClientStatus(
    Found.State,
    client({ EncryptionKeyChange: { Addresses: ['10.0.0.9', '10.0.0.20'], Alone: false } })
  );
  assert.deepEqual(Texts(Moved.Entries), []);

  const Over = DiffClientStatus(Moved.State, client({ EncryptionKeyChange: null }));
  assert.deepEqual(Texts(Over.Entries), [
    'CONSOLE-01 no longer has a connection with a different encryption key',
  ]);
  assert.equal(Over.Entries[0].Severity, 'success');
  // A client that never had one says nothing either way.
  assert.deepEqual(Texts(DiffClientStatus(Over.State, client()).Entries), []);
});

test('it is said once, however often the client is heard from in between', () => {
  let State;
  const Said = [];
  for (const Snapshot of [
    client(),
    client({ EncryptionKeyChange: ALONE }),
    client({ EncryptionKeyChange: ALONE }),
    client({ EncryptionKeyChange: BESIDE }),
    client({ EncryptionKeyChange: ALONE }),
    client(),
    client(),
  ]) {
    const Result = DiffClientStatus(State, Snapshot);
    State = Result.State;
    Said.push(Texts(Result.Entries).filter((Line) => /encryption key/.test(Line)).length);
  }
  assert.deepEqual(Said, [0, 1, 0, 0, 0, 1, 0]);
});

// --- What the Web UI and the other apps are sent -----------------------------------

test('the client view carries it beside what the other apps know, and nothing of the keys', () => {
  const { ToPublicClient } = require('../dist/Modules/Server/serializers');
  const Base = { UUID: 'c1', Online: true };
  assert.equal(ToPublicClient(Base).EncryptionKeyChange, null);
  const View = ToPublicClient({ ...Base, Encrypted: true, EncryptionKeyChange: ALONE });
  assert.deepEqual(View.EncryptionKeyChange, ALONE);
  // What Remote, the SDK and Companion read is what it was.
  assert.equal(View.Encrypted, true);
  assert.equal(View.EncryptionBlock, null);
  assert.equal('Terminal' in View, false);
  // What they can go by before they offer an administrator run: never more than the server allows.
  assert.equal(View.Elevation, null);
});

// --- The Info tab ------------------------------------------------------------------

const Layout = require(
  path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib', 'client-list-layout.js')
);
const Elevation = require(path.join(__dirname, '..', 'dist', 'common', 'elevation.js'));

test('the Info tab says what happened, what is off, and how the key is accepted', () => {
  const text = Layout.GetClientKeyChangeText;
  assert.equal(text(null, true), null);
  assert.equal(text({ Online: true }, true), null);
  assert.equal(text({ EncryptionKeyChange: null }, true), null);

  const Here = text({ EncryptionKeyChange: ALONE }, true);
  assert.match(
    Here,
    /^This client connected with a different encryption key from the one on record \(from 10\.0\.0\.9\)\./
  );
  assert.match(
    Here,
    /Live Terminal and administrator scripts are off for it until the key is accepted\./
  );
  assert.match(
    Here,
    /If the client was reset or reinstalled, press Reset Encryption Key to accept its new key\.$/
  );

  // A browser cannot accept a key: it says where that is done.
  const Web = text({ EncryptionKeyChange: ALONE }, false);
  assert.match(
    Web,
    /Live Terminal and administrator scripts are off for it until the key is accepted\./
  );
  assert.match(Web, /can be accepted in the desktop app, with Reset Encryption Key on this tab\.$/);
  assert.doesNotMatch(Web, /press Reset Encryption Key/);

  // Without an address it is still said.
  assert.match(
    text({ EncryptionKeyChange: { Alone: true } }, true),
    /^This client connected with a different encryption key from the one on record\. /
  );
  for (const Sentence of [Here, Web]) plain(Sentence);
});

test('with the client proven here as well, it names the other connection and offers no key to accept', () => {
  const text = Layout.GetClientKeyChangeText;
  for (const OnServer of [true, false]) {
    const Second = text({ EncryptionKeyChange: BESIDE }, OnServer);
    assert.match(
      Second,
      /^A second connection is here as this client, with a different encryption key from the one on record \(from 10\.0\.0\.9\)\./
    );
    assert.match(Second, /It gets no Live Terminal and no administrator scripts\./);
    assert.match(Second, /The connection whose key matches keeps both\./);
    assert.match(
      Second,
      /two machines are using this client's ID: find the one that does not belong and take it off the network\.$/
    );
    assert.doesNotMatch(Second, /Reset Encryption Key/);
    plain(Second);
  }
  // Forgetting the key on record then would let whichever came back first be
  // the client: the key can only be accepted while that connection is alone.
  assert.equal(Layout.CanAcceptClientKeyChange({ EncryptionKeyChange: ALONE }), true);
  assert.equal(Layout.CanAcceptClientKeyChange({ EncryptionKeyChange: BESIDE }), false);
  assert.equal(Layout.CanAcceptClientKeyChange({ EncryptionKeyChange: null }), false);
  assert.equal(Layout.CanAcceptClientKeyChange({}), false);
  assert.equal(Layout.CanAcceptClientKeyChange(null), false);
});

test('Run as Administrator on the Info tab gives the key as the reason', () => {
  const Display = Layout.GetClientElevationDisplay({
    Online: true,
    Elevation: { Available: false, Reason: 'unencrypted', Mode: null },
    EncryptionKeyChange: ALONE,
  });
  assert.equal(Display.Text, 'Not available - different encryption key');
  assert.equal(Display.Title, Elevation.DescribeElevationBlock('key-changed'));
  // The client proven beside it: as that one said.
  const Beside = Layout.GetClientElevationDisplay({
    Online: true,
    Elevation: { Available: true, Reason: null, Mode: 'helper' },
    EncryptionKeyChange: BESIDE,
  });
  assert.match(Beside.Text, /^Available/);
});

// --- The script menu ---------------------------------------------------------------

const Targeting = require(
  path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib', 'script-targeting.js')
);

test('a script that runs as administrator skips such a client, and says why in a few words', () => {
  const Admin = { CompatiblePlatforms: ['Windows'], Whitelist: null, Elevated: true };
  const Changed = {
    UUID: 'c1',
    GroupID: 1,
    OperatingSystem: 'Windows',
    Online: true,
    Elevation: { Available: false, Reason: 'unencrypted', Mode: null },
    EncryptionKeyChange: ALONE,
  };
  assert.equal(Targeting.GetScriptSkipReason(Admin, Changed), 'Key not accepted');
  // An ordinary script runs there as before.
  assert.equal(Targeting.GetScriptSkipReason({ ...Admin, Elevated: false }, Changed), null);

  const One = Targeting.GetScriptElevationBlock(Admin, [Changed]);
  assert.equal(
    One,
    `This script runs as administrator. ${Elevation.DescribeElevationBlock('key-changed')}`
  );
  const Many = Targeting.GetScriptElevationBlock(Admin, [Changed, { ...Changed, UUID: 'c2' }]);
  assert.match(
    Many,
    /none of the selected clients can run it: they all connected with a different encryption key from the one on record\.$/
  );
  for (const Sentence of [One, Many]) plain(Sentence);
});
