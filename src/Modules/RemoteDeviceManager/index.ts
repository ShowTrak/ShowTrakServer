// RemoteDeviceManager
// - Owns the pairing lifecycle for ShowTrak Remote devices (phones/tablets that
//   drive the server over the `/sdk` control API): minting device tokens,
//   verifying them on each handshake, listing them for the settings pane, and
//   revoking them.
// - Also owns the short-lived QR pairing codes, which are the alternative to
//   typing the workspace PIN.
//
// Two secrets with deliberately different lifetimes live here:
//
//   Device token: 32 random bytes, persisted (hashed) and long-lived. This is
//   what a paired phone actually authenticates with. It is long because it is
//   never typed by a human, and persisted because the server is restarted
//   between shows: an operator must not have to re-pair because the desk
//   rebooted mid-show.
//
//   Pairing code: 8 random bytes, in memory, single-use, 60s. This is what the
//   QR code carries. It is short-lived precisely because it is displayed on a
//   screen anyone in the room might see, and single-use so a photograph of the
//   screen is worthless the moment the code is redeemed.
//
// The plaintext device token is returned exactly once, at pairing. Only its
// SHA-256 hash is stored (./device-store), so a leaked file yields no working
// credential.
import crypto from 'crypto';

import { CreateLogger } from '../Logger';
import { Manager as UUIDManager } from '../UUID';
import { Ok, Fail } from '../Utils';
import type { RemoteDeviceRow } from '../DB/rows';
import type { RemoteDeviceView, Result } from '@showtrak/protocol';
import { RecordEdit } from '../AuditLog/edits';
import { Device, Line } from '../AuditLog/message';
import { AuditStep } from '../Shared/audit-names';
import { RemoteDeviceStore } from './device-store';

const Logger = CreateLogger('RemoteDeviceManager');

// 32 bytes = 256 bits. Far beyond brute force, and never typed by a human, so
// there is no usability argument for anything shorter.
const TOKEN_BYTES = 32;

// A QR code is read by a camera, not a person, so this only has to survive being
// scanned; 8 bytes keeps the code dense enough to scan reliably at arm's length
// while staying well out of guessing range for its 60-second life.
const PAIRING_CODE_BYTES = 8;

// Long enough to walk from the desk to wherever the phone is, short enough that
// a code left on screen after the operator wanders off is dead before it matters.
const PAIRING_CODE_TTL_MS = 60 * 1000;

// A device name is attacker-controlled text that gets rendered in the settings
// list, so it is clamped on the way in rather than trusted at the point of use.
const MAX_DEVICE_NAME_LENGTH = 64;

/** Platforms a pairing device may declare. Advisory: used only for the icon. */
const KNOWN_PLATFORMS = new Set(['ios', 'android']);

/** A paired device as the settings pane sees it (from the protocol). Never carries the token. */
export type { RemoteDeviceView };

/** The one and only time a caller sees a plaintext device token. */
export interface PairingResult {
  DeviceID: string;
  DeviceToken: string;
}

// Live QR pairing codes, keyed by code. In memory by design: a code that does not
// survive a restart is a code an attacker cannot redeem after one, and the
// operator can always display a fresh one.
const PairingCodes = new Map<string, number>();

function HashToken(Token: string): string {
  return crypto.createHash('sha256').update(Token, 'utf8').digest('hex');
}

// Strip control characters (which would corrupt the settings list rendering) and
// clamp the length. An empty result falls back rather than storing a blank row,
// so every device is identifiable in the revoke list.
function SanitizeDeviceName(Name: unknown): string {
  const Raw = typeof Name === 'string' ? Name : '';
  // eslint-disable-next-line no-control-regex
  const Cleaned = Raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!Cleaned) return 'Unnamed Device';
  return Cleaned.slice(0, MAX_DEVICE_NAME_LENGTH);
}

function SanitizePlatform(Platform: unknown): string | null {
  const Raw = typeof Platform === 'string' ? Platform.trim().toLowerCase() : '';
  return KNOWN_PLATFORMS.has(Raw) ? Raw : null;
}

function ToView(Row: RemoteDeviceRow): RemoteDeviceView {
  return {
    DeviceID: Row.DeviceID,
    DeviceName: Row.DeviceName || 'Unnamed Device',
    Platform: Row.Platform,
    PairedAt: Row.PairedAt,
    LastSeenAt: Row.LastSeenAt,
  };
}

// Drop codes that have lapsed. Swept lazily on each issue/redeem rather than on a
// timer, so the map stays bounded to live codes without keeping a handle alive.
// Paired devices are a server-wide credential list, so system edits.
function RecordRemoteDeviceEdit(Summary: ReturnType<typeof Line>, Severity?: 'warning') {
  return AuditStep(() =>
    RecordEdit({ EntityType: 'system', EntityID: null, Summary, ...(Severity ? { Severity } : {}) })
  );
}

function SweepPairingCodes(Now: number): void {
  for (const [Code, ExpiresAt] of PairingCodes) {
    if (ExpiresAt <= Now) PairingCodes.delete(Code);
  }
}

