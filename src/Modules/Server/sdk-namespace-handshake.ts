// Who the SDK namespace (./sdk-namespace) lets in: what an SDK socket carries,
// the SDK settings and API key, the per-IP handshake throttles, and the
// handshake gate itself.
import crypto from 'crypto';
import type { Server } from 'socket.io';
import type {
  ClientToServerEvents,
  SdkAuthMode,
  SdkHandshakeAuth,
  SdkServerToClientEvents,
  ServerToClientEvents,
} from '@showtrak/protocol';
import type { FanoutNamespace } from './push-fanout';
import { CreateLogger } from '../Logger';
import { Manager as RemoteDeviceManager } from '../RemoteDeviceManager';
import { Manager as SettingsManager } from '../SettingsManager';
import { PasscodeMatches } from './webui-namespace';

const Logger = CreateLogger('SdkServer');

// --- Handshake rate limiting ---------------------------------------------
// Per-IP failures are counted over a rolling window; tripping the threshold arms
// a short cool-off. State is in-memory and swept lazily on each handshake, so the
// map stays bounded to currently-active IPs without a lingering timer. Mirrors
// the Web UI login throttle in webui-namespace.ts (kept separate to avoid
// coupling the two).
//
// There are TWO instances below, with deliberately different thresholds, because
// the two credentials this namespace accepts are not remotely comparable in
// strength. Sharing one counter would force a single threshold that is either
// uselessly loose for the PIN or needlessly tight for the API key.
const SDK_AUTH_WINDOW_MS = 60 * 1000; // rolling window over which failures are counted
const SDK_AUTH_LOCKOUT_MS = 5 * 60 * 1000; // cool-off once a threshold trips

// The API key is a 192-bit random secret (24 random bytes), so this is NOT a
// brute-force defence; that keyspace is far out of reach. It is a deliberately
// GENEROUS abuse backstop: it only stops a broken or hostile client from
// hammering the handshake indefinitely.
const SDK_AUTH_MAX_FAILURES = 100;

// The workspace PIN is 4 digits, a 10,000-key space. This threshold IS the
// brute-force defence, so it matches the Web UI login throttle rather than the
// generous API-key figure above. At 100 failures/minute a 4-digit PIN falls in
// well under two hours; at 10 with a five-minute lockout it does not.
const SDK_PAIRING_MAX_FAILURES = 10;

interface SdkAuthRecord {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}

/**
 * A per-IP failure counter with its own threshold. Each returned throttle owns a
 * private Map, so a device fumbling its PIN can never contribute to locking out
 * an integration presenting an API key, or vice versa.
 */
function CreateAuthThrottle(MaxFailures: number) {
  const Attempts = new Map<string, SdkAuthRecord>();
  return {
    // How long this IP must wait before another attempt (0 = not limited).
    RetryAfterMs(ip: string, now: number): number {
      const Rec = Attempts.get(ip);
      if (Rec && Rec.lockedUntil > now) return Rec.lockedUntil - now;
      return 0;
    },
    // Record a failure, arming a lockout once too many land inside the window.
    RecordFailure(ip: string, now: number): void {
      let Rec = Attempts.get(ip);
      if (!Rec || now - Rec.windowStart > SDK_AUTH_WINDOW_MS) {
        Rec = { failures: 0, windowStart: now, lockedUntil: 0 };
      }
      Rec.failures += 1;
      if (Rec.failures >= MaxFailures) {
        Rec.lockedUntil = now + SDK_AUTH_LOCKOUT_MS;
        Rec.failures = 0;
        Rec.windowStart = now;
      }
      Attempts.set(ip, Rec);
    },
    // Clear an IP's failure record after a success.
    Clear(ip: string): void {
      Attempts.delete(ip);
    },
    // Evict records that are neither locked nor inside their counting window.
    Sweep(now: number): void {
      for (const [Ip, Rec] of Attempts) {
        if (Rec.lockedUntil <= now && now - Rec.windowStart > SDK_AUTH_WINDOW_MS) {
          Attempts.delete(Ip);
        }
      }
    },
  };
}

const ApiKeyThrottle = CreateAuthThrottle(SDK_AUTH_MAX_FAILURES);
const PairingThrottle = CreateAuthThrottle(SDK_PAIRING_MAX_FAILURES);
type AuthThrottle = ReturnType<typeof CreateAuthThrottle>;

