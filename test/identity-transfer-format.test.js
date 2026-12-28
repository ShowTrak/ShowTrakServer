const test = require('node:test');
const assert = require('node:assert/strict');

const Format = require('../dist/Modules/IdentityTransfer/format');
const {
  CreateServerCertificate,
  CertificateFingerprint,
} = require('../dist/Modules/SecureTransport/certificate');

// The identity file: what a server is to its clients, written out so it can be
// carried to a replacement machine. It is plain JSON with no passphrase, so
// what matters is that it reads back exactly, and that anything which is not a
// whole identity is refused rather than half imported.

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
    ClientEncryption: 'Required',
    Sdk: { ApiKey: 'k'.repeat(48), Enabled: false },
    RemoteDevices: [
      {
        DeviceID: 'device-1',
        TokenHash: 'd'.repeat(64),
        DeviceName: 'iPad',
        Platform: 'ios',
        PairedAt: 1700000000004,
        LastSeenAt: null,
      },
    ],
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

test('a file reads back as exactly the identity that was exported', () => {
  const Payload = makePayload();
  const Text = Format.WriteIdentityFile(Payload, ABOUT);
  const Read = Format.ReadIdentityFile(Text);
  assert.deepEqual(Read.Payload, Payload);
  assert.deepEqual(Read.Header, {
    ...ABOUT,
    Fingerprint: CertificateFingerprint(Payload.Tls.Certificate),
    ClientKeyCount: 2,
    ClientEncryption: 'Required',
  });
});

test('the Client Encryption setting goes with the identity', () => {
  for (const Setting of Format.CLIENT_ENCRYPTION_VALUES) {
    const Payload = { ...makePayload(), ClientEncryption: Setting };
    const Text = Format.WriteIdentityFile(Payload, ABOUT);
    assert.equal(JSON.parse(Text).ClientEncryption, Setting);
    const Read = Format.ReadIdentityFile(Text);
    assert.equal(Read.Payload.ClientEncryption, Setting);
    assert.equal(Read.Header.ClientEncryption, Setting);
  }
  // However it was typed into a file by hand, it is the setting's own spelling.
  const Typed = JSON.parse(Format.WriteIdentityFile(makePayload(), ABOUT));
  Typed.ClientEncryption = ' required ';
  assert.equal(Format.ReadIdentityFile(JSON.stringify(Typed)).Payload.ClientEncryption, 'Required');
});

test('a file from before the setting was carried still imports, and brings none', () => {
  const Old = JSON.parse(Format.WriteIdentityFile(makePayload(), ABOUT));
  delete Old.ClientEncryption;
  const Read = Format.ReadIdentityFile(JSON.stringify(Old));
  assert.equal(Read.Payload.ClientEncryption, null);
  assert.equal(Read.Header.ClientEncryption, null);
  // And an identity with none writes a file without the line at all.
  const Text = Format.WriteIdentityFile({ ...makePayload(), ClientEncryption: null }, ABOUT);
  assert.equal('ClientEncryption' in JSON.parse(Text), false);
});

test('a setting that is not one of the three is damage, not a guess', () => {
  for (const Bad of ['Strict', '', 'On', 3, true, {}, ['Required']]) {
    const File = JSON.parse(Format.WriteIdentityFile(makePayload(), ABOUT));
    File.ClientEncryption = Bad;
    assert.equal(
      problemOf(() => Format.ReadIdentityFile(JSON.stringify(File))),
      'damaged',
      JSON.stringify(Bad)
    );
  }
});

test('a file from before the SDK key was carried still imports, and brings none', () => {
  const Old = JSON.parse(Format.WriteIdentityFile(makePayload(), ABOUT));
  delete Old.Sdk;
  assert.equal(Format.ReadIdentityFile(JSON.stringify(Old)).Payload.Sdk, null);
  // And an identity with none writes a file without the line at all.
  const Text = Format.WriteIdentityFile({ ...makePayload(), Sdk: null }, ABOUT);
  assert.equal('Sdk' in JSON.parse(Text), false);
});

test('SDK settings that are not whole are damage, not a guess', () => {
  for (const Bad of ['key', 3, [], {}, { ApiKey: 'x' }, { ApiKey: 3, Enabled: true }]) {
    const File = JSON.parse(Format.WriteIdentityFile(makePayload(), ABOUT));
    File.Sdk = Bad;
    assert.equal(
      problemOf(() => Format.ReadIdentityFile(JSON.stringify(File))),
      'damaged',
      JSON.stringify(Bad)
    );
  }
});

test('the version stays 1: older servers read the file and skip what they do not know', () => {
  assert.equal(JSON.parse(Format.WriteIdentityFile(makePayload(), ABOUT)).Version, 1);
});

test('the file is readable JSON that says what it is', () => {
  const File = JSON.parse(Format.WriteIdentityFile(makePayload(), ABOUT));
  assert.equal(File.Format, 'ShowTrakServerIdentity');
  assert.equal(File.Version, 1);
  assert.equal(File.ExportedFrom, 'STAGE-SERVER');
  assert.equal(Format.FILE_EXTENSION, 'ShowTrakIdentity');
});

