// The file a server's identity is carried in from one machine to another.
//
// What makes a ShowTrak Server "the same server" to its clients is kept with
// the installation, not in the show file: the identity token clients lock on
// to, the TLS certificate and key they pinned, and the record of each client's
// own key. A replacement machine that opens the same show file without these is
// a stranger: clients that pinned the old certificate refuse it.
//
// The file holds all three. One of them is the private key, and whoever has it
// can pass for this server to every client, so the contents are encrypted with
// a passphrase the operator chooses (scrypt, then AES-256-GCM). A few facts
// stay readable, so the file can be told apart before the passphrase is asked
// for: where and when it was made, and the certificate's fingerprint (which is
// public anyway). They are bound to the encrypted part, so they cannot be
// changed without the passphrase failing.
//
// Nothing here touches the disk or the running server; see ./index.
import crypto from 'crypto';

import { IsObject } from '@showtrak/protocol/common';
import { CertificateFingerprint, KeyMatchesCertificate } from '../SecureTransport/certificate';

export const FILE_FORMAT = 'ShowTrakServerIdentity';
export const FILE_VERSION = 1;
export const FILE_EXTENSION = 'ShowTrakIdentity';
export const MIN_PASSPHRASE_LENGTH = 8;
export const MAX_PASSPHRASE_LENGTH = 1024;
/** Far more than a real file: a few hundred bytes for each client ever adopted. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

// scrypt, at a cost that takes a fraction of a second here and makes guessing
// passphrases against a copied file slow. N is written into the file, so it
// can be raised later without stranding older files.
const SCRYPT_N = 1 << 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
// What a file is allowed to ask of this machine: a damaged or hostile one must
// not be able to demand gigabytes of memory.
const SCRYPT_MIN_N = 1 << 14;
const SCRYPT_MAX_N = 1 << 20;

const CLIENT_KEY_HASH = /^[0-9a-f]{64}$/;

export interface IdentityPayload {
  /** The token clients lock on to (Storage/server-identity.json). */
  Identity: { Token: string; CreatedAt: number };
  /** The certificate clients pinned, and its key (Storage/server-tls.json). */
  Tls: { Certificate: string; PrivateKey: string; CreatedAt: number };
  /** A hash of each client's own key (Storage/client-keys.json). */
  ClientKeys: Record<string, { Hash: string; SetAt: number }>;
}

/** What can be read without the passphrase. */
export interface IdentityFileHeader {
  ExportedAt: number;
  /** The host name of the machine it was exported on. */
  ExportedFrom: string;
  ServerVersion: string;
  /** SHA-256 of the certificate, colon-separated hex. */
  Fingerprint: string;
  ClientKeyCount: number;
}

export type IdentityFileProblem =
  /** Not one of these files at all. */
  | 'not-identity-file'
  /** Made by a newer ShowTrak Server than this one. */
  | 'newer-version'
  | 'wrong-passphrase'
  /** One of these files, and not whole. */
  | 'damaged';

const PROBLEM_MESSAGES: Record<IdentityFileProblem, string> = {
  'not-identity-file': 'This is not a ShowTrak Server identity file.',
  'newer-version':
    'This identity file was made by a newer ShowTrak Server. Update this one and try again.',
  'wrong-passphrase': 'The passphrase is not the one this file was exported with.',
  damaged: 'This identity file is damaged and cannot be used.',
};

export class IdentityFileError extends Error {
  Problem: IdentityFileProblem;
  constructor(Problem: IdentityFileProblem) {
    super(PROBLEM_MESSAGES[Problem]);
    this.name = 'IdentityFileError';
    this.Problem = Problem;
  }
}

/** Why a passphrase cannot be used, or null when it can. */
export function PassphraseProblem(Passphrase: unknown): string | null {
  if (typeof Passphrase !== 'string' || Passphrase.length < MIN_PASSPHRASE_LENGTH) {
    return `The passphrase needs at least ${MIN_PASSPHRASE_LENGTH} characters.`;
  }
  if (Passphrase.length > MAX_PASSPHRASE_LENGTH) return 'The passphrase is too long.';
  return null;
}

