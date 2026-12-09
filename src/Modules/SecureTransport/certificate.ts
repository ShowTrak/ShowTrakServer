// A self-signed X.509 certificate for the server's TLS listener, built by hand.
//
// Node can parse and verify certificates but cannot create one, and the usual
// answer is a dependency that drags in a whole ASN.1/PKI toolkit. What is needed
// here is one fixed shape - an ECDSA P-256 key signing its own certificate - so
// the DER is written directly: a few dozen lines that never change, checked in
// the tests by parsing the result back with Node's own X509Certificate.
//
// What is in it, and why:
//   - P-256 / ecdsa-with-SHA256: supported by every TLS stack a client could
//     have, including the BoringSSL inside Electron.
//   - The same name as issuer and subject, and a random serial. Clients pin the
//     whole certificate, so none of this is ever matched against anything.
//   - Valid from 1970 until about a century from now. A pin is trust in a key,
//     not in a date, and TLS still checks the dates against the CLIENT's clock.
//     Show machines are often offline with no time sync, and a flat clock
//     battery restarts a clock years in the past; a certificate "not valid
//     yet" there would lock that client out for no reason it could act on. Nor
//     may it expire on a server whose operator has no reason to know it has
//     one. Dates from 2050 must be GeneralizedTime (RFC 5280 4.1.2.5), which is
//     why Time() has two encodings.
//   - basicConstraints CA:TRUE, so the pinned certificate is accepted as its own
//     trust anchor by verifiers that insist on one.
//   - No subjectAltName: the server's address changes, and clients check the
//     pin instead of the host name.
import crypto from 'crypto';

export interface ServerCertificate {
  /** PEM, as handed to tls.createServer and sent to clients. */
  Certificate: string;
  /** PKCS#8 PEM. Never leaves this machine. */
  PrivateKey: string;
}

// The earliest date a client's clock could plausibly show (the Unix epoch).
const VALID_FROM = new Date(0);
const VALID_YEARS = 100;

function Length(Size: number): Buffer {
  if (Size < 0x80) return Buffer.from([Size]);
  const Bytes: number[] = [];
  for (let Rest = Size; Rest > 0; Rest = Math.floor(Rest / 256)) Bytes.unshift(Rest % 256);
  return Buffer.from([0x80 | Bytes.length, ...Bytes]);
}

function Tlv(Tag: number, ...Parts: Buffer[]): Buffer {
  const Body = Buffer.concat(Parts);
  return Buffer.concat([Buffer.from([Tag]), Length(Body.length), Body]);
}

const Sequence = (...Parts: Buffer[]) => Tlv(0x30, ...Parts);
const SetOf = (...Parts: Buffer[]) => Tlv(0x31, ...Parts);
const Utf8 = (Text: string) => Tlv(0x0c, Buffer.from(Text, 'utf8'));
const True = () => Tlv(0x01, Buffer.from([0xff]));

function Oid(Dotted: string): Buffer {
  const [First = 0, Second = 0, ...Others] = Dotted.split('.').map(Number);
  const Bytes = [First * 40 + Second];
  for (const Arc of Others) {
    const Group = [Arc & 0x7f];
    for (let Rest = Arc >>> 7; Rest > 0; Rest >>>= 7) Group.unshift((Rest & 0x7f) | 0x80);
    Bytes.push(...Group);
  }
  return Tlv(0x06, Buffer.from(Bytes));
}

/** A non-negative INTEGER: minimal length, with a leading zero if the top bit is set. */
function UnsignedInteger(Value: Buffer): Buffer {
  let Bytes = Buffer.from(Value);
  while (Bytes.length > 1 && Bytes[0] === 0 && !(Bytes.readUInt8(1) & 0x80)) {
    Bytes = Bytes.subarray(1);
  }
  if (Bytes.readUInt8(0) & 0x80) Bytes = Buffer.concat([Buffer.from([0]), Bytes]);
  return Tlv(0x02, Bytes);
}

function Time(When: Date): Buffer {
  const Pad = (Value: number, Width = 2) => String(Value).padStart(Width, '0');
  const Year = When.getUTCFullYear();
  const Rest =
    Pad(When.getUTCMonth() + 1) +
    Pad(When.getUTCDate()) +
    Pad(When.getUTCHours()) +
    Pad(When.getUTCMinutes()) +
    Pad(When.getUTCSeconds()) +
    'Z';
  return Year < 2050
    ? Tlv(0x17, Buffer.from(Pad(Year % 100) + Rest))
    : Tlv(0x18, Buffer.from(Pad(Year, 4) + Rest));
}

function ToPem(Der: Buffer): string {
  const Lines = Der.toString('base64').match(/.{1,64}/g) || [];
  return `-----BEGIN CERTIFICATE-----\n${Lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/** Generate a key pair and the certificate it signs for itself. */
export function CreateServerCertificate(
  Options: { CommonName?: string; Now?: Date } = {}
): ServerCertificate {
  const Now = Options.Now || new Date();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  const Name = Sequence(
    SetOf(Sequence(Oid('2.5.4.3'), Utf8(Options.CommonName || 'ShowTrak Server')))
  );
  const SignatureAlgorithm = Sequence(Oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const NotBefore = VALID_FROM;
  const NotAfter = new Date(
    Date.UTC(Now.getUTCFullYear() + VALID_YEARS, Now.getUTCMonth(), Now.getUTCDate())
  );
  const BasicConstraints = Sequence(
    Oid('2.5.29.19'),
    True(), // critical
    Tlv(0x04, Sequence(True())) // cA TRUE
  );

  const ToBeSigned = Sequence(
    Tlv(0xa0, UnsignedInteger(Buffer.from([2]))), // version 3
    UnsignedInteger(crypto.randomBytes(16)),
    SignatureAlgorithm,
    Name,
    Sequence(Time(NotBefore), Time(NotAfter)),
    Name,
    publicKey.export({ type: 'spki', format: 'der' }),
    Tlv(0xa3, Sequence(BasicConstraints))
  );
  const Signature = crypto.sign('sha256', ToBeSigned, { key: privateKey, dsaEncoding: 'der' });
  const Certificate = Sequence(
    ToBeSigned,
    SignatureAlgorithm,
    Tlv(0x03, Buffer.from([0]), Signature)
  );

  return {
    Certificate: ToPem(Certificate),
    PrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** SHA-256 of the certificate, as upper-case colon-separated hex. Empty if it does not parse. */
export function CertificateFingerprint(Certificate: string): string {
  try {
    return new crypto.X509Certificate(Certificate).fingerprint256;
  } catch {
    return '';
  }
}

/** True when the private key is the one the certificate was made for. */
export function KeyMatchesCertificate(Certificate: string, PrivateKey: string): boolean {
  try {
    return new crypto.X509Certificate(Certificate).checkPrivateKey(
      crypto.createPrivateKey(PrivateKey)
    );
  } catch {
    return false;
  }
}
