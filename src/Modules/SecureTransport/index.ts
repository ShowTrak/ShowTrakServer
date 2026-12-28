// Encrypted client connections.
//
// The server has always spoken plain HTTP and WebSocket to its clients. This
// module lets a client encrypt that connection without changing anything an
// older client sees:
//
//   - The server makes itself a key pair and a self-signed certificate once,
//     and keeps them with this installation (Storage/server-tls.json), beside
//     the identity token. Nothing here is per show file.
//   - TLS is answered ON THE SAME PORT as plain HTTP (see ./listener). No second
//     port, so firewall rules, manual endpoints and mDNS are untouched, and a
//     client that knows nothing of TLS connects exactly as it always did.
//   - The certificate is offered to clients in the capability reply and with
//     Adopt. A client pins it and from then on connects over TLS, accepting
//     only that certificate (trust on first use, like adoption itself).
//   - A client proves it is the machine that pinned by presenting a secret of
//     its own on every encrypted connection. Only a SHA-256 of it is kept here
//     (Storage/client-keys.json), and the first one seen for a client under
//     Preferred or Required is taken on trust.
//
// The policy (off / preferred / required) lives in ./policy; the connection
// rules that use all of this are in Server/client-namespace.
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

import { Manager as AppDataManager } from '../AppData';
import { CreateLogger } from '../Logger';
import { CreateStoredFileReader } from '../Shared/stored-file';
import { ReplaceFileSync } from '@showtrak/protocol/runtime';
import { IsObject } from '@showtrak/protocol/common';
import { NewClientKeys } from './new-client-keys';
import {
  CertificateFingerprint,
  CreateServerCertificate,
  KeyMatchesCertificate,
} from './certificate';

const Logger = CreateLogger('SecureTransport');

export interface ServerTlsIdentity {
  Certificate: string;
  PrivateKey: string;
  /** SHA-256 of the certificate, colon-separated hex. What an operator can compare. */
  Fingerprint: string;
  CreatedAt: number;
}

/** What a client's presented key turned out to be. */
export type ClientKeyVerdict =
  /** Not a usable key (absent, or not 64 hex characters). */
  | 'none'
  /** No key is on record for this client: the first one is taken on trust. */
  | 'new'
  | 'match'
  | 'mismatch';

const CLIENT_KEY_PATTERN = /^[0-9a-f]{64}$/i;

function IdentityFilePath(): string {
  return path.join(AppDataManager.GetStorageDirectory(), 'server-tls.json');
}

function ClientKeysFilePath(): string {
  return path.join(AppDataManager.GetStorageDirectory(), 'client-keys.json');
}

/**
 * Write a file only this user can read. The mode is applied on creation by
 * POSIX systems; on Windows the file inherits the profile folder's ACL, which
 * is already private to the user.
 */
function WritePrivateFile(FilePath: string, Text: string): void {
  ReplaceFileSync(FilePath, Text);
  try {
    fs.chmodSync(FilePath, 0o600);
  } catch {
    /* intentional: best-effort (not meaningful on Windows) */
  }
}

// --- Server certificate ----------------------------------------------------------

let cachedIdentity: ServerTlsIdentity | null = null;

// Every client that has connected encrypted trusts the certificate in this file
// and nothing else, so a new one is only ever made when there is none, or when
// what is there is beyond use.
const ReadIdentityFile = CreateStoredFileReader(IdentityFilePath, (FilePath, Err) =>
  Logger.error(
    `This server's TLS certificate cannot be read, so encrypted clients cannot connect until it can: ${FilePath}`,
    Err
  )
);

// What cannot be used is kept beside the new one: it is what clients trust, and
// somebody may be able to put it right or have it to compare with a backup. Once
// a run: were the new one not saved (a full disk), this would come round again
// with every connection.
let KeptDamagedFile = false;

function KeepDamagedFile(): void {
  if (KeptDamagedFile) return;
  KeptDamagedFile = true;
  const Kept = `${IdentityFilePath()}.damaged-${Date.now()}`;
  try {
    fs.copyFileSync(IdentityFilePath(), Kept);
    fs.chmodSync(Kept, 0o600);
    Logger.warn(
      `The stored TLS certificate cannot be used; making a new one. The old file is kept as ${Kept}`
    );
  } catch (Err) {
    Logger.error('The stored TLS certificate cannot be used, nor a copy of it kept:', Err);
  }
}

function LoadIdentity(): ServerTlsIdentity | null {
  const Text = ReadIdentityFile();
  if (Text === null) return null;
  const Identity = ParseIdentity(Text);
  if (!Identity) KeepDamagedFile();
  return Identity;
}

function ParseIdentity(Text: string): ServerTlsIdentity | null {
  let Parsed: unknown;
  try {
    Parsed = JSON.parse(Text);
  } catch {
    return null;
  }
  if (!IsObject(Parsed)) return null;
  const { Certificate, PrivateKey, CreatedAt } = Parsed;
  if (typeof Certificate !== 'string' || typeof PrivateKey !== 'string') return null;
  // A certificate without its key (or a damaged file) cannot serve TLS. Clients
  // that pinned it are stranded either way, so start again rather than fail.
  if (!KeyMatchesCertificate(Certificate, PrivateKey)) return null;
  return {
    Certificate,
    PrivateKey,
    Fingerprint: CertificateFingerprint(Certificate),
    CreatedAt: typeof CreatedAt === 'number' ? CreatedAt : Date.now(),
  };
}