test('what a file claims about itself is not what is shown: the identity in it is', () => {
  const Payload = makePayload();
  const File = JSON.parse(Format.WriteIdentityFile(Payload, ABOUT));
  const Text = JSON.stringify({
    ...File,
    Fingerprint: '00:11:22',
    ClientKeyCount: 900,
  });
  const { Header } = Format.ReadIdentityFile(Text);
  assert.equal(Header.Fingerprint, CertificateFingerprint(Payload.Tls.Certificate));
  assert.equal(Header.ClientKeyCount, 2);
});

test('missing facts about where a file came from do not stop it being used', () => {
  const Payload = makePayload();
  const File = JSON.parse(Format.WriteIdentityFile(Payload, ABOUT));
  delete File.ExportedAt;
  delete File.ExportedFrom;
  delete File.ServerVersion;
  const Read = Format.ReadIdentityFile(JSON.stringify(File));
  assert.deepEqual(Read.Payload, Payload);
  assert.equal(Read.Header.ExportedFrom, '');
  assert.equal(Read.Header.ExportedAt, 0);
});

test('something that is not an identity file is called that', () => {
  for (const Text of ['', 'not json', '[]', '{}', '{"Format":"ShowTrak"}', 'null', '7']) {
    assert.equal(
      problemOf(() => Format.ReadIdentityFile(Text)),
      'not-identity-file',
      Text
    );
  }
});

test('a file from a newer server is refused as that, not as damaged', () => {
  const File = JSON.parse(Format.WriteIdentityFile(makePayload(), ABOUT));
  const Text = JSON.stringify({ ...File, Version: Format.FILE_VERSION + 1 });
  assert.equal(
    problemOf(() => Format.ReadIdentityFile(Text)),
    'newer-version'
  );
});

test('a file that is not whole is damaged, and nothing of it is used', () => {
  const Payload = makePayload();
  const File = JSON.parse(Format.WriteIdentityFile(Payload, ABOUT));
  const Other = CreateServerCertificate();
  for (const Change of [
    { Version: '1' },
    { Tls: { ...File.Tls, PrivateKey: Other.PrivateKey } },
    { Tls: { ...File.Tls, Certificate: 'nonsense' } },
    { Tls: { Certificate: File.Tls.Certificate } },
    { Tls: null },
    { Identity: { Token: '   ', CreatedAt: 1 } },
    { Identity: null },
    { ClientKeys: null },
    { ClientKeys: { c: { Hash: 'short', SetAt: 1 } } },
    { ClientKeys: { c: 'a'.repeat(64) } },
  ]) {
    assert.equal(
      problemOf(() => Format.ReadIdentityFile(JSON.stringify({ ...File, ...Change }))),
      'damaged',
      JSON.stringify(Change).slice(0, 80)
    );
  }
});

test('an identity is only whole with a key that fits its certificate', () => {
  const Payload = makePayload();
  assert.deepEqual(Format.ValidatePayload(Payload), Payload);
  const Other = CreateServerCertificate();
  for (const Value of [
    { ...Payload, Tls: { ...Payload.Tls, PrivateKey: Other.PrivateKey } },
    null,
    'text',
  ]) {
    assert.equal(
      problemOf(() => Format.ValidatePayload(Value)),
      'damaged'
    );
  }
  // And one that is not whole is never written out as a file.
  assert.equal(
    problemOf(() =>
      Format.WriteIdentityFile(
        { ...Payload, Tls: { ...Payload.Tls, PrivateKey: Other.PrivateKey } },
        ABOUT
      )
    ),
    'damaged'
  );
});

test('an identity read back carries nothing it was not meant to', () => {
  const Payload = makePayload();
  const Cleaned = Format.ValidatePayload({
    ...Payload,
    Extra: 'x',
    Sdk: { ...Payload.Sdk, Extra: 'x' },
    RemoteDevices: [{ ...Payload.RemoteDevices[0], Extra: 'x' }, { DeviceID: 'no-token' }],
    Identity: { ...Payload.Identity, Extra: 'x' },
    ClientKeys: { c: { Hash: 'c'.repeat(64), SetAt: 5, Key: 'never stored' } },
  });
  assert.deepEqual(Object.keys(Cleaned).sort(), [
    'ClientEncryption',
    'ClientKeys',
    'Identity',
    'RemoteDevices',
    'Sdk',
    'Tls',
  ]);
  assert.deepEqual(Cleaned.Sdk, Payload.Sdk);
  assert.deepEqual(Cleaned.RemoteDevices, Payload.RemoteDevices);
  assert.deepEqual(Cleaned.Identity, Payload.Identity);
  assert.deepEqual(Cleaned.ClientKeys, { c: { Hash: 'c'.repeat(64), SetAt: 5 } });
});

test('every problem has a sentence for the operator, without an em dash', () => {
  for (const Problem of ['not-identity-file', 'newer-version', 'damaged']) {
    const Message = new Format.IdentityFileError(Problem).message;
    assert.ok(Message.length > 10);
    assert.equal(Message.includes('—'), false);
  }
});