const Manager = {
  /** As the server starts: take the devices over from the show that is open, once. */
  async Init(): Promise<void> {
    try {
      await RemoteDeviceStore.Read();
    } catch (Err) {
      Logger.error('The paired ShowTrak Remote devices are not available yet:', Err);
    }
  },

  /**
   * Issue a single-use pairing code for display as a QR. Any previously issued
   * code is discarded: the pane only ever shows one QR, so keeping older codes
   * alive would widen the window for no benefit.
   */
  IssuePairingCode(): { Code: string; ExpiresAt: number } {
    const Now = Date.now();
    PairingCodes.clear();
    const Code = crypto.randomBytes(PAIRING_CODE_BYTES).toString('hex');
    const ExpiresAt = Now + PAIRING_CODE_TTL_MS;
    PairingCodes.set(Code, ExpiresAt);
    return { Code, ExpiresAt };
  },

  /** Discard every live pairing code (the settings pane closing, or a manual cancel). */
  ClearPairingCodes(): void {
    PairingCodes.clear();
  },

  /**
   * Redeem a pairing code. Single-use: a valid code is deleted before this
   * returns, so two devices racing the same QR cannot both pair.
   */
  RedeemPairingCode(Code: unknown): boolean {
    const Now = Date.now();
    SweepPairingCodes(Now);
    const Presented = typeof Code === 'string' ? Code : '';
    if (!Presented) return false;
    const ExpiresAt = PairingCodes.get(Presented);
    if (ExpiresAt === undefined) return false;
    PairingCodes.delete(Presented);
    return ExpiresAt > Now;
  },

  /**
   * Mint and persist a new device token. The caller is responsible for having
   * already authorised the pairing (PIN checked, or code redeemed, or protection
   * disabled); this method does not decide who may pair.
   */
  async Pair(DeviceName: unknown, Platform: unknown): Promise<Result<PairingResult>> {
    const DeviceID = UUIDManager.Generate();
    const DeviceToken = crypto.randomBytes(TOKEN_BYTES).toString('hex');
    const Row: RemoteDeviceRow = {
      DeviceID,
      TokenHash: HashToken(DeviceToken),
      DeviceName: SanitizeDeviceName(DeviceName),
      Platform: SanitizePlatform(Platform),
      PairedAt: Date.now(),
      LastSeenAt: null,
    };
    try {
      await RemoteDeviceStore.Change((Rows) => [...Rows, Row]);
    } catch (Err) {
      Logger.error('Failed to persist a paired device:', Err);
      return Fail('Failed to pair device');
    }
    Logger.log('Paired a new Remote device', { DeviceID });
    await RecordRemoteDeviceEdit(
      Line('Paired ShowTrak Remote device ', Device(SanitizeDeviceName(DeviceName)))
    );
    return Ok({ DeviceID, DeviceToken });
  },

  /**
   * Resolve a presented device token to its device, refreshing LastSeenAt.
   * Returns null for an unknown or revoked token; the caller turns that into a
   * distinguishable handshake error so the app can drop its stored token and
   * re-prompt, rather than retrying a credential that will never work again.
   * Throws while the devices cannot be read, when nothing is known about it.
   */
  async Verify(Token: unknown): Promise<RemoteDeviceView | null> {
    const Presented = typeof Token === 'string' ? Token.trim() : '';
    if (!Presented) return null;
    const Hash = HashToken(Presented);
    const Row = (await RemoteDeviceStore.Read()).find((Entry) => Entry.TokenHash === Hash);
    if (!Row) return null;
    // Best-effort: a failed timestamp write must not cost a legitimate device its
    // session. The column is only ever read by the settings pane.
    try {
      const LastSeenAt = Date.now();
      await RemoteDeviceStore.Change((Rows) =>
        Rows.map((Entry) => (Entry.DeviceID === Row.DeviceID ? { ...Entry, LastSeenAt } : Entry))
      );
    } catch (Err) {
      Logger.warn('Failed to update device LastSeenAt:', Err);
    }
    return ToView(Row);
  },

  async GetAll(): Promise<Result<RemoteDeviceView[]>> {
    try {
      const Rows = await RemoteDeviceStore.Read();
      return Ok([...Rows].sort((A, B) => B.PairedAt - A.PairedAt).map(ToView));
    } catch {
      return Fail('Failed to read paired devices');
    }
  },

  async Revoke(DeviceID: unknown): Promise<Result<string>> {
    const ID = typeof DeviceID === 'string' ? DeviceID.trim() : '';
    if (!ID) return Fail('No device specified');
    let Name: string | null = null;
    try {
      await RemoteDeviceStore.Change((Rows) => {
        const Row = Rows.find((Entry) => Entry.DeviceID === ID);
        Name = Row ? ToView(Row).DeviceName : null;
        return Rows.filter((Entry) => Entry.DeviceID !== ID);
      });
    } catch {
      return Fail('Failed to revoke device');
    }
    Logger.log('Revoked a Remote device', { DeviceID: ID });
    if (Name) {
      await RecordRemoteDeviceEdit(
        Line('Revoked ShowTrak Remote device ', Device(Name)),
        'warning'
      );
    }
    return Ok(ID);
  },

  async RevokeAll(): Promise<Result<null>> {
    try {
      await RemoteDeviceStore.Change(() => []);
    } catch {
      return Fail('Failed to revoke devices');
    }
    Logger.log('Revoked every Remote device.');
    await RecordRemoteDeviceEdit(Line('Revoked every ShowTrak Remote device'), 'warning');
    return Ok(null);
  },
};

export { Manager, HashToken, SanitizeDeviceName, SanitizePlatform, PAIRING_CODE_TTL_MS };
