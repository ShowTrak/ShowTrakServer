const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { Manager: SocketValidation } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'SocketValidation', 'index')
);

// What a client may say about its Live Terminal. A client is not trusted: what
// it sends ends up in the operator's window (shell names in a picker, a reason
// in a status line), and its output is fed to a terminal emulator.

test('an offer is reduced to what the server understands', () => {
  assert.deepEqual(
    SocketValidation.TerminalAvailability({
      Available: true,
      Reason: 'disabled',
      Shells: [
        { ID: 'powershell', Label: 'PowerShell' },
        { ID: 'cmd', Label: '  Command Prompt  ' },
        { ID: 'pwsh' },
      ],
      Anything: 'else',
    }),
    {
      Available: true,
      Reason: null,
      Shells: [
        { ID: 'powershell', Label: 'PowerShell' },
        { ID: 'cmd', Label: 'Command Prompt' },
        { ID: 'pwsh', Label: 'pwsh' },
      ],
    }
  );
});

test('a shell with administrator rights stays marked, and only a plain true marks one', () => {
  const Offer = SocketValidation.TerminalAvailability({
    Available: true,
    Shells: [
      { ID: 'bash', Label: 'bash' },
      { ID: 'administrator', Label: 'Administrator (sudo)', Elevated: true },
      { ID: 'zsh', Label: 'zsh', Elevated: 'yes' },
      { ID: 'sh', Label: 'sh', Elevated: 1 },
      { ID: 'fish', Label: 'fish', Elevated: false },
    ],
  });
  assert.deepEqual(Offer.Shells, [
    { ID: 'bash', Label: 'bash' },
    { ID: 'administrator', Label: 'Administrator (sudo)', Elevated: true },
    { ID: 'zsh', Label: 'zsh' },
    { ID: 'sh', Label: 'sh' },
    { ID: 'fish', Label: 'fish' },
  ]);
});

test('shells that could not be named safely are left out', () => {
  const { Shells } = SocketValidation.TerminalAvailability({
    Available: true,
    Shells: [
      { ID: 'zsh', Label: 'zsh' },
      { ID: 'zsh', Label: 'a second zsh' },
      { ID: '/bin/sh', Label: 'a path' },
      { ID: '<b>x</b>', Label: 'markup' },
      { ID: '', Label: 'empty' },
      { ID: 'x'.repeat(65), Label: 'too long' },
      { ID: 7, Label: 'not a string' },
      'bash',
      null,
      { ID: 'fish', Label: 'L'.repeat(200) },
    ],
  });
  assert.deepEqual(
    Shells.map((Shell) => Shell.ID),
    ['zsh', 'fish']
  );
  assert.equal(Shells[1].Label.length, 64);
});

test('no more than sixteen shells are taken from one client', () => {
  const Many = Array.from({ length: 40 }, (_, Index) => ({ ID: `s${Index}`, Label: `S${Index}` }));
  assert.equal(
    SocketValidation.TerminalAvailability({ Available: true, Shells: Many }).Shells.length,
    16
  );
});

test('an offer with nothing to start is not an offer', () => {
  assert.deepEqual(SocketValidation.TerminalAvailability({ Available: true, Shells: [] }), {
    Available: false,
    Reason: 'unsupported',
    Shells: [],
  });
  // Only a real `true` counts.
  for (const Available of ['true', 1, {}, null, undefined]) {
    assert.equal(
      SocketValidation.TerminalAvailability({ Available, Shells: [{ ID: 'sh', Label: 'sh' }] })
        .Available,
      false
    );
  }
});

test('a client that is not offering says why, from a known list', () => {
  for (const Reason of ['disabled', 'unencrypted', 'unsupported']) {
    assert.deepEqual(
      SocketValidation.TerminalAvailability({
        Available: false,
        Reason,
        Shells: [{ ID: 'sh', Label: 'sh' }],
      }),
      { Available: false, Reason, Shells: [] }
    );
  }
  for (const Reason of ['because', '<script>', 7, null, undefined]) {
    assert.equal(
      SocketValidation.TerminalAvailability({ Available: false, Reason, Shells: [] }).Reason,
      'unsupported'
    );
  }
});

test('anything that is not an object is refused outright', () => {
  for (const Bad of [null, undefined, 'yes', 1, true, []]) {
    assert.throws(() => SocketValidation.TerminalAvailability(Bad), /TerminalAvailability/);
  }
});

test('a session id is an identifier, nothing more', () => {
  assert.equal(
    SocketValidation.TerminalSessionID('t0123456789abcdef0123456789abcdef'),
    't0123456789abcdef0123456789abcdef'
  );
  for (const Bad of ['', ' ', '<img>', 'a b', null, undefined, 5, {}, 'x'.repeat(65)]) {
    assert.throws(() => SocketValidation.TerminalSessionID(Bad), /SessionID/);
  }
});

test('output is passed through untouched, control sequences included', () => {
  const Data = '\u001b[1;32mok\u001b[0m\r\n\u0007 café 😀';
  assert.equal(SocketValidation.TerminalOutput(Data), Data);
  assert.equal(SocketValidation.TerminalOutput(''), '');
  const Full = 'x'.repeat(64 * 1024);
  assert.equal(SocketValidation.TerminalOutput(Full), Full);
});

test('oversized output is rejected whole, never cut', () => {
  // Half an escape sequence corrupts the screen; a client sends at most 32K.
  assert.throws(() => SocketValidation.TerminalOutput('x'.repeat(64 * 1024 + 1)), /too large/);
  for (const Bad of [null, undefined, 5, ['x'], { length: 1 }, Buffer.from('x')]) {
    assert.throws(() => SocketValidation.TerminalOutput(Bad), /must be a string/);
  }
});

test('an exit is tidied rather than refused: the session is over either way', () => {
  assert.deepEqual(SocketValidation.TerminalExit({ ExitCode: 3, Signal: null }), {
    ExitCode: 3,
    Signal: null,
    Reason: null,
  });
  assert.deepEqual(
    SocketValidation.TerminalExit({ ExitCode: null, Signal: 15, Reason: 'disabled' }),
    {
      ExitCode: null,
      Signal: 15,
      Reason: 'disabled',
    }
  );
  assert.deepEqual(
    SocketValidation.TerminalExit({ ExitCode: '3', Signal: 1.5, Reason: 'Not a reason!' }),
    { ExitCode: null, Signal: null, Reason: null }
  );
  for (const Odd of [null, undefined, 'done', 3, []]) {
    assert.deepEqual(SocketValidation.TerminalExit(Odd), {
      ExitCode: null,
      Signal: null,
      Reason: null,
    });
  }
  // A reason is a short lower-case word: it is looked up, never shown as is.
  assert.equal(SocketValidation.TerminalExit({ Reason: 'x'.repeat(41) }).Reason, null);
  assert.equal(
    SocketValidation.TerminalExit({ Reason: 'ended-on-client' }).Reason,
    'ended-on-client'
  );
});
