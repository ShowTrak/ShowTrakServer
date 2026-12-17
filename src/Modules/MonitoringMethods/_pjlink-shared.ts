// Shared PJLink protocol client and helpers.
//
// PJLink (JBMIA) is the cross-brand projector control protocol spoken on TCP
// 4352 by Epson, NEC/Sharp, Panasonic, Christie, Sony, Barco, BenQ, Optoma and
// most other network-capable projectors. On connect the projector speaks first:
//   `PJLINK 0\r`             - no authentication, send commands directly.
//   `PJLINK 1 <seed>\r`      - authentication required; the first command must
//                              be prefixed with lowercase-hex MD5(seed+password).
// Commands are `%1XXXX ?\r` (CR-terminated), responses `%1XXXX=<value>\r`.
// Error tokens in place of a value: ERR1 (undefined/unsupported command: the
// device is fine, the feature is absent, e.g. LAMP on laser models), ERR2 (bad
// parameter), ERR3 (unavailable time / busy / standby), ERR4 (projector
// failure). A failed authentication is answered with the line `PJLINK ERRA`.
//
// Many projectors accept only ONE concurrent PJLink TCP session and drop idle
// connections after 30s, so the whole pjlink-* method family funnels through a
// single cached status snapshot per projector per tick (QueryProjectorStatus in
// ./_pjlink-session + PJLINK_QUERY_CACHE below): one short-lived connection
// reads everything, each method then judges its own slice.
//
// Reads send only Class 1 (`%1`) commands, which every PJLink device must
// answer. The device class is still captured via CLSS; any Class 2 command
// (FREZ, SVOL, FILT, RLMP, ...) must gate on it; SendProjectorCommand's callers
// are responsible for that gate.
//
// The wire format is in ./_pjlink-protocol; the sessions (the status snapshot
// and SET commands, one projector at a time) are in ./_pjlink-session.
import { Manager as CacheManager } from '../CacheManager';
import { RunTcpSession } from './_tcp-session';
import { Esc, Rows, TextRow, Row, Note, FormatLatency } from './debug';
import type { MonitoringResult, MonitoringSettingField, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import {
  BuildAuthDigest,
  BuildCommand,
  BuildSetCommand,
  ErstReasons,
  InputLabel,
  NormalizeInputCode,
  ParseErrToken,
  ParseErst,
  ParseGreeting,
  ParseInputList,
  ParseLamps,
  ParsePower,
  ParseResponseLine,
  POWER_LABELS,
  PowerLabel,
  ReadLine,
  type ErstStatus,
  type LampReading,
  type PJLinkErr,
} from './_pjlink-protocol';
import {
  QueryProjectorStatus,
  SendProjectorCommand,
  type PJLinkCommandOutcome,
  type PJLinkSend,
  type PJLinkSnapshot,
  type SessionOutcome,
} from './_pjlink-session';

// Re-exported from the modules they moved to, so importers of this module keep
// working.
export {
  ParseGreeting,
  BuildAuthDigest,
  BuildCommand,
  BuildSetCommand,
  ParseResponseLine,
  ParseErrToken,
  ParseErst,
  ErstReasons,
  ParseLamps,
  ParsePower,
  POWER_LABELS,
  PowerLabel,
  NormalizeInputCode,
  InputLabel,
  ParseInputList,
  QueryProjectorStatus,
  SendProjectorCommand,
};
export type {
  PJLinkErr,
  ErstStatus,
  LampReading,
  PJLinkSnapshot,
  PJLinkSend,
  SessionOutcome,
  PJLinkCommandOutcome,
};

export const DEFAULT_PJLINK_PORT = 4352;

// The editor Settings every PJLink method shares (connection + auth). Individual
// methods spread this and append their own field(s).
export const CommonPJLinkSettings: MonitoringSettingField[] = [
  {
    Key: 'Port',
    Label: 'Port',
    Type: 'number',
    Default: DEFAULT_PJLINK_PORT,
    Min: 1,
    Max: 65535,
    Required: true,
  },
  {
    Key: 'Password',
    Sensitive: true,
    Label: 'PJLink password',
    Type: 'string',
    Default: '',
    Note: "Enter the projector's PJLink password. Leave blank when authentication is off.",
  },
  {
    Key: 'Timeout',
    Label: 'Timeout (ms)',
    Type: 'number',
    Default: 4000,
    Min: 500,
    Max: 30000,
    Advanced: true,
  },
];

// --- Shared per-family snapshot cache ----------------------------------------

// One snapshot per projector per tick, shared by every pjlink-* check against
// the same address, essential because many projectors accept only a single
// concurrent PJLink connection.
const PJLINK_QUERY_CACHE = CacheManager.GetBucket('MonitoringMethods:PJLinkStatus', {
  defaultTtlMs: 1000,
  maxEntries: 1000,
});

export function BuildQueryCacheKey(
  Address: unknown,
  Port: number,
  Password: string,
  TimeoutMs: number
): string {
  return `${String(Address || '')
    .trim()
    .toLowerCase()}|${Port}|${Password}|${TimeoutMs}`;
}

// Short-lived: enough to dedupe a family of checks in the same tick without
// masking real state changes for long. Same shape as the QLab query cache.
export function ResolveQueryCacheTtlMs(TimeoutMs: number): number {
  const Base = Number.isFinite(TimeoutMs) ? TimeoutMs : 4000;
  return Math.max(300, Math.min(1500, (Base / 2) | 0));
}

// Forget the cached snapshot for one projector. Called after a control command
// lands: the device's power/input/mute state has just changed, so a snapshot
// taken up to 1.5s earlier would report the state the operator just replaced.
export function InvalidateProjectorSnapshot(Config: PJLinkConfig): void {
  PJLINK_QUERY_CACHE.Delete(
    BuildQueryCacheKey(Config.Address, Config.Port, Config.Password, Config.TimeoutMs)
  );
}

// --- Shared Run/Debug scaffolding -------------------------------------------

export interface PJLinkConfig {
  Address: string;
  Port: number;
  Password: string;
  TimeoutMs: number;
}

// Parse the common connection settings off a target, defaulting anything left
// unset. Never throws; used by both Run and the Debug renderers.
export function ParsePJLinkConfig(Target: MonitoringTargetLike): PJLinkConfig {
  const Cfg = (Target && Target.Settings) || {};
  return {
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Port: Number.isFinite(Cfg.Port as number) ? (Cfg.Port as number) | 0 : DEFAULT_PJLINK_PORT,
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
    TimeoutMs: Number.isFinite(Cfg.Timeout as number) ? (Cfg.Timeout as number) : 4000,
  };
}

export interface PJLinkContext {
  Config: PJLinkConfig;
  Snapshot: PJLinkSnapshot;
}

// Validate config, fetch (or reuse) the cached status snapshot, and apply the
// checks every PJLink method shares (bad config / unreachable / auth failure).
// Returns an early { Result } for those cases, or { Ctx } with the live
// snapshot so the calling method can judge its specific slice.
export async function RunPJLinkProbe(
  Target: MonitoringTargetLike
): Promise<{ Result: MonitoringResult } | { Ctx: PJLinkContext }> {
  const Config = ParsePJLinkConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Result: { Success: false, Error: AddressError } };

  const Snapshot = (await PJLINK_QUERY_CACHE.GetOrCreate(
    BuildQueryCacheKey(Config.Address, Config.Port, Config.Password, Config.TimeoutMs),
    () => QueryProjectorStatus(Config.Address, Config.Port, Config.Password, Config.TimeoutMs),
    { ttlMs: ResolveQueryCacheTtlMs(Config.TimeoutMs) }
  )) as PJLinkSnapshot;

  if (!Snapshot.Reachable) {
    const ErrMsg = Snapshot.Error || 'No reply from projector';
    // tcp-port convention: an actively refused/reset port means something
    // answered: degraded rather than plain offline.
    const IsResponseError =
      !Snapshot.AuthFailed && (ErrMsg.includes('ECONNREFUSED') || ErrMsg.includes('ECONNRESET'));
    return {
      Result: {
        Success: false,
        ...(IsResponseError ? { Degraded: true } : {}),
        Error: ErrMsg,
      },
    };
  }

  return { Ctx: { Config, Snapshot } };
}