// Structural socket/namespace types: the `/sdk` namespace speaks its own
// command/push protocol (the protocol's sdk.d.ts), not the client wire contract.
interface SdkSocket {
  id: string;
  handshake: {
    address: string;
    // Whatever the SDK sent, read as the contract describes it. `pair` is
    // explicit pairing intent, required rather than inferred from the presence
    // of a PIN, because pairing with protection off carries no credential at
    // all; without an explicit flag, "pair me" and "I forgot my API key" would
    // be the same handshake.
    auth: SdkHandshakeAuth & Record<string, unknown>;
  };
  /**
   * How this socket authenticated. Stamped by the handshake middleware and read
   * wherever privilege differs between an integration and a paired device, most
   * importantly by the Phase 0b `rpc` bridge, which is device-only.
   */
  AuthMode?: SdkAuthMode;
  /** Set for device sessions, so a revoked device can be found and ejected. */
  DeviceID?: string | null;
  /**
   * A freshly minted token, held between the middleware and the connection
   * handler. Socket.IO middleware cannot return a payload with next(), so a
   * successful pairing parks the plaintext token here and the connection handler
   * emits it. Cleared immediately after; this is the only moment it exists in
   * memory, and it must not outlive the emit.
   */
  PendingDeviceToken?: string | null;
  /** How the audit log names this session's edits ("SDK", "ShowTrak Remote (iPad)"). */
  AuditSource?: string;
  // Every push this socket is sent directly is one the contract declares.
  emit<Event extends keyof SdkServerToClientEvents>(
    event: Event,
    ...args: Parameters<SdkServerToClientEvents[Event]>
  ): boolean;
  on(event: string, listener: (...args: never[]) => void): void;
  disconnect(close?: boolean): void;
}
interface SdkNamespace {
  use(fn: (socket: SdkSocket, next: (err?: Error) => void) => void): void;
  on(event: 'connection', listener: (socket: SdkSocket) => void | Promise<void>): void;
  sockets: { values(): IterableIterator<SdkSocket> };
  // Broadcast operator (encode once); see push-fanout.ts.
  to?: FanoutNamespace['to'];
}

type SdkIOServer = Server<ClientToServerEvents, ServerToClientEvents>;
// The acknowledgement an SDK passes with an event, answered as the contract
// declares. Nothing guarantees one was passed, hence the checks before each call.
type SdkAck<Response> = ((response: Response) => void) | undefined;

interface SdkConfig {
  Enabled: boolean;
  ApiKey: string;
  /** Whether phones/tablets may pair at all (SDK_ALLOW_REMOTE_PAIRING). */
  PairingEnabled: boolean;
  /**
   * Whether pairing must present the workspace PIN. Protection is only
   * meaningful when a passcode is actually set, the same rule the Web UI
   * applies, so "protection on, passcode blank" does not lock everyone out.
   */
  RequirePin: boolean;
  /** The workspace PIN itself (WEBUI_PASSWORD), shared with the Web UI. */
  Pin: string;
}

// Read SDK API settings, generating and persisting a key on first use so the
// operator always has one to copy into an integration.
//
// Pairing deliberately reads the WEB UI passcode rather than a second setting of
// its own: to an operator there is one "workspace PIN", and two PINs to keep
// straight would be worse than one. The Web UI's own settings remain the single
// place it is configured.
async function GetSdkConfig(): Promise<SdkConfig> {
  let Enabled = true;
  let ApiKey = '';
  let PairingEnabled = true;
  let ProtectionEnabled = false;
  let Pin = '';
  try {
    const EnabledValue = await SettingsManager.GetValue('SDK_API_ENABLED');
    Enabled = EnabledValue == null ? true : !!EnabledValue;
    ApiKey = String((await SettingsManager.GetValue('SDK_API_KEY')) || '').trim();
    const PairingValue = await SettingsManager.GetValue('SDK_ALLOW_REMOTE_PAIRING');
    PairingEnabled = PairingValue == null ? true : !!PairingValue;
    ProtectionEnabled = !!(await SettingsManager.GetValue('WEBUI_PASSWORD_PROTECTION_ENABLED'));
    Pin = String((await SettingsManager.GetValue('WEBUI_PASSWORD')) || '').trim();
  } catch {
    /* fall back to safe defaults */
  }
  return { Enabled, ApiKey, PairingEnabled, RequirePin: ProtectionEnabled && Pin.length > 0, Pin };
}

async function EnsureApiKey(): Promise<void> {
  try {
    const Existing = String((await SettingsManager.GetValue('SDK_API_KEY')) || '').trim();
    if (Existing) return;
    const Key = crypto.randomBytes(24).toString('hex');
    await SettingsManager.Set('SDK_API_KEY', Key);
    Logger.log('Generated a new SDK API key.');
  } catch (e) {
    Logger.error('Failed to ensure an SDK API key exists:', e);
  }
}

// Refuse an IP that is still cooling off, logged and told when to try again.
// Returns whether it was refused.
function RefusedWhileThrottled(
  Throttle: AuthThrottle,
  LogMessage: string,
  IP: string,
  Now: number,
  next: (err?: Error) => void
): boolean {
  const RetryAfter = Throttle.RetryAfterMs(IP, Now);
  if (RetryAfter > 0) {
    Logger.warn(LogMessage, { ip: IP, retryAfterMs: RetryAfter });
    next(new Error(`Too many failed attempts. Try again in ${Math.ceil(RetryAfter / 1000)}s`));
    return true;
  }
  return false;
}

