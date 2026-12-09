const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

// The server's TLS certificate is DER written by hand (Node cannot create one),
// so every claim the module makes about it is checked here by reading the
// result back with Node's own parser, which is what a client's TLS stack does.
const { CertificateFingerprint, CreateServerCertificate, KeyMatchesCertificate } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'SecureTransport', 'certificate.js')
);

test('the certificate parses, is signed by its own key and is a CA', () => {
  const { Certificate, PrivateKey } = CreateServerCertificate();
  const x509 = new crypto.X509Certificate(Certificate);

  assert.equal(x509.subject, 'CN=ShowTrak Server');
  assert.equal(x509.issuer, 'CN=ShowTrak Server');
  assert.equal(x509.verify(x509.publicKey), true, 'self-signed');
  assert.equal(x509.ca, true, 'usable as its own trust anchor');
  assert.equal(x509.publicKey.asymmetricKeyType, 'ec');
  assert.equal(x509.publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.equal(x509.checkPrivateKey(crypto.createPrivateKey(PrivateKey)), true);
});

test('it is valid from 1970 until about a century from now', () => {
  const Now = new Date(Date.UTC(2026, 11, 9, 12, 0, 0));
  const x509 = new crypto.X509Certificate(CreateServerCertificate({ Now }).Certificate);

  // Not "from today": the dates are checked against the client's clock, and an
  // offline machine's clock can be years behind (see the clock tests below).
  assert.equal(new Date(x509.validFrom).toISOString(), '1970-01-01T00:00:00.000Z');
  // Past 2049, which needs the GeneralizedTime encoding rather than UTCTime.
  assert.equal(new Date(x509.validTo).toISOString(), '2126-12-09T00:00:00.000Z');
});

test('an end date before 2050 is still encoded so that it parses', () => {
  // Not reachable today (the end is a century out); this pins the UTCTime
  // branch of Time() for the end date as well.
  const Now = new Date(Date.UTC(1940, 0, 2));
  const x509 = new crypto.X509Certificate(CreateServerCertificate({ Now }).Certificate);
  assert.equal(new Date(x509.validFrom).toISOString(), '1970-01-01T00:00:00.000Z');
  assert.equal(new Date(x509.validTo).toISOString(), '2040-01-02T00:00:00.000Z');
});

// --- Clocks ------------------------------------------------------------------------
//
// A show network is often offline, with no time server: a client's clock can
// be days out, or years in the past after a flat clock battery. TLS checks the
// certificate's dates against the CLIENT's clock, so the dates must never be
// what stops a pinned client connecting.
//
// A clock cannot be moved in a test, so the same thing is done from the other
// side: a certificate made by a server whose clock is far ahead is what a
// client whose clock is far behind sees.

function pinnedConnect(Identity) {
  const tls = require('node:tls');
  return new Promise((resolve) => {
    const Server = tls.createServer({ cert: Identity.Certificate, key: Identity.PrivateKey }, (s) =>
      s.end()
    );
    Server.listen(0, '127.0.0.1', () => {
      const Socket = tls.connect({
        host: '127.0.0.1',
        port: Server.address().port,
        ca: [Identity.Certificate],
        rejectUnauthorized: true,
        checkServerIdentity: () => undefined,
      });
      const done = (Result) => {
        Socket.destroy();
        Server.close();
        resolve(Result);
      };
      Socket.once('secureConnect', () => done('connected'));
      Socket.once('error', (Err) => done(Err.code || Err.message));
    });
  });
}

test('a client whose clock is behind the server still connects', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  for (const Ahead of [3 * DAY, 400 * DAY, 20 * 365 * DAY]) {
    const Identity = CreateServerCertificate({ Now: new Date(Date.now() + Ahead) });
    assert.equal(await pinnedConnect(Identity), 'connected', `server ${Ahead / DAY} days ahead`);
  }
});

test('a client whose clock is ahead of the server still connects', async () => {
  // The server's clock was years behind when it made the certificate.
  const YEAR = 365 * 24 * 60 * 60 * 1000;
  for (const Behind of [1, 10, 40]) {
    const Identity = CreateServerCertificate({ Now: new Date(Date.now() - Behind * YEAR) });
    assert.equal(await pinnedConnect(Identity), 'connected', `server ${Behind} years behind`);
  }
});

test('every certificate has its own key and serial', () => {
  const A = new crypto.X509Certificate(CreateServerCertificate().Certificate);
  const B = new crypto.X509Certificate(CreateServerCertificate().Certificate);
  assert.notEqual(A.serialNumber, B.serialNumber);
  assert.notEqual(A.fingerprint256, B.fingerprint256);
  // A serial is a positive INTEGER: never more than 16 bytes plus a sign byte.
  for (let i = 0; i < 50; i++) {
    const Serial = new crypto.X509Certificate(CreateServerCertificate().Certificate).serialNumber;
    assert.match(Serial, /^[0-9A-F]{1,34}$/);
  }
});

test('the common name can be set', () => {
  const x509 = new crypto.X509Certificate(
    CreateServerCertificate({ CommonName: 'Front of House' }).Certificate
  );
  assert.equal(x509.subject, 'CN=Front of House');
});

test('the fingerprint is the SHA-256 of the certificate, and empty for anything else', () => {
  const { Certificate } = CreateServerCertificate();
  const x509 = new crypto.X509Certificate(Certificate);
  assert.equal(CertificateFingerprint(Certificate), x509.fingerprint256);
  assert.match(CertificateFingerprint(Certificate), /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(CertificateFingerprint('not a certificate'), '');
  assert.equal(CertificateFingerprint(''), '');
});

test('a key is only accepted with the certificate it was made for', () => {
  const A = CreateServerCertificate();
  const B = CreateServerCertificate();
  assert.equal(KeyMatchesCertificate(A.Certificate, A.PrivateKey), true);
  assert.equal(KeyMatchesCertificate(A.Certificate, B.PrivateKey), false);
  assert.equal(KeyMatchesCertificate(A.Certificate, 'garbage'), false);
  assert.equal(KeyMatchesCertificate('garbage', A.PrivateKey), false);
});
