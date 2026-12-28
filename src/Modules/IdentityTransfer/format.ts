// The file a server's identity is carried in from one machine to another.
//
// What makes a ShowTrak Server "the same server" to its clients is kept with
// the installation, not in the show file: the identity token clients lock on
// to, the TLS certificate and key they pinned, and the record of each client's
// own key. A replacement machine that opens the same show file without these is
// a stranger: clients that pinned the old certificate refuse it.
//
// With them goes the Client Encryption setting (Off, Preferred, Required). It
// is kept with the installation too, and a replacement server that came up on
// the default would quietly be less strict than the one it replaces.
//
// So do the SDK API key and the switch for the SDK API, which are kept with the
// installation as well: integrations (Companion, the SDK) are set up with that
// key and would be refused by a replacement that made one of its own.
//
// And the paired ShowTrak Remote devices, for the same reason. (By a hash of what
// each one signs in with, as they are stored.)
//
// The file holds all of it, as readable JSON. One of them is the private key,
// and whoever has the file can pass for this server to every client. It is not
// encrypted (the operator asked for a file that simply opens, with nothing to
// remember or lose): it is to be looked after like a key, and the export
// dialog says so.
//
// Nothing here touches the disk or the running server; see ./index.
import { IsArray, IsObject } from '@showtrak/protocol/common';
import type { RemoteDeviceRow } from '../DB/rows';
import { ReadRemoteDevices } from '../RemoteDeviceManager/device-rows';
import { CertificateFingerprint, KeyMatchesCertificate } from '../SecureTransport/certificate';

export const FILE_FORMAT = 'ShowTrakServerIdentity';
export const FILE_VERSION = 1;
export const FILE_EXTENSION = 'ShowTrakIdentity';
/** Far more than a real file: a few hundred bytes for each client ever adopted. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

const CLIENT_KEY_HASH = /^[0-9a-f]{64}$/;

/** The values of the Client Encryption setting, as it stores them. */
export const CLIENT_ENCRYPTION_VALUES = ['Off', 'Preferred', 'Required'] as const;
export type ClientEncryptionValue = (typeof CLIENT_ENCRYPTION_VALUES)[number];

function ReadClientEncryption(Value: unknown): ClientEncryptionValue | null {
  if (typeof Value !== 'string') return null;
  const Wanted = Value.trim().toLowerCase();
  return CLIENT_ENCRYPTION_VALUES.find((Known) => Known.toLowerCase() === Wanted) || null;
}

export interface IdentityPayload {
  /** The token clients lock on to (Storage/server-identity.json). */
  Identity: { Token: string; CreatedAt: number };
  /** The certificate clients pinned, and its key (Storage/server-tls.json). */
  Tls: { Certificate: string; PrivateKey: string; CreatedAt: number };
  /** A hash of each client's own key (Storage/client-keys.json). */
  ClientKeys: Record<string, { Hash: string; SetAt: number }>;
  /**
   * The Client Encryption setting the server had. Null in a file made before
   * it was carried: the importing server then keeps its own.
   */
  ClientEncryption: ClientEncryptionValue | null;
  /**
   * The SDK API as the server had it. Null in a file made before it was
   * carried: the importing server then keeps its own.
   */
  Sdk: SdkSettings | null;
  /**
   * The paired ShowTrak Remote devices (Storage/remote-devices.json). Null in a
   * file made before they were carried: the importing server then keeps its own.
   */
  RemoteDevices: RemoteDeviceRow[] | null;
}

export interface SdkSettings {
  /** Empty when the server had none: the importing server then keeps its own. */
  ApiKey: string;
  Enabled: boolean;
}

function ReadSdkSettings(Value: unknown): SdkSettings | null {
  if (!IsObject(Value)) return null;
  const { ApiKey, Enabled } = Value;
  return typeof ApiKey === 'string' && typeof Enabled === 'boolean' ? { ApiKey, Enabled } : null;
}

/** What the file says about itself. */
export interface IdentityFileHeader {
  ExportedAt: number;
  /** The host name of the machine it was exported on. */
  ExportedFrom: string;
  ServerVersion: string;
  /** SHA-256 of the certificate, colon-separated hex. */
  Fingerprint: string;
  ClientKeyCount: number;
  ClientEncryption: ClientEncryptionValue | null;
}

