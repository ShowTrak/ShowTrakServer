const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// src/common/remote-desktop.ts: whether a client's screen may be shown, and how
// the answer is put to the operator. The server and the window both ask this, from
// the same code.

const Common = require(path.join(__dirname, '..', 'dist', 'common', 'remote-desktop.js'));
const {
  GetRemoteDesktopBlockReason: Blocked,
  DescribeRemoteDesktopBlock,
  DescribeRemoteDesktopControlBlock,
  DescribeRemoteDesktopSecureDesktop,
  DescribeRemoteDesktopExit,
} = Common;

const READY = { Available: true, Reason: null };
const Client = (RemoteDesktop = READY, Extra = {}) => ({ Online: true, RemoteDesktop, ...Extra });
const Sentence = (Text) => {
  assert.match(Text, /^[a-zA-Z].*\.$/);
  assert.doesNotMatch(Text, /—/, 'no em dashes in what the operator reads');
};

test('the screen of an online client that offers it can be shown, with the feature on', () => {
  assert.equal(Blocked(Client(), true), null);
});

test('the first thing in the way is the one reported', () => {
  const Off = { Available: false, Reason: 'client-disabled' };
  assert.equal(Blocked(Client(Off, { Online: false }), false), 'feature-disabled');
  assert.equal(Blocked(null, true), 'client-too-old');
  assert.equal(Blocked(Client(READY, { Integrated: true }), true), 'client-too-old');
  assert.equal(Blocked(Client(READY, { Online: false }), true), 'offline');
  // Online and has said nothing: it predates the feature.
  assert.equal(Blocked(Client(null), true), 'client-too-old');
  assert.equal(Blocked({ Online: true }, true), 'client-too-old');
  for (const Reason of ['client-disabled', 'unencrypted', 'permission', 'wayland', 'unsupported']) {
    assert.equal(Blocked(Client({ Available: false, Reason }), true), Reason);
  }
  assert.equal(Blocked(Client({ Available: false, Reason: null }), true), 'unsupported');
});

test('every reason has a sentence of its own', () => {
  const Reasons = [
    'feature-disabled',
    'offline',
    'client-too-old',
    'client-disabled',
    'unencrypted',
    'permission',
    'wayland',
    'unsupported',
    'key-changed',
  ];
  const Messages = Reasons.map(DescribeRemoteDesktopBlock);
  assert.equal(new Set(Messages).size, Reasons.length);
  Messages.forEach(Sentence);
  assert.match(DescribeRemoteDesktopBlock('client-too-old'), /ShowTrak Client 3\.32\.1 or newer/);
  // A client that was never set up says the same as one that was switched off.
  assert.match(DescribeRemoteDesktopBlock('client-disabled'), /is off.*Turn it on.*under Access/);
  assert.equal(DescribeRemoteDesktopBlock('new-one'), DescribeRemoteDesktopBlock('unsupported'));

  const Control = ['view-only', 'permission', 'unsupported'].map(DescribeRemoteDesktopControlBlock);
  assert.equal(new Set(Control).size, 3);
  Control.forEach(Sentence);
  assert.equal(DescribeRemoteDesktopControlBlock(null), Control[2]);

  const Secure = ['available', 'not-installed', 'update-needed'].map(
    DescribeRemoteDesktopSecureDesktop
  );
  assert.equal(new Set(Secure).size, 3);
  Secure.forEach(Sentence);
  assert.equal(DescribeRemoteDesktopSecureDesktop(null), null, 'nothing to say off Windows');
  assert.equal(DescribeRemoteDesktopSecureDesktop('new-one'), null);
});

test('the end of a session is explained, whatever the client called it', () => {
  for (const Reason of [
    'closed',
    'replaced',
    'disabled',
    'ended-on-client',
    'client-disconnected',
    'display-changed',
    'permission',
    'window-closed',
    'server-closed',
    'feature-disabled',
    'client-removed',
  ]) {
    const Said = DescribeRemoteDesktopExit({ Reason });
    Sentence(Said);
    assert.ok(Said.split(' ').length <= 6, `${Said} is the only line of the viewer`);
    assert.notEqual(DescribeRemoteDesktopExit({ Reason }), 'The session ended.', Reason);
  }
  assert.equal(
    DescribeRemoteDesktopExit({ Reason: 'failed', Error: 'No encoder.' }),
    'No encoder.'
  );
  assert.equal(DescribeRemoteDesktopExit({ Reason: 'something-newer' }), 'The session ended.');
  assert.equal(DescribeRemoteDesktopExit({ Reason: null }), 'The session ended.');
});

test('an end nobody has heard of is described in words, whatever it is called', () => {
  for (const Reason of ['constructor', 'valueOf', 'something-new']) {
    assert.equal(DescribeRemoteDesktopExit({ Reason }), 'The session ended.');
  }
});