// Extras every method attaches to a reachable result, so tiles/history/debug
// have the identity and headline state available.
export function SnapshotExtras(Snapshot: PJLinkSnapshot): Record<string, unknown> {
  return {
    Class: Snapshot.Class,
    Power: Snapshot.Power,
    PowerLabel: Snapshot.Power != null ? PowerLabel(Snapshot.Power) : null,
    ProjectorName: Snapshot.Name,
    Manufacturer: Snapshot.Manufacturer,
    Model: Snapshot.Model,
  };
}

// Render the debug panel head (Host / Projector identity / Status / reply time
// or error) shared by every PJLink method, with method-specific rows appended.
export function PJLinkDebugHead(
  Config: PJLinkConfig,
  Result: MonitoringResult,
  StatusPill: string,
  ExtraRows: Array<string | false | null | undefined>
): string {
  const Reachable = !!(Result && Result.Success === true);
  const Identity = [Result && Result.ProjectorName, Result && Result.Model]
    .filter((Part) => Part != null && String(Part).trim() !== '')
    .join(' · ');
  const Head = Rows([
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    Identity ? TextRow('Projector', Identity) : null,
    Row('Status', StatusPill),
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || 'Failed to reach the projector'),
    ...ExtraRows,
  ]);
  if (!Reachable) {
    return (
      Head + '<div class="mt-2">' + Note('Failed to reach the projector over PJLink') + '</div>'
    );
  }
  return Head;
}

