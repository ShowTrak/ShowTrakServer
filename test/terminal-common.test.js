const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// src/common/terminal.ts and the Terminal tab's model built on it: whether a
// Live Terminal may be opened on a client, and how the answer is put to the
// operator. The server and the window both ask this, from the same code.

const {
  GetTerminalBlockReason,
  DescribeTerminalBlock,
  DescribeTerminalExit,
  TERMINAL_SETTING_KEY,
  TERMINAL_MAX_INPUT_CHARS,
  TERMINAL_MAX_OUTPUT_CHARS,
} = require(path.join(__dirname, '..', 'dist', 'common', 'terminal.js'));
const { BuildTerminalTabModel, ShellOptionLabel } = require(
  path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib', 'terminal-view.js')
);

const SHELLS = [
  { ID: 'zsh', Label: 'zsh' },
  { ID: 'bash', Label: 'bash' },
];
const READY = { Available: true, Reason: null, Shells: SHELLS, Active: false };
const client = (Terminal = READY, Extra = {}) => ({ Online: true, Terminal, ...Extra });

test('a terminal can be opened on an online client that offers one, with the feature on', () => {
  assert.equal(GetTerminalBlockReason(client(), true), null);
});

test('the first thing in the way is the one reported', () => {
  const Off = { Available: false, Reason: 'client-disabled', Shells: [], Active: false };
  // The server's own switch comes before anything about the client...
  assert.equal(GetTerminalBlockReason(client(Off, { Online: false }), false), 'feature-disabled');
  // ...then whether it is a client at all, then whether it is there.
  assert.equal(GetTerminalBlockReason(null, true), 'client-too-old');
  assert.equal(GetTerminalBlockReason(client(READY, { Integrated: true }), true), 'client-too-old');
  assert.equal(GetTerminalBlockReason(client(Off, { Online: false }), true), 'offline');
  // An online client that has said nothing predates the feature.
  assert.equal(GetTerminalBlockReason(client(null), true), 'client-too-old');
  assert.equal(GetTerminalBlockReason({ Online: true }, true), 'client-too-old');
  // Otherwise it is whatever the client gave.
  assert.equal(GetTerminalBlockReason(client(Off), true), 'client-disabled');
  for (const Reason of ['unencrypted', 'unsupported']) {
    assert.equal(
      GetTerminalBlockReason(client({ Available: false, Reason, Shells: [], Active: false }), true),
      Reason
    );
  }
  assert.equal(
    GetTerminalBlockReason(
      client({ Available: false, Reason: null, Shells: [], Active: false }),
      true
    ),
    'unsupported'
  );
});

test('every reason has a sentence that says what to do about it', () => {
  const Reasons = [
    'feature-disabled',
    'offline',
    'client-too-old',
    'client-disabled',
    'unencrypted',
    'unsupported',
    'key-changed',
  ];
  const Messages = Reasons.map(DescribeTerminalBlock);
  assert.equal(new Set(Messages).size, Reasons.length, 'each is told apart');
  for (const Message of Messages) {
    assert.match(Message, /^[A-Z].*\.$/);
    assert.doesNotMatch(Message, /—/, 'no em dashes in what the operator reads');
  }
  assert.match(DescribeTerminalBlock('client-too-old'), /ShowTrak Client 3\.32\.0 or newer/);
  assert.match(DescribeTerminalBlock('unencrypted'), /Client Encryption to Preferred or Required/);
  assert.match(DescribeTerminalBlock('feature-disabled'), /switched off in ShowTrak Preferences/);
  // Something this build does not know still reads as a sentence.
  assert.equal(DescribeTerminalBlock('new-reason'), DescribeTerminalBlock('unsupported'));
});

test('how a session ended is put in words', () => {
  const exit = (Exit) =>
    DescribeTerminalExit({ ExitCode: null, Signal: null, Reason: null, ...Exit });
  assert.equal(exit({ ExitCode: 0 }), 'The shell exited.');
  assert.equal(exit({}), 'The shell exited.');
  assert.equal(exit({ ExitCode: 127 }), 'The shell exited with code 127.');
  assert.equal(exit({ Signal: 9 }), 'The shell was ended by signal 9.');
  assert.equal(exit({ Reason: 'closed' }), 'Session closed.');
  assert.equal(exit({ Reason: 'client-disconnected' }), 'The client disconnected.');
  assert.equal(
    exit({ Reason: 'feature-disabled' }),
    'Live Terminal was switched off in ShowTrak Preferences.'
  );
  assert.equal(exit({ Reason: 'disabled' }), 'Live Terminal was switched off on this client.');
  assert.equal(exit({ Reason: 'ended-on-client' }), 'The session was ended on the client.');
  assert.equal(exit({ Reason: 'replaced' }), 'Another session was opened on this client.');
  assert.equal(exit({ Reason: 'server-closed' }), 'ShowTrak Server was closed.');
  // A reason from a newer client, and an exit code alongside a reason.
  assert.equal(exit({ Reason: 'something-new', ExitCode: 1 }), 'Session ended.');
});