function DeriveKey(Passphrase: string, Salt: Buffer, N: number, R: number, P: number): Buffer {
  return crypto.scryptSync(Passphrase.normalize('NFKC'), Salt, 32, {
    N,
    r: R,
    p: P,
    // scrypt needs about 128 * N * r bytes; Node's default limit is below that.
    maxmem: 256 * N * R,
  });
}

// The readable facts, in one fixed order: what the encrypted part is bound to.
function Binding(Header: IdentityFileHeader): Buffer {
  return Buffer.from(
    JSON.stringify([
      FILE_FORMAT,
      FILE_VERSION,
      Header.ExportedAt,
      Header.ExportedFrom,
      Header.ServerVersion,
      Header.Fingerprint,
      Header.ClientKeyCount,
    ]),
    'utf8'
  );
}

/**
 * Checks that a value is a whole identity, and returns it with nothing else
 * in it. Throws `damaged` otherwise.
 */
export function ValidatePayload(Value: unknown): IdentityPayload {
  const Fail = (): never => {
    throw new IdentityFileError('damaged');
  };
  if (!IsObject(Value)) return Fail();
  const { Identity, Tls, ClientKeys } = Value;
  if (!IsObject(Identity) || typeof Identity.Token !== 'string' || !Identity.Token.trim()) {
    return Fail();
  }
  if (Identity.Token.length > 256) return Fail();
  if (
    !IsObject(Tls) ||
    typeof Tls.Certificate !== 'string' ||
    typeof Tls.PrivateKey !== 'string' ||
    !KeyMatchesCertificate(Tls.Certificate, Tls.PrivateKey)
  ) {
    return Fail();
  }
  if (!IsObject(ClientKeys)) return Fail();
  const Keys: IdentityPayload['ClientKeys'] = {};
  for (const [UUID, Record] of Object.entries(ClientKeys)) {
    if (!UUID || UUID.length > 256) return Fail();
    if (!IsObject(Record) || typeof Record.Hash !== 'string') return Fail();
    if (!CLIENT_KEY_HASH.test(Record.Hash)) return Fail();
    Keys[UUID] = { Hash: Record.Hash, SetAt: typeof Record.SetAt === 'number' ? Record.SetAt : 0 };
  }
  const Time = (Given: unknown): number => (typeof Given === 'number' ? Given : Date.now());
  return {
    Identity: { Token: Identity.Token.trim(), CreatedAt: Time(Identity.CreatedAt) },
    Tls: {
      Certificate: Tls.Certificate,
      PrivateKey: Tls.PrivateKey,
      CreatedAt: Time(Tls.CreatedAt),
    },
    ClientKeys: Keys,
  };
}