export type IdentityFileProblem =
  /** Not one of these files at all. */
  | 'not-identity-file'
  /** Made by a newer ShowTrak Server than this one. */
  | 'newer-version'
  /** One of these files, and not whole. */
  | 'damaged';

const PROBLEM_MESSAGES: Record<IdentityFileProblem, string> = {
  'not-identity-file': 'This is not a ShowTrak Server identity file.',
  'newer-version':
    'This identity file was made by a newer ShowTrak Server. Update this one and try again.',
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

/**
 * Checks that a value is a whole identity, and returns it with nothing else
 * in it. Throws `damaged` otherwise.
 */
export function ValidatePayload(Value: unknown): IdentityPayload {
  const Fail = (): never => {
    throw new IdentityFileError('damaged');
  };
  if (!IsObject(Value)) return Fail();
  const { Identity, Tls, ClientKeys, ClientEncryption, Sdk, RemoteDevices } = Value;
  // Absent is an older file. Present and not one of the three is not something
  // to guess at: this decides whether unencrypted clients are let in.
  if (ClientEncryption !== undefined && ClientEncryption !== null) {
    if (ReadClientEncryption(ClientEncryption) === null) return Fail();
  }
  if (Sdk !== undefined && Sdk !== null && ReadSdkSettings(Sdk) === null) return Fail();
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
    ClientEncryption: ReadClientEncryption(ClientEncryption),
    Sdk: ReadSdkSettings(Sdk),
    RemoteDevices: IsArray(RemoteDevices) ? ReadRemoteDevices(RemoteDevices) : null,
  };
}

/** The text of an identity file. */
export function WriteIdentityFile(
  Payload: IdentityPayload,
  About: { ExportedAt: number; ExportedFrom: string; ServerVersion: string }
): string {
  const Whole = ValidatePayload(Payload);
  return `${JSON.stringify(
    {
      Format: FILE_FORMAT,
      Version: FILE_VERSION,
      ExportedAt: About.ExportedAt,
      ExportedFrom: About.ExportedFrom,
      ServerVersion: About.ServerVersion,
      Fingerprint: CertificateFingerprint(Whole.Tls.Certificate),
      ClientKeyCount: Object.keys(Whole.ClientKeys).length,
      ...(Whole.ClientEncryption ? { ClientEncryption: Whole.ClientEncryption } : {}),
      // Servers up to 3.38.1-beta06 do not know it and skip it.
      ...(Whole.Sdk ? { Sdk: Whole.Sdk } : {}),
      // Nor up to 3.38.1-beta08 this.
      ...(Whole.RemoteDevices ? { RemoteDevices: Whole.RemoteDevices } : {}),
      Identity: Whole.Identity,
      Tls: Whole.Tls,
      ClientKeys: Whole.ClientKeys,
    },
    null,
    2
  )}\n`;
}

/**
 * The identity in a file, and what the file says about itself. Throws an
 * IdentityFileError saying what is wrong with it. What is reported is taken
 * from the identity itself, not from what the file claims: the fingerprint
 * shown is that of the certificate that would be imported.
 */
export function ReadIdentityFile(Text: string): {
  Header: IdentityFileHeader;
  Payload: IdentityPayload;
} {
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
  const Payload = ValidatePayload(Parsed);
  return {
    Header: {
      ExportedAt: typeof Parsed.ExportedAt === 'number' ? Parsed.ExportedAt : 0,
      ExportedFrom:
        typeof Parsed.ExportedFrom === 'string' ? Parsed.ExportedFrom.slice(0, 256) : '',
      ServerVersion:
        typeof Parsed.ServerVersion === 'string' ? Parsed.ServerVersion.slice(0, 64) : '',
      Fingerprint: CertificateFingerprint(Payload.Tls.Certificate),
      ClientKeyCount: Object.keys(Payload.ClientKeys).length,
      ClientEncryption: Payload.ClientEncryption,
    },
    Payload,
  };
}
