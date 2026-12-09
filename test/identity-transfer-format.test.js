const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const Format = require('../dist/Modules/IdentityTransfer/format');
const {
  CreateServerCertificate,
  CertificateFingerprint,
} = require('../dist/Modules/SecureTransport/certificate');

// The identity file: what a server is to its clients, encrypted with a
// passphrase so it can be carried to a replacement machine. What matters is
// that the right passphrase gives back exactly what went in, and that nothing
// else gives back anything at all.

const PASSPHRASE = 'correct horse battery';
const ABOUT = { ExportedAt: 1796850000000, ExportedFrom: 'STAGE-SERVER', ServerVersion: '3.38.0' };

function makePayload() {
  const Tls = CreateServerCertificate();
  return {
    Identity: { Token: 'd4b6c5b7-cd42-4e5e-9b9f-abbb353c9b5e', CreatedAt: 1700000000000 },
    Tls: { ...Tls, CreatedAt: 1700000000001 },
    ClientKeys: {
      'client-a': { Hash: 'a'.repeat(64), SetAt: 1700000000002 },
      'client-b': { Hash: 'b'.repeat(64), SetAt: 1700000000003 },
    },
  };
}

function problemOf(run) {
  try {
    run();
  } catch (Err) {
    assert.ok(Err instanceof Format.IdentityFileError, `unexpected error: ${Err}`);
    return Err.Problem;
  }
  return null;
}

test('the right passphrase gives back exactly what was exported', () => {
  const Payload = makePayload();
  const Text = Format.SealIdentity(Payload, PASSPHRASE, ABOUT);
  assert.deepEqual(Format.OpenIdentity(Text, PASSPHRASE), Payload);
});

test('the file says where it came from without the passphrase, and nothing secret', () => {
  const Payload = makePayload();
  const Text = Format.SealIdentity(Payload, PASSPHRASE, ABOUT);
  assert.deepEqual(Format.ReadIdentityHeader(Text), {
    ...ABOUT,
    Fingerprint: CertificateFingerprint(Payload.Tls.Certificate),
    ClientKeyCount: 2,
  });
  // Neither the key, nor the token clients lock on to, nor the client keys.
  const KeyBody = Payload.Tls.PrivateKey.split('\n')[1];
  assert.equal(Text.includes(KeyBody), false);
  assert.equal(Text.includes(Payload.Identity.Token), false);
  assert.equal(Text.includes('a'.repeat(64)), false);
  assert.equal(Text.includes(PASSPHRASE), false);
});

test('two exports of the same identity share nothing but the readable facts', () => {
  const Payload = makePayload();
  const First = JSON.parse(Format.SealIdentity(Payload, PASSPHRASE, ABOUT));
  const Second = JSON.parse(Format.SealIdentity(Payload, PASSPHRASE, ABOUT));
  assert.notEqual(First.Kdf.Salt, Second.Kdf.Salt);
  assert.notEqual(First.Cipher.IV, Second.Cipher.IV);
  assert.notEqual(First.Data, Second.Data);
});

test('a wrong passphrase opens nothing', () => {
  const Text = Format.SealIdentity(makePayload(), PASSPHRASE, ABOUT);
  assert.equal(
    problemOf(() => Format.OpenIdentity(Text, 'correct horse battery ')),
    'wrong-passphrase'
  );
  assert.equal(
    problemOf(() => Format.OpenIdentity(Text, '')),
    'wrong-passphrase'
  );
});

test('a file whose readable facts were changed no longer opens', () => {
  const File = JSON.parse(Format.SealIdentity(makePayload(), PASSPHRASE, ABOUT));
  for (const Change of [
    { ExportedFrom: 'SOMEWHERE-ELSE' },
    { ExportedAt: ABOUT.ExportedAt + 1 },
    { ClientKeyCount: 0 },
    { Fingerprint: File.Fingerprint.replace(/^../, '00') },
  ]) {
    const Text = JSON.stringify({ ...File, ...Change });
    assert.equal(
      problemOf(() => Format.OpenIdentity(Text, PASSPHRASE)),
      'wrong-passphrase',
      JSON.stringify(Change)
    );
  }
});

test('a file whose encrypted part was changed no longer opens', () => {
  const File = JSON.parse(Format.SealIdentity(makePayload(), PASSPHRASE, ABOUT));
  const Data = Buffer.from(File.Data, 'base64');
  Data[10] ^= 0xff;
  const Text = JSON.stringify({ ...File, Data: Data.toString('base64') });
  assert.equal(
    problemOf(() => Format.OpenIdentity(Text, PASSPHRASE)),
    'wrong-passphrase'
  );
});

test('something that is not an identity file is called that', () => {
  for (const Text of ['', 'not json', '[]', '{}', '{"Format":"ShowTrak"}', 'null']) {
    assert.equal(
      problemOf(() => Format.ReadIdentityHeader(Text)),
      'not-identity-file',
      Text
    );
  }
});

test('a file from a newer server is refused as that, not as damaged', () => {
  const File = JSON.parse(Format.SealIdentity(makePayload(), PASSPHRASE, ABOUT));
  const Text = JSON.stringify({ ...File, Version: Format.FILE_VERSION + 1 });
  assert.equal(
    problemOf(() => Format.ReadIdentityHeader(Text)),
    'newer-version'
  );
  assert.equal(
    problemOf(() => Format.OpenIdentity(Text, PASSPHRASE)),
    'newer-version'
  );
});