function CreateIdentity(): ServerTlsIdentity {
  const Created = CreateServerCertificate();
  const Identity: ServerTlsIdentity = {
    ...Created,
    Fingerprint: CertificateFingerprint(Created.Certificate),
    CreatedAt: Date.now(),
  };
  WritePrivateFile(
    IdentityFilePath(),
    JSON.stringify(
      {
        Certificate: Identity.Certificate,
        PrivateKey: Identity.PrivateKey,
        CreatedAt: Identity.CreatedAt,
      },
      null,
      2
    )
  );
  Logger.log(`Generated this server's TLS certificate (SHA-256 ${Identity.Fingerprint})`);
  return Identity;
}

// --- Client keys -----------------------------------------------------------------

interface ClientKeyRecord {
  Hash: string;
  SetAt: number;
}

let cachedClientKeys: Map<string, ClientKeyRecord> | null = null;

const ReadClientKeysFile = CreateStoredFileReader(ClientKeysFilePath, (FilePath, Err) =>
  Logger.error(
    `The client keys on record cannot be read, so clients are taken on trust until they can: ${FilePath}`,
    Err
  )
);

// Throws while the file is there but cannot be read: whoever is about to change
// the record must not save what little it knows over all the others.
function LoadClientKeys(): Map<string, ClientKeyRecord> {
  if (cachedClientKeys) return cachedClientKeys;
  const Keys = new Map<string, ClientKeyRecord>();
  const Text = ReadClientKeysFile();
  try {
    const Parsed: unknown = Text === null ? null : JSON.parse(Text);
    if (IsObject(Parsed)) {
      for (const [UUID, Value] of Object.entries(Parsed)) {
        if (!IsObject(Value) || typeof Value.Hash !== 'string') continue;
        Keys.set(UUID, {
          Hash: Value.Hash,
          SetAt: typeof Value.SetAt === 'number' ? Value.SetAt : 0,
        });
      }
    }
  } catch {
    /* intentional: a damaged file reads as no keys on record */
  }
  cachedClientKeys = Keys;
  return Keys;
}

// The same, for looking or for a change that can wait: null when it cannot be read
// (said in the log where it failed).
function ClientKeysIfReadable(): Map<string, ClientKeyRecord> | null {
  try {
    return LoadClientKeys();
  } catch {
    return null;
  }
}

function SaveClientKeys(Keys: Map<string, ClientKeyRecord>): void {
  try {
    WritePrivateFile(ClientKeysFilePath(), JSON.stringify(Object.fromEntries(Keys), null, 2));
  } catch (Err) {
    // The in-memory record still protects this run; the client is taken on
    // trust again after a restart.
    Logger.error('Failed to save client keys:', Err);
  }
}

function HashClientKey(Key: string): string {
  return crypto.createHash('sha256').update(Key.toLowerCase(), 'utf8').digest('hex');
}

function HashesEqual(A: string, B: string): boolean {
  const Left = Buffer.from(A, 'utf8');
  const Right = Buffer.from(B, 'utf8');
  return Left.length === Right.length && crypto.timingSafeEqual(Left, Right);
}

export const Manager = {
  /**
   * This server's certificate and key, created on first use. Throws while the
   * file they are in is there but cannot be read.
   */
  GetIdentity(): ServerTlsIdentity {
    if (cachedIdentity) return cachedIdentity;
    AppDataManager.Initialize();
    cachedIdentity = LoadIdentity() || CreateIdentity();
    return cachedIdentity;
  },

  GetCertificate(): string {
    return Manager.GetIdentity().Certificate;
  },

  GetFingerprint(): string {
    return Manager.GetIdentity().Fingerprint;
  },

  /** A client key as the client sent it, or '' when it is not one. */
  NormalizeClientKey(Value: unknown): string {
    return typeof Value === 'string' && CLIENT_KEY_PATTERN.test(Value) ? Value.toLowerCase() : '';
  },

  /** Compare a presented key with the one on record. Changes nothing. */
  CheckClientKey(UUID: string, Key: unknown): ClientKeyVerdict {
    const Presented = Manager.NormalizeClientKey(Key);
    if (!Presented) return 'none';
    const Record = ClientKeysIfReadable()?.get(UUID);
    if (!Record) return 'new';
    return HashesEqual(Record.Hash, HashClientKey(Presented)) ? 'match' : 'mismatch';
  },

  HasClientKey(UUID: string): boolean {
    return ClientKeysIfReadable()?.has(UUID) ?? false;
  },

  /** Put a client's key on record, replacing any earlier one. */
  TrustClientKey(UUID: string, Key: unknown): boolean {
    const Presented = Manager.NormalizeClientKey(Key);
    if (!Presented) return false;
    const Keys = ClientKeysIfReadable();
    if (!Keys) return false;
    Keys.set(UUID, { Hash: HashClientKey(Presented), SetAt: Date.now() });
    SaveClientKeys(Keys);
    return true;
  },

  /** Drop a client's key, so the next one it presents is taken on trust. */
  ForgetClientKey(UUID: string): boolean {
    NewClientKeys.Expect(UUID);
    const Keys = ClientKeysIfReadable();
    if (!Keys || !Keys.delete(UUID)) return false;
    SaveClientKeys(Keys);
    return true;
  },

  /**
   * Every client key on record, as stored (hashes only): see ../IdentityTransfer.
   * Throws while they cannot be read, so that an export never leaves them out.
   */
  ListClientKeys(): Record<string, { Hash: string; SetAt: number }> {
    const Keys: Record<string, { Hash: string; SetAt: number }> = {};
    for (const [UUID, Record] of LoadClientKeys()) {
      Keys[UUID] = { Hash: Record.Hash, SetAt: Record.SetAt };
    }
    return Keys;
  },

  /** Test seam: drop the in-memory copies so the files are read again. */
  ResetCacheForTests(): void {
    cachedIdentity = null;
    cachedClientKeys = null;
  },
};