/** The text of an identity file: the payload, encrypted with the passphrase. */
export function SealIdentity(
  Payload: IdentityPayload,
  Passphrase: string,
  About: { ExportedAt: number; ExportedFrom: string; ServerVersion: string }
): string {
  const Header: IdentityFileHeader = {
    ExportedAt: About.ExportedAt,
    ExportedFrom: About.ExportedFrom,
    ServerVersion: About.ServerVersion,
    Fingerprint: CertificateFingerprint(Payload.Tls.Certificate),
    ClientKeyCount: Object.keys(Payload.ClientKeys).length,
  };
  const Salt = crypto.randomBytes(16);
  const IV = crypto.randomBytes(12);
  const Key = DeriveKey(Passphrase, Salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  const Cipher = crypto.createCipheriv('aes-256-gcm', Key, IV);
  Cipher.setAAD(Binding(Header));
  const Data = Buffer.concat([Cipher.update(JSON.stringify(Payload), 'utf8'), Cipher.final()]);
  return `${JSON.stringify(
    {
      Format: FILE_FORMAT,
      Version: FILE_VERSION,
      ...Header,
      Kdf: {
        Name: 'scrypt',
        N: SCRYPT_N,
        R: SCRYPT_R,
        P: SCRYPT_P,
        Salt: Salt.toString('base64'),
      },
      Cipher: {
        Name: 'aes-256-gcm',
        IV: IV.toString('base64'),
        Tag: Cipher.getAuthTag().toString('base64'),
      },
      Data: Data.toString('base64'),
    },
    null,
    2
  )}\n`;
}

interface ParsedFile {
  Header: IdentityFileHeader;
  N: number;
  R: number;
  P: number;
  Salt: Buffer;
  IV: Buffer;
  Tag: Buffer;
  Data: Buffer;
}

function Parse(Text: string): ParsedFile {
  let Parsed: unknown;
  try {
    Parsed = JSON.parse(Text);
  } catch {
    throw new IdentityFileError('not-identity-file');
  }
  if (!IsObject(Parsed) || Parsed.Format !== FILE_FORMAT) {
    throw new IdentityFileError('not-identity-file');
  }
  if (typeof Parsed.Version !== 'number') throw new IdentityFileError('damaged');
  if (Parsed.Version > FILE_VERSION) throw new IdentityFileError('newer-version');

  const { Kdf, Cipher, Data } = Parsed;
  const Bytes = (Given: unknown, Length: number | null): Buffer => {
    if (typeof Given !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(Given)) {
      throw new IdentityFileError('damaged');
    }
    const Decoded = Buffer.from(Given, 'base64');
    if (Length !== null ? Decoded.length !== Length : Decoded.length === 0) {
      throw new IdentityFileError('damaged');
    }
    return Decoded;
  };
  if (
    !IsObject(Kdf) ||
    Kdf.Name !== 'scrypt' ||
    typeof Kdf.N !== 'number' ||
    !Number.isInteger(Kdf.N) ||
    Kdf.N < SCRYPT_MIN_N ||
    Kdf.N > SCRYPT_MAX_N ||
    (Kdf.N & (Kdf.N - 1)) !== 0 ||
    Kdf.R !== SCRYPT_R ||
    Kdf.P !== SCRYPT_P ||
    !IsObject(Cipher) ||
    Cipher.Name !== 'aes-256-gcm' ||
    typeof Parsed.ExportedAt !== 'number' ||
    typeof Parsed.ExportedFrom !== 'string' ||
    typeof Parsed.ServerVersion !== 'string' ||
    typeof Parsed.Fingerprint !== 'string' ||
    typeof Parsed.ClientKeyCount !== 'number'
  ) {
    throw new IdentityFileError('damaged');
  }
  return {
    Header: {
      ExportedAt: Parsed.ExportedAt,
      ExportedFrom: Parsed.ExportedFrom,
      ServerVersion: Parsed.ServerVersion,
      Fingerprint: Parsed.Fingerprint,
      ClientKeyCount: Parsed.ClientKeyCount,
    },
    N: Kdf.N,
    R: SCRYPT_R,
    P: SCRYPT_P,
    Salt: Bytes(Kdf.Salt, 16),
    IV: Bytes(Cipher.IV, 12),
    Tag: Bytes(Cipher.Tag, 16),
    Data: Bytes(Data, null),
  };
}

/** What an identity file says about itself, before any passphrase. */
export function ReadIdentityHeader(Text: string): IdentityFileHeader {
  return Parse(Text).Header;
}

/** The identity in a file. Throws an IdentityFileError saying what is wrong. */
export function OpenIdentity(Text: string, Passphrase: string): IdentityPayload {
  const File = Parse(Text);
  const Key = DeriveKey(Passphrase, File.Salt, File.N, File.R, File.P);
  let Plain: string;
  try {
    const Decipher = crypto.createDecipheriv('aes-256-gcm', Key, File.IV);
    Decipher.setAAD(Binding(File.Header));
    Decipher.setAuthTag(File.Tag);
    Plain = Buffer.concat([Decipher.update(File.Data), Decipher.final()]).toString('utf8');
  } catch {
    // The wrong passphrase and a changed file fail the same check. The
    // passphrase is by far the likelier, and is what the operator can act on.
    throw new IdentityFileError('wrong-passphrase');
  }
  let Parsed: unknown;
  try {
    Parsed = JSON.parse(Plain);
  } catch {
    throw new IdentityFileError('damaged');
  }
  const Payload = ValidatePayload(Parsed);
  if (CertificateFingerprint(Payload.Tls.Certificate) !== File.Header.Fingerprint) {
    throw new IdentityFileError('damaged');
  }
  return Payload;
}
