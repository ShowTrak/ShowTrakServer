// The Event Master JSON-RPC API as the Barco Event Master check uses it (see
// barco-eventmaster.ts for the calls): the reply shapes and parsers, the status
// labels, the base URL and one JSON-RPC 2.0 call.
import {
  BuildBaseUrl,
  WithPath,
  RequestJson,
  StrOrNull,
  NumOrNull,
} from './_videoproc-http-shared';
import { IsRecord } from '@showtrak/protocol/common';
import type { URL } from 'url';
import type { MonitoringTargetLike } from './types';

export const DEFAULT_PORT = 9999;
export const DEFAULT_PATH = '/jsonrpc';

// --- Parsing ----------------------------------------------------------------

export interface EventMasterCard {
  Frame: string | null;
  Label: string;
  Id: string | null;
  Status: string | null;
  StatusId: number | null;
  OverTemp: boolean;
  FanWarn: boolean;
}

export interface EventMasterFrame {
  Name: string | null;
  Type: string | null;
  Version: string | null;
  OSVersion: string | null;
  Mac: string | null;
}

export interface EventMasterSupply {
  Frame: string;
  Slot: number;
  Status: number | null;
}

export interface EventMasterSource {
  Id: number | null;
  Name: string;
  VideoStatus: number | null;
  Frozen: boolean;
  Live: boolean;
}

const POWER_LABELS = ['Not present', 'No AC', 'No DC', 'OK'];
const SIGNAL_LABELS = ['Invalid', 'OK', 'Format mismatch', 'Out of range', 'No signal'];
export const CARD_NOT_INSTALLED = 0;
export const CARD_READY = 2;

export function PowerLabel(Status: number | null): string {
  return Status != null && POWER_LABELS[Status] ? (POWER_LABELS[Status] as string) : 'Unknown';
}

export function SignalLabel(Status: number | null): string {
  return Status != null && SIGNAL_LABELS[Status] ? (SIGNAL_LABELS[Status] as string) : 'Unknown';
}

// Unwrap a JSON-RPC reply to its "response", or explain why it is unusable.
export function UnwrapRpc(
  Json: unknown
): { Ok: true; Response: unknown } | { Ok: false; Error: string } {
  if (!IsRecord(Json)) return { Ok: false, Error: 'Reply is not JSON-RPC' };
  if (Json.error != null) {
    const Err = Json.error;
    const Message = IsRecord(Err) ? StrOrNull(Err.message) : StrOrNull(Err);
    return { Ok: false, Error: `JSON-RPC error${Message ? `: ${Message}` : ''}` };
  }
  const Result = Json.result;
  if (!IsRecord(Result)) return { Ok: false, Error: 'Reply has no result' };
  if (Result.success != null && Number(Result.success) !== 0) {
    return { Ok: false, Error: `Request refused (success ${String(Result.success)})` };
  }
  return { Ok: true, Response: Result.response };
}

export function ParseFrames(Response: unknown): {
  SystemName: string | null;
  Frames: EventMasterFrame[];
  Cards: EventMasterCard[];
} | null {
  const System = IsRecord(Response) ? Response.System : null;
  if (!IsRecord(System)) return null;
  const Collection = System.FrameCollection;
  const Raw = IsRecord(Collection) ? Collection.Frame : null;
  const List = Array.isArray(Raw) ? Raw : Raw != null ? [Raw] : [];
  const Frames: EventMasterFrame[] = [];
  const Cards: EventMasterCard[] = [];
  for (const F of List) {
    if (!IsRecord(F)) continue;
    const Enet = IsRecord(F.Enet) ? F.Enet : {};
    const FrameName = StrOrNull(F.Name);
    Frames.push({
      Name: FrameName,
      Type: StrOrNull(F.FrameTypeName),
      Version: StrOrNull(F.Version),
      OSVersion: StrOrNull(F.OSVersion),
      Mac: StrOrNull(Enet.MacAddress) || StrOrNull(F.id),
    });
    const Raws: unknown[] = [F.SysCard];
    if (Array.isArray(F.Slot)) for (const S of F.Slot) Raws.push(IsRecord(S) ? S.Card : null);
    for (const C of Raws) {
      if (!IsRecord(C)) continue;
      Cards.push({
        Frame: List.length > 1 ? FrameName : null,
        Label: StrOrNull(C.CardTypeLabel) || 'Card',
        Id: StrOrNull(C.CardID),
        Status: StrOrNull(C.CardStatusLabel),
        StatusId: NumOrNull(C.CardStatusID),
        OverTemp: Number(C.OverTemp) > 0,
        FanWarn: Number(C.FanWarn) > 0,
      });
    }
  }
  return Frames.length ? { SystemName: StrOrNull(System.Name), Frames, Cards } : null;
}

