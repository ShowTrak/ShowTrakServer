// The operator's client-encryption setting, and what it means for a connection.
//
//   Off        Nothing is offered. A client that pinned earlier is told, over
//              its encrypted connection, to go back to plain HTTP.
//   Preferred  Clients that can encrypt do; the rest (older clients, SDK apps)
//              connect as they always have. This protects against someone
//              listening on the network. It does not stop an active attacker,
//              who can still pose as a client that cannot encrypt.
//   Required   An adopted client must be encrypted and must present the key
//              this server has on record for it. Anything else is refused.
import type { ClientEncryptionBlock, SecureTransportOffer } from '@showtrak/protocol';

import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as SecureTransport } from './index';
import type { ClientKeyVerdict } from './index';

export type ClientEncryptionMode = 'off' | 'preferred' | 'required';

export const CLIENT_ENCRYPTION_SETTING = 'CLIENT_ENCRYPTION';
export const CLIENT_ENCRYPTION_OPTIONS = ['Off', 'Preferred', 'Required'] as const;

export function ParseClientEncryptionMode(Value: unknown): ClientEncryptionMode {
  const Text = typeof Value === 'string' ? Value.trim().toLowerCase() : '';
  if (Text === 'off' || Text === 'required') return Text;
  // Anything unrecognised reads as the default rather than as the strict or the
  // unprotected extreme.
  return 'preferred';
}

export async function GetClientEncryptionMode(): Promise<ClientEncryptionMode> {
  try {
    return ParseClientEncryptionMode(await SettingsManager.GetValue(CLIENT_ENCRYPTION_SETTING));
  } catch {
    return 'preferred';
  }
}

/**
 * What to tell a client about encryption, given how it is connected now.
 * Null means "nothing to offer": the client stays as it is.
 */
export function BuildSecureOffer(
  Mode: ClientEncryptionMode,
  Encrypted: boolean
): SecureTransportOffer | null {
  // Only a client that is already encrypted needs to hear that it is off.
  if (Mode === 'off' && !Encrypted) return null;
  let Certificate: string;
  try {
    Certificate = SecureTransport.GetCertificate();
  } catch {
    // Said in the log where it failed. There is nothing to offer until the
    // certificate can be read, and the rest of the answer still matters.
    return null;
  }
  if (Mode === 'off') return { Certificate, Required: false, Disabled: true };
  return { Certificate, Required: Mode === 'required' };
}

/** Whether an adopted client's connection is let in, and what to do about its key. */
export type TransportVerdict =
  | {
      Admit: true;
      /** Put the presented key on record (first key, or a replacement). */
      TrustKey: boolean;
      /** The presented key replaces a different one that was on record. */
      KeyReplaced: boolean;
    }
  | { Admit: false; Block: ClientEncryptionBlock };

/**
 * Judge an adopted client's connection. Pure: `KeyVerdict` is what
 * SecureTransport.CheckClientKey said about the key it presented.
 */
export function JudgeClientTransport(
  Mode: ClientEncryptionMode,
  Encrypted: boolean,
  KeyVerdict: ClientKeyVerdict
): TransportVerdict {
  if (Mode !== 'required') {
    // Nothing is refused. An encrypted client's key is still recorded, so the
    // record is already there if the operator later switches to Required; a
    // changed key (a client that was reset and adopted again) simply replaces
    // the old one, since a plain connection would have been let in anyway.
    if (!Encrypted || KeyVerdict === 'none' || KeyVerdict === 'match') {
      return { Admit: true, TrustKey: false, KeyReplaced: false };
    }
    return { Admit: true, TrustKey: true, KeyReplaced: KeyVerdict === 'mismatch' };
  }
  if (!Encrypted) return { Admit: false, Block: 'required' };
  if (KeyVerdict === 'match') return { Admit: true, TrustKey: false, KeyReplaced: false };
  // The first key a client presents is taken on trust, as its adoption was.
  if (KeyVerdict === 'new') return { Admit: true, TrustKey: true, KeyReplaced: false };
  return { Admit: false, Block: 'key' };
}