test('a file cannot ask this machine for more work than a real one would', () => {
  const File = JSON.parse(Format.SealIdentity(makePayload(), PASSPHRASE, ABOUT));
  for (const Kdf of [
    { ...File.Kdf, N: 2 ** 30 },
    { ...File.Kdf, N: 1024 },
    { ...File.Kdf, N: 40000 },
    { ...File.Kdf, R: 64 },
    { ...File.Kdf, P: 16 },
    { ...File.Kdf, Name: 'pbkdf2' },
    { ...File.Kdf, Salt: 'AAAA' },
  ]) {
    assert.equal(
      problemOf(() => Format.OpenIdentity(JSON.stringify({ ...File, Kdf }), PASSPHRASE)),
      'damaged',
      JSON.stringify(Kdf)
    );
  }
});

test('missing or misshapen parts are damage', () => {
  const File = JSON.parse(Format.SealIdentity(makePayload(), PASSPHRASE, ABOUT));
  for (const Change of [
    { Data: '' },
    { Data: 'not base64 !!' },
    { Cipher: { ...File.Cipher, Tag: 'AAAA' } },
    { Cipher: { ...File.Cipher, IV: 'AAAA' } },
    { Cipher: { ...File.Cipher, Name: 'aes-256-cbc' } },
    { Fingerprint: 7 },
    { Version: '1' },
  ]) {
    assert.equal(
      problemOf(() => Format.ReadIdentityHeader(JSON.stringify({ ...File, ...Change }))),
      'damaged',
      JSON.stringify(Change)
    );
  }
});

test('an identity is only whole with a key that fits its certificate', () => {
  const Payload = makePayload();
  assert.deepEqual(Format.ValidatePayload(Payload), Payload);

  const Other = CreateServerCertificate();
  const Broken = [
    { ...Payload, Tls: { ...Payload.Tls, PrivateKey: Other.PrivateKey } },
    { ...Payload, Tls: { ...Payload.Tls, Certificate: 'nonsense' } },
    { ...Payload, Identity: { Token: '   ', CreatedAt: 1 } },
    { ...Payload, Identity: null },
    { ...Payload, ClientKeys: null },
    { ...Payload, ClientKeys: { c: { Hash: 'short', SetAt: 1 } } },
    { ...Payload, ClientKeys: { c: 'a'.repeat(64) } },
    null,
    'text',
  ];
  for (const Value of Broken) {
    assert.equal(
      problemOf(() => Format.ValidatePayload(Value)),
      'damaged'
    );
  }
});

test('an identity read back carries nothing it was not meant to', () => {
  const Payload = makePayload();
  const Cleaned = Format.ValidatePayload({
    ...Payload,
    Extra: 'x',
    Identity: { ...Payload.Identity, Extra: 'x' },
    ClientKeys: { c: { Hash: 'c'.repeat(64), SetAt: 5, Key: 'never stored' } },
  });
  assert.deepEqual(Object.keys(Cleaned).sort(), ['ClientKeys', 'Identity', 'Tls']);
  assert.deepEqual(Cleaned.Identity, Payload.Identity);
  assert.deepEqual(Cleaned.ClientKeys, { c: { Hash: 'c'.repeat(64), SetAt: 5 } });
});

test('a passphrase is asked to be long enough, and no more than that', () => {
  assert.match(Format.PassphraseProblem('short'), /at least 8/);
  assert.match(Format.PassphraseProblem(undefined), /at least 8/);
  assert.match(Format.PassphraseProblem(12345678), /at least 8/);
  assert.equal(Format.PassphraseProblem('12345678'), null);
  assert.equal(Format.PassphraseProblem('pässphrase with späces'), null);
  assert.match(Format.PassphraseProblem('x'.repeat(2000)), /too long/);
});

test('the same passphrase typed in another unicode form still opens the file', () => {
  const Composed = 'café-passphrase';
  const Decomposed = 'café-passphrase';
  const Payload = makePayload();
  const Text = Format.SealIdentity(Payload, Composed, ABOUT);
  assert.deepEqual(Format.OpenIdentity(Text, Decomposed), Payload);
});

test('the key in the file is derived with scrypt and used with AES-256-GCM', () => {
  const Payload = makePayload();
  const File = JSON.parse(Format.SealIdentity(Payload, PASSPHRASE, ABOUT));
  assert.equal(File.Kdf.Name, 'scrypt');
  assert.ok(File.Kdf.N >= 2 ** 15);
  assert.equal(File.Cipher.Name, 'aes-256-gcm');
  // Opened here by hand, so the format is what it says it is.
  const Key = crypto.scryptSync(PASSPHRASE, Buffer.from(File.Kdf.Salt, 'base64'), 32, {
    N: File.Kdf.N,
    r: File.Kdf.R,
    p: File.Kdf.P,
    maxmem: 256 * File.Kdf.N * File.Kdf.R,
  });
  const Decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    Key,
    Buffer.from(File.Cipher.IV, 'base64')
  );
  Decipher.setAAD(
    Buffer.from(
      JSON.stringify([
        File.Format,
        File.Version,
        File.ExportedAt,
        File.ExportedFrom,
        File.ServerVersion,
        File.Fingerprint,
        File.ClientKeyCount,
      ])
    )
  );
  Decipher.setAuthTag(Buffer.from(File.Cipher.Tag, 'base64'));
  const Plain = Buffer.concat([
    Decipher.update(Buffer.from(File.Data, 'base64')),
    Decipher.final(),
  ]).toString('utf8');
  assert.deepEqual(JSON.parse(Plain), Payload);
});