// Convenience for a monospace value row (e.g. '8262 h', 'Digital 1').
export function MonoRow(Label: string, Value: unknown): string {
  return Row(Label, `<span class="font-monospace">${Esc(String(Value))}</span>`);
}

// --- Discovery enrichment -----------------------------------------------------

// Best-effort identity fetch used by LAN discovery: read NAME and INF2 from an
// unauthenticated projector. Auth-protected projectors return null immediately
// (we never guess a password; wrong digests can trip auth-lockout timers).
export async function FetchProjectorIdentity(
  Address: string,
  Port: number,
  TimeoutMs: number
): Promise<{ Name: string | null; Model: string | null } | null> {
  type Identity = { Name: string | null; Model: string | null } | null;
  // PJLink allows one outstanding command at a time, so NAME and INF2 are sent
  // strictly sequentially: greeting -> NAME -> reply -> INF2 -> reply.
  const Pending = ['NAME', 'INF2'];
  let AwaitingGreeting = true;
  let Buffer0 = '';
  const Replies: Record<string, string> = {};

  return RunTcpSession<Identity>({
    Address,
    Port,
    IdleMs: Math.max(500, TimeoutMs | 0),
    OnTimeout: () => null,
    OnError: () => null,
    OnClose: () => null,
    OnData: (Chunk, Session) => {
      Buffer0 += Chunk.toString('utf8');
      if (Buffer0.length > 65536) {
        Session.Finish(null);
        return;
      }
      let Consumed = ReadLine(Buffer0);
      while (Consumed != null) {
        const Line = Buffer0.slice(0, Consumed).replace(/[\r\n]+$/, '');
        Buffer0 = Buffer0.slice(Consumed);
        Consumed = ReadLine(Buffer0);
        if (!Line.trim()) continue;

        if (AwaitingGreeting) {
          const Greeting = ParseGreeting(Line);
          if (!Greeting || Greeting.Auth) {
            Session.Finish(null);
            return;
          }
          AwaitingGreeting = false;
        } else {
          const Parsed = ParseResponseLine(Line);
          if (Parsed && Parsed.Kind === 'reply' && !ParseErrToken(Parsed.Value)) {
            Replies[Parsed.Command] = Parsed.Value;
          }
        }

        const Next = Pending.shift();
        if (!Next) {
          Session.Finish({ Name: Replies.NAME || null, Model: Replies.INF2 || null });
          return;
        }
        try {
          Session.Socket.write(BuildCommand(Next, null));
        } catch {
          Session.Finish(null);
          return;
        }
      }
    },
  });
}

export const _internal = {
  ParseGreeting,
  BuildAuthDigest,
  BuildCommand,
  BuildSetCommand,
  ParseResponseLine,
  ParseErrToken,
  ParseErst,
  ErstReasons,
  ParseLamps,
  ParsePower,
  NormalizeInputCode,
  InputLabel,
  ParseInputList,
  QueryProjectorStatus,
  SendProjectorCommand,
  ParsePJLinkConfig,
  BuildQueryCacheKey,
  ResolveQueryCacheTtlMs,
  RunPJLinkProbe,
  FetchProjectorIdentity,
};