// Handshake gate. Three credentials are accepted, in a fixed order so a socket
// presenting more than one cannot shop for the most permissive:
//
//   1. deviceToken  - an already-paired ShowTrak Remote device.
//   2. pair: true   - a device asking to pair, with the workspace PIN, a
//                     scanned pairing code, or nothing when PIN protection is
//                     off. Succeeds by minting a token, never by admitting an
//                     unauthenticated socket.
//   3. apiKey       - an integration (the SDK, Companion). Unchanged.
//
// Anything else is refused. Every path that reaches next() without an error is
// a path that hands out control of a live show, so there is no default-allow
// branch anywhere below.
async function AuthenticateSdkSocket(socket: SdkSocket, next: (err?: Error) => void) {
  const IP = String((socket.handshake && socket.handshake.address) || 'unknown');
  const Now = Date.now();
  try {
    ApiKeyThrottle.Sweep(Now);
    PairingThrottle.Sweep(Now);

    const Cfg = await GetSdkConfig();
    if (!Cfg.Enabled) return next(new Error('SDK API is disabled'));

    const Auth = (socket.handshake && socket.handshake.auth) || {};
    const PresentedToken = String(Auth.deviceToken || '').trim();
    const PresentedKey = String(Auth.apiKey || '');

    // --- 1. Paired device reconnecting ---------------------------------
    if (PresentedToken) {
      // Throttled as an abuse backstop only: a device token is 256 bits, so
      // this is the API-key threshold's job, not the PIN's.
      if (RefusedWhileThrottled(ApiKeyThrottle, 'SDK handshake throttled', IP, Now, next)) return;
      const Device = await RemoteDeviceManager.Verify(PresentedToken);
      if (!Device) {
        ApiKeyThrottle.RecordFailure(IP, Now);
        // Distinct from 'Unauthorized' on purpose: the app must be able to
        // tell "this credential is dead, forget it and re-pair" from "the
        // server refused me", or it will retry a revoked token forever.
        return next(new Error('Device revoked'));
      }
      ApiKeyThrottle.Clear(IP);
      socket.AuthMode = 'device';
      socket.DeviceID = Device.DeviceID;
      socket.AuditSource = Device.DeviceName
        ? `ShowTrak Remote (${Device.DeviceName})`
        : 'ShowTrak Remote';
      return next();
    }

    // --- 2. Pairing request --------------------------------------------
    if (Auth.pair === true) {
      if (!Cfg.PairingEnabled) return next(new Error('Remote pairing is disabled'));

      if (RefusedWhileThrottled(PairingThrottle, 'Remote pairing throttled', IP, Now, next)) return;

      const PresentedCode = String(Auth.pairingCode || '').trim();
      if (PresentedCode) {
        // A scanned code stands in for the PIN entirely; it is single-use
        // and expires in a minute, which makes it the stronger of the two.
        if (!RemoteDeviceManager.RedeemPairingCode(PresentedCode)) {
          PairingThrottle.RecordFailure(IP, Now);
          return next(new Error('Invalid or expired pairing code'));
        }
      } else if (Cfg.RequirePin) {
        const PresentedPin = String(Auth.pin || '').trim();
        if (!PresentedPin || !PasscodeMatches(PresentedPin, Cfg.Pin)) {
          PairingThrottle.RecordFailure(IP, Now);
          return next(new Error('Unauthorized'));
        }
      }
      // else: protection is off, so the workspace has no PIN to present.
      // This mirrors the Web UI, which lets a browser straight in under the
      // same setting: the operator has chosen an open workspace.

      const [PairErr, Paired] = await RemoteDeviceManager.Pair(Auth.deviceName, Auth.platform);
      if (PairErr || !Paired) return next(new Error('Pairing failed'));

      PairingThrottle.Clear(IP);
      socket.AuthMode = 'device';
      socket.DeviceID = Paired.DeviceID;
      // A fresh pairing carries no stored name yet; the next connect does.
      socket.AuditSource = 'ShowTrak Remote';
      socket.PendingDeviceToken = Paired.DeviceToken;
      return next();
    }

    // --- 3. Integration API key ----------------------------------------
    if (RefusedWhileThrottled(ApiKeyThrottle, 'SDK handshake throttled', IP, Now, next)) return;
    if (!Cfg.ApiKey) return next(new Error('SDK API key not configured'));
    if (!PresentedKey || !PasscodeMatches(PresentedKey, Cfg.ApiKey)) {
      ApiKeyThrottle.RecordFailure(IP, Now);
      return next(new Error('Unauthorized'));
    }
    // A valid key clears the IP's failure record so a legitimate client is
    // never penalised for earlier misconfiguration.
    ApiKeyThrottle.Clear(IP);
    socket.AuthMode = 'apikey';
    socket.DeviceID = null;
    next();
  } catch {
    next(new Error('Auth failed'));
  }
}

export { AuthenticateSdkSocket, EnsureApiKey, GetSdkConfig };
export type { SdkAck, SdkIOServer, SdkNamespace, SdkSocket };