test('the limits both ends rely on', () => {
  assert.equal(TERMINAL_SETTING_KEY, 'SYSTEM_ALLOW_TERMINAL');
  // The client refuses a larger input message and never sends a larger output one.
  assert.equal(TERMINAL_MAX_INPUT_CHARS, 64 * 1024);
  assert.equal(TERMINAL_MAX_OUTPUT_CHARS, 64 * 1024);
});

// --- The Terminal tab --------------------------------------------------------------

const tab = (Input) =>
  BuildTerminalTabModel({
    Client: client(),
    FeatureEnabled: true,
    State: 'idle',
    ShellLabel: null,
    Notice: null,
    ...Input,
  });

test('a client that can have a terminal gets a Connect button and its shells', () => {
  assert.deepEqual(tab(), {
    Blocked: null,
    Status: 'Not connected',
    Button: { Label: 'Connect', Disabled: false, Action: 'connect' },
    Shells: SHELLS,
    ShellsDisabled: false,
    Elevated: false,
  });
  // One shell: nothing to choose.
  const One = tab({ Client: client({ ...READY, Shells: [SHELLS[0]] }) });
  assert.equal(One.ShellsDisabled, true);
});

test('a client that cannot is told why, and has nothing to press', () => {
  const Model = tab({ Client: client(null) });
  assert.equal(Model.Blocked, 'Live Terminal needs ShowTrak Client 3.32.0 or newer.');
  assert.deepEqual(Model.Button, { Label: 'Connect', Disabled: true, Action: 'connect' });
  assert.deepEqual(Model.Shells, []);
  assert.equal(Model.Status, 'Not available');
  assert.equal(
    tab({ FeatureEnabled: false }).Blocked,
    'Live Terminal is switched off in ShowTrak Preferences.'
  );
  assert.equal(
    tab({ Client: client(READY, { Online: false }) }).Blocked,
    'This client is offline.'
  );
  // Why the last session ended stays on show next to the reason.
  assert.equal(
    tab({
      Client: client(READY, { Online: false }),
      State: 'ended',
      Notice: 'The client disconnected.',
    }).Status,
    'The client disconnected.'
  );
});

test('while connecting and while open, the button and the picker follow', () => {
  assert.deepEqual(tab({ State: 'connecting' }), {
    Blocked: null,
    Status: 'Connecting...',
    Button: { Label: 'Connecting...', Disabled: true, Action: 'connect' },
    Shells: SHELLS,
    ShellsDisabled: true,
    Elevated: false,
  });
  const Open = tab({ State: 'open', ShellLabel: 'zsh' });
  assert.equal(Open.Status, 'Connected - zsh');
  assert.deepEqual(Open.Button, { Label: 'Disconnect', Disabled: false, Action: 'disconnect' });
  assert.equal(Open.ShellsDisabled, true, 'the shell of a running session cannot be changed');
  assert.equal(tab({ State: 'open' }).Status, 'Connected');
});

test('an open session stays on screen whatever is reported about the client meanwhile', () => {
  // The server ends the session if it has to; until it says so, the screen
  // (and the Disconnect button) must not vanish from under the operator.
  const Model = tab({ State: 'open', ShellLabel: 'zsh', Client: client(READY, { Online: false }) });
  assert.equal(Model.Blocked, null);
  assert.equal(Model.Button.Action, 'disconnect');
});

test('after a session ends the tab offers to reconnect, and says how it ended', () => {
  const Ended = tab({ State: 'ended', Notice: 'The shell exited with code 3.' });
  assert.equal(Ended.Status, 'The shell exited with code 3.');
  assert.deepEqual(Ended.Button, { Label: 'Connect', Disabled: false, Action: 'connect' });
  assert.equal(tab({ State: 'ended' }).Status, 'Session ended.');
});

// --- Administrator rights -----------------------------------------------------------

test('only an open session with administrator rights is shown as one', () => {
  assert.equal(
    tab({ State: 'open', ShellLabel: 'Administrator (sudo)', Elevated: true }).Elevated,
    true
  );
  assert.equal(tab({ State: 'open', ShellLabel: 'zsh' }).Elevated, false);
  assert.equal(tab({ State: 'open', ShellLabel: 'zsh', Elevated: false }).Elevated, false);
  // Nothing is open: nothing has them, whatever was true of the last session.
  for (const State of ['idle', 'connecting', 'ended']) {
    assert.equal(tab({ State, Elevated: true }).Elevated, false, State);
  }
  assert.equal(tab({ Client: client(null), Elevated: true }).Elevated, false);
});

test('a shell with administrator rights says so in the picker, whatever the client called it', () => {
  assert.equal(ShellOptionLabel({ ID: 'zsh', Label: 'zsh' }), 'zsh');
  assert.equal(ShellOptionLabel({ ID: 'zsh', Label: 'zsh', Elevated: false }), 'zsh');
  // A client running as administrator: every shell of it.
  assert.equal(
    ShellOptionLabel({ ID: 'powershell', Label: 'PowerShell', Elevated: true }),
    'PowerShell (administrator)'
  );
  // Already said: not said twice.
  assert.equal(
    ShellOptionLabel({ ID: 'administrator', Label: 'Administrator (sudo)', Elevated: true }),
    'Administrator (sudo)'
  );
});