export function ParsePower(Response: unknown): EventMasterSupply[] {
  const Out: EventMasterSupply[] = [];
  if (!IsRecord(Response)) return Out;
  for (const [Frame, Value] of Object.entries(Response)) {
    if (!IsRecord(Value)) continue;
    for (const Slot of [1, 2]) {
      // Companion's spelling first, then the one Barco's sketch uses.
      const Raw =
        Value[`PowerSupply${Slot}Status`] !== undefined
          ? Value[`PowerSupply${Slot}Status`]
          : Value[`PwrStatus${Slot}`];
      if (Raw === undefined) continue;
      Out.push({ Frame, Slot, Status: NumOrNull(Raw) });
    }
  }
  return Out;
}

export function ParseSources(Response: unknown): EventMasterSource[] {
  if (!Array.isArray(Response)) return [];
  const Out: EventMasterSource[] = [];
  for (const S of Response) {
    if (!IsRecord(S)) continue;
    const InputCfg = NumOrNull(S.InputCfgIndex);
    const Dest = NumOrNull(S.DestIndex);
    const UserKey = NumOrNull(S.UserKeyIndex);
    Out.push({
      Id: NumOrNull(S.id),
      Name: StrOrNull(S.Name) || `Source ${String(S.id)}`,
      VideoStatus: NumOrNull(S.InputCfgVideoStatus),
      Frozen: Number(S.Freeze) > 0,
      Live:
        InputCfg != null &&
        InputCfg >= 0 &&
        !(Dest != null && Dest >= 0) &&
        !(UserKey != null && UserKey >= 0),
    });
  }
  return Out;
}

export interface EventMasterPreset {
  Id: number | null;
  Sno: string | null;
  Name: string;
}

// listPresets → presets with their serial number ("3.00" style, as the UI shows them).
export function ParsePresets(Response: unknown): EventMasterPreset[] {
  if (!Array.isArray(Response)) return [];
  const Out: EventMasterPreset[] = [];
  for (const P of Response) {
    if (!IsRecord(P)) continue;
    const Sno = NumOrNull(P.presetSno);
    Out.push({
      Id: NumOrNull(P.id),
      Sno: Sno == null ? null : Sno.toFixed(2),
      Name: StrOrNull(P.Name) || `Preset ${Sno == null ? String(P.id) : Sno.toFixed(2)}`,
    });
  }
  return Out;
}

export interface EventMasterSnapshot {
  SystemName: string | null;
  Frames: EventMasterFrame[];
  Cards: EventMasterCard[];
  Supplies: EventMasterSupply[] | null;
  PowerError: string | null;
  Sources: EventMasterSource[] | null;
  SourcesError: string | null;
  Presets: EventMasterPreset[] | null;
}

// --- Transport ---------------------------------------------------------------

export function BaseOf(Target: MonitoringTargetLike): URL | null {
  const Cfg = (Target && Target.Settings) || {};
  const Port =
    Number.isFinite(Number(Cfg.Port)) && Number(Cfg.Port) > 0 ? Number(Cfg.Port) | 0 : DEFAULT_PORT;
  return BuildBaseUrl(Target && Target.Address, 'http', Port);
}

export function RpcUrl(Base: URL, Cfg: Record<string, unknown>): URL {
  const RawPath = String(Cfg.Path || DEFAULT_PATH).trim() || DEFAULT_PATH;
  return WithPath(Base, RawPath.startsWith('/') ? RawPath : `/${RawPath}`);
}

type RpcOutcome =
  { Ok: true; Response: unknown } | { Ok: false; Error: string; Status?: number; Code?: string };

// One JSON-RPC 2.0 call against the shared deadline.
export async function CallRpc(
  Url: URL,
  DeadlineAt: number,
  Id: string,
  Method: string,
  Params: Record<string, unknown>
): Promise<RpcOutcome> {
  const Res = await RequestJson(Url, {
    Method: 'POST',
    DeadlineAt,
    Json: { jsonrpc: '2.0', id: Id, method: Method, params: Params },
  });
  if (!Res.Ok) return { Ok: false, Error: Res.Error };
  if (Res.Status !== 200) return { Ok: false, Error: `HTTP ${Res.Status}`, Status: Res.Status };
  const Unwrapped = UnwrapRpc(Res.Json);
  if (Unwrapped.Ok) return { Ok: true, Response: Unwrapped.Response };
  const Result = IsRecord(Res.Json) && IsRecord(Res.Json.result) ? Res.Json.result : null;
  return {
    Ok: false,
    Error: Unwrapped.Error,
    Status: Res.Status,
    ...(Result && Result.success != null ? { Code: String(Result.success) } : {}),
  };
}
