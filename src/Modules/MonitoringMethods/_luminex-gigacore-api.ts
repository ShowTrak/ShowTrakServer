// The Luminex GigaCore Gen2 REST API for the GigaCore check (./luminex-gigacore,
// which lists the endpoints and the scheme rules): the switch's connection
// settings and auth, finding the scheme the switch answers on (and
// remembering it), and one request against its deadline.
import {
  AddressHasScheme,
  BuildSwitchUrl,
  RequestSwitchJson,
  TimeoutOf,
  WithPath,
  type SwitchRequest,
  type SwitchResponse,
} from './_switch-shared';
import type { ProbeAgents } from './_probe-agents';
import { MONITORING_INTEREST_TTL_MS } from '../Config/constants';
import type { MonitoringTargetLike } from './types';

const USERNAME = 'admin';
export const DEFAULT_TIMEOUT_MS = 8000;

const DEVICE_PATH = '/api/device';
export const PORTS_PATH = '/api/ports/port';
export const POE_CAPABLE_PATH = '/api/poe/capable';
export const POE_PORTS_PATH = '/api/poe/ports';
export const IDENTIFY_PATH = '/api/identify';

// --- Config ---------------------------------------------------------------------------

export type Scheme = 'http' | 'https';

export interface GigaCoreConfig {
  Address: string;
  Protocol: 'auto' | Scheme;
  Port: number;
  Password: string;
  IgnoreTlsErrors: boolean;
  TimeoutMs: number;
}

export function ParseConfig(Target: MonitoringTargetLike): GigaCoreConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Raw = String(Cfg.Protocol || 'auto').toLowerCase();
  const Port = Number(Cfg.Port);
  return {
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Protocol: Raw === 'http' || Raw === 'https' ? Raw : 'auto',
    Port: Number.isFinite(Port) ? Port | 0 : 0,
    // Deliberately not trimmed; trailing whitespace can be part of a password.
    Password: Cfg.Password == null ? '' : String(Cfg.Password),
    IgnoreTlsErrors: Cfg.IgnoreTlsErrors == null ? true : !!Cfg.IgnoreTlsErrors,
    TimeoutMs: TimeoutOf(Cfg, DEFAULT_TIMEOUT_MS),
  };
}

function AuthHeaders(Config: GigaCoreConfig): Record<string, string> {
  if (!Config.Password) return {};
  const Token = Buffer.from(`${USERNAME}:${Config.Password}`, 'utf8').toString('base64');
  return { Authorization: `Basic ${Token}` };
}

// --- Scheme detection -------------------------------------------------------------

interface CachedScheme {
  Scheme: Scheme;
  LastUsedAt: number;
}

// Which scheme each switch answered on, so Automatic does not try HTTP first on
// every poll of an HTTPS-only switch. Dropped once no check has used it for
// MONITORING_INTEREST_TTL_MS, or when that scheme stops answering.
export const Schemes = new Map<string, CachedScheme>();

function SchemeKey(Config: GigaCoreConfig): string {
  return `${Config.Address.toLowerCase()}\u0000${Config.Port}`;
}

function PruneSchemes(Now: number): void {
  for (const [Key, Entry] of Schemes) {
    if (Now - Entry.LastUsedAt > MONITORING_INTEREST_TTL_MS) Schemes.delete(Key);
  }
}

// A response that shows this scheme is the one the switch speaks.
function SchemeAnswered(Res: SwitchResponse): boolean {
  return Res.Ok && (Res.Status === 200 || Res.Status === 401 || Res.Status === 403);
}

export interface OpenedSwitch {
  Base: URL;
  Scheme: Scheme;
  // The GET /api/device reply that settled the scheme.
  Device: SwitchResponse & { Ok: true };
  // This probe's keep-alive connections, when it has them.
  Agents?: ProbeAgents;
}

// GET /api/device on the right scheme. Explicit HTTP/HTTPS (or a URL address
// with its own scheme) makes one attempt; Automatic tries the remembered
// scheme, else HTTP then HTTPS, splitting the budget so a silent first scheme
// cannot use all of it.
export async function OpenSwitch(
  Config: GigaCoreConfig,
  DeadlineAt: number,
  Agents?: ProbeAgents
): Promise<{ Ok: true; Switch: OpenedSwitch } | { Ok: false; Error: string; Status?: number }> {
  const Now = Date.now();
  PruneSchemes(Now);
  const Key = SchemeKey(Config);
  let Order: Scheme[];
  if (AddressHasScheme(Config.Address)) {
    Order = [/^https:/i.test(Config.Address) ? 'https' : 'http'];
  } else if (Config.Protocol !== 'auto') {
    Order = [Config.Protocol];
  } else {
    const Known = Schemes.get(Key)?.Scheme;
    Order = Known ? [Known, Known === 'http' ? 'https' : 'http'] : ['http', 'https'];
  }

  let LastError = 'No reply';
  let LastStatus: number | undefined;
  for (let I = 0; I < Order.length; I++) {
    const Scheme = Order[I] as Scheme;
    const Base = BuildSwitchUrl(Config.Address, Scheme, Config.Port);
    if (!Base) return { Ok: false, Error: 'Invalid address' };
    const Remaining = DeadlineAt - Date.now();
    const AttemptDeadline =
      I < Order.length - 1 ? Date.now() + Math.max(250, Math.floor(Remaining / 2)) : DeadlineAt;
    const Res = await RequestSwitchJson(WithPath(Base, DEVICE_PATH), {
      Method: 'GET',
      Headers: AuthHeaders(Config),
      DeadlineAt: Math.min(AttemptDeadline, DeadlineAt),
      IgnoreTlsErrors: Config.IgnoreTlsErrors,
      Agents,
    });
    if (SchemeAnswered(Res) && Res.Ok) {
      Schemes.set(Key, { Scheme, LastUsedAt: Date.now() });
      return { Ok: true, Switch: { Base, Scheme, Device: Res, Agents } };
    }
    if (Res.Ok) {
      LastStatus = Res.Status;
      LastError = `HTTP ${Res.Status} from ${DEVICE_PATH}`;
    } else {
      LastError = Res.Error;
    }
  }
  Schemes.delete(Key);
  return { Ok: false, Error: LastError, ...(LastStatus ? { Status: LastStatus } : {}) };
}

export function Request(
  Config: GigaCoreConfig,
  Opened: OpenedSwitch,
  Path: string,
  Request: Omit<SwitchRequest, 'Headers' | 'IgnoreTlsErrors'>
): Promise<SwitchResponse> {
  return RequestSwitchJson(WithPath(Opened.Base, Path), {
    ...Request,
    Headers: AuthHeaders(Config),
    IgnoreTlsErrors: Config.IgnoreTlsErrors,
    Agents: Opened.Agents,
  });
}

// A JSON body from a 2xx reply, or why there is none.
export function ReadJson(
  Res: SwitchResponse,
  Path: string
): { Ok: true; Json: unknown } | { Ok: false; Error: string } {
  if (!Res.Ok) return { Ok: false, Error: Res.Error };
  if (Res.Status === 401 || Res.Status === 403) {
    return { Ok: false, Error: `The switch refused ${Path} (HTTP ${Res.Status})` };
  }
  if (Res.Status < 200 || Res.Status > 299) {
    return { Ok: false, Error: `HTTP ${Res.Status} from ${Path}` };
  }
  if (Res.Json === undefined) return { Ok: false, Error: `${Path} did not return JSON` };
  return { Ok: true, Json: Res.Json };
}
