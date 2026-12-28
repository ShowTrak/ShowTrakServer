const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

// The client-encryption policy: what the setting means, what a client is told
// about it, and whether an adopted client's connection is let in.

function loadPolicy({ setting = 'Preferred', throws = false, GetCertificate = () => 'PEM' } = {}) {
  return loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'SecureTransport', 'policy.js'),
    {
      '../SettingsManager': {
        Manager: {
          GetValue: async (Key) => {
            if (throws) throw new Error('settings unavailable');
            return Key === 'CLIENT_ENCRYPTION' ? setting : null;
          },
        },
      },
      './index': { Manager: { GetCertificate } },
    }
  );
}

test('the setting reads as off, preferred or required, whatever its case', async () => {
  const { ParseClientEncryptionMode } = loadPolicy();
  assert.equal(ParseClientEncryptionMode('Off'), 'off');
  assert.equal(ParseClientEncryptionMode('Preferred'), 'preferred');
  assert.equal(ParseClientEncryptionMode('Required'), 'required');
  assert.equal(ParseClientEncryptionMode(' required '), 'required');
});

test('anything unrecognised is the default, not an extreme', async () => {
  const { ParseClientEncryptionMode } = loadPolicy();
  for (const Value of [null, undefined, '', 'yes', 1, true, {}]) {
    assert.equal(ParseClientEncryptionMode(Value), 'preferred');
  }
});

test('the mode comes from the CLIENT_ENCRYPTION setting', async () => {
  assert.equal(await loadPolicy({ setting: 'Required' }).GetClientEncryptionMode(), 'required');
  assert.equal(await loadPolicy({ setting: 'Off' }).GetClientEncryptionMode(), 'off');
  assert.equal(await loadPolicy({ setting: null }).GetClientEncryptionMode(), 'preferred');
  // A settings failure must not turn encryption off, or lock every client out.
  assert.equal(await loadPolicy({ throws: true }).GetClientEncryptionMode(), 'preferred');
});

test('while the certificate cannot be read there is nothing to offer, and that is all', () => {
  const { BuildSecureOffer } = loadPolicy({
    GetCertificate: () => {
      throw new Error('held by something else');
    },
  });
  for (const Mode of ['off', 'preferred', 'required']) {
    assert.equal(BuildSecureOffer(Mode, true), null);
  }
});

test('preferred and required offer the certificate on any connection', () => {
  const { BuildSecureOffer } = loadPolicy();
  for (const Encrypted of [false, true]) {
    assert.deepEqual(BuildSecureOffer('preferred', Encrypted), {
      Certificate: 'PEM',
      Required: false,
    });
    assert.deepEqual(BuildSecureOffer('required', Encrypted), {
      Certificate: 'PEM',
      Required: true,
    });
  }
});

test('off offers nothing on plain, and tells an encrypted client to step down', () => {
  const { BuildSecureOffer } = loadPolicy();
  assert.equal(BuildSecureOffer('off', false), null);
  assert.deepEqual(BuildSecureOffer('off', true), {
    Certificate: 'PEM',
    Required: false,
    Disabled: true,
  });
});

test('outside Required nothing is refused', () => {
  const { JudgeClientTransport } = loadPolicy();
  const Keys = ['none', 'new', 'match', 'mismatch'];
  for (const Mode of ['off', 'preferred']) {
    for (const Encrypted of [false, true]) {
      for (const Key of Keys) {
        assert.equal(JudgeClientTransport(Mode, Encrypted, Key).Admit, true, `${Mode} ${Key}`);
      }
    }
  }
});

test('outside Required an encrypted client still gets its first key recorded, and only that one', () => {
  const { JudgeClientTransport } = loadPolicy();
  assert.deepEqual(JudgeClientTransport('preferred', true, 'new'), {
    Admit: true,
    TrustKey: true,
    KeyChanged: false,
  });
  // A different key later (a client that was reset, or another machine using
  // its ID) is let in, but never put on record in place of the first.
  assert.deepEqual(JudgeClientTransport('preferred', true, 'mismatch'), {
    Admit: true,
    TrustKey: false,
    KeyChanged: true,
  });
  assert.deepEqual(JudgeClientTransport('preferred', true, 'match'), {
    Admit: true,
    TrustKey: false,
    KeyChanged: false,
  });
  // No usable key: nothing to record.
  assert.deepEqual(JudgeClientTransport('preferred', true, 'none'), {
    Admit: true,
    TrustKey: false,
    KeyChanged: false,
  });
  // A plain connection proves nothing about a key, whatever it claims.
  assert.deepEqual(JudgeClientTransport('preferred', false, 'new'), {
    Admit: true,
    TrustKey: false,
    KeyChanged: false,
  });
});

test('while the setting is Off no key is put on record, and none is held against a client', () => {
  const { JudgeClientTransport } = loadPolicy();
  // Nothing is offered under Off, so a first key there is not the client's own
  // doing: on record it would make whatever presented it the client proven. And the
  // client's own connections are plain, so a different key says nothing about it.
  for (const Encrypted of [false, true]) {
    for (const Key of ['none', 'new', 'match', 'mismatch']) {
      assert.deepEqual(
        JudgeClientTransport('off', Encrypted, Key),
        { Admit: true, TrustKey: false, KeyChanged: false },
        `${Encrypted} ${Key}`
      );
    }
  }
});

test('Required refuses a plain connection whatever key it claims', () => {
  const { JudgeClientTransport } = loadPolicy();
  for (const Key of ['none', 'new', 'match', 'mismatch']) {
    assert.deepEqual(JudgeClientTransport('required', false, Key), {
      Admit: false,
      Block: 'required',
    });
  }
});

test('Required admits the key on record, and takes a first key on trust', () => {
  const { JudgeClientTransport } = loadPolicy();
  assert.deepEqual(JudgeClientTransport('required', true, 'match'), {
    Admit: true,
    TrustKey: false,
    KeyChanged: false,
  });
  assert.deepEqual(JudgeClientTransport('required', true, 'new'), {
    Admit: true,
    TrustKey: true,
    KeyChanged: false,
  });
});

test('Required refuses an encrypted client with the wrong key, or none', () => {
  const { JudgeClientTransport } = loadPolicy();
  assert.deepEqual(JudgeClientTransport('required', true, 'mismatch'), {
    Admit: false,
    Block: 'key',
  });
  assert.deepEqual(JudgeClientTransport('required', true, 'none'), { Admit: false, Block: 'key' });
});
