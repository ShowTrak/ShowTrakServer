// The Datapath Fx4 REST API as the Fx4 check uses it (see datapath-fx4.ts for
// the endpoints): the input / output / image source vocabulary, the base URL,
// one call with the Fx4's in-body error shape, and the reply parsers.
import {
  BuildBaseUrl,
  WithPath,
  RequestJson,
  StrOrNull,
  NumOrNull,
  BoolOrNull,
  type JsonResponse,
} from './_videoproc-http-shared';
import { IsRecord } from '@showtrak/protocol/common';
import type { MonitoringTargetLike } from './types';

export const DEFAULT_TIMEOUT_MS = 5000;
export const INPUT_COUNT = 3;
export const OUTPUT_COUNT = 4;
export const LIVE_SOURCE = 'InputCapture';
// The test patterns the doc lists for OutputImageSource. FlatColour is left
// out of the action: its colour comes from a separate setting.
export const PATTERNS: Array<{ value: string; label: string }> = [
  { value: 'Colourbars', label: 'Colour bars' },
  { value: 'Greyscale', label: 'Greyscale' },
  { value: 'MovingColourbars', label: 'Moving colour bars' },
  { value: 'MovingGreyscale', label: 'Moving greyscale' },
];
const SOURCE_LABELS: Record<string, string> = {
  InputCapture: 'Live input',
  FlatColour: 'Flat colour',
  ...Object.fromEntries(PATTERNS.map((P) => [P.value, P.label])),
};

export function SourceLabel(Source: string): string {
  return SOURCE_LABELS[Source] || Source;
}

// --- Transport --------------------------------------------------------------

export function BaseOf(Target: MonitoringTargetLike): URL | null {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number.isFinite(Number(Cfg.Port)) ? Number(Cfg.Port) | 0 : 80;
  return BuildBaseUrl(Target && Target.Address, 'http', Port > 0 ? Port : 80);
}

// The body as JSON, tolerating the trailing commas some of the doc's examples
// show. Undefined when it is not JSON at all.
export function ParseBody(Res: JsonResponse): unknown {
  if (!Res.Ok) return undefined;
  if (Res.Json !== undefined) return Res.Json;
  const Body = String(Res.Body || '').trim();
  if (!Body) return undefined;
  try {
    return JSON.parse(Body.replace(/,(\s*[}\]])/g, '$1'));
  } catch {
    return undefined;
  }
}

type CallResult =
  | { Ok: true; Value: Record<string, unknown> }
  | { Ok: false; Error: string; Transport: boolean; TimedOut?: boolean };

// One API call. Transport = the request itself failed (no answer, non-200,
// not JSON); otherwise the Fx4 answered with its own {"Success": false} error.
export async function Call(
  Base: URL,
  Path: string,
  DeadlineAt: number,
  Body?: Record<string, unknown>
): Promise<CallResult> {
  const Res = await RequestJson(WithPath(Base, Path), {
    Method: Body ? 'POST' : 'GET',
    ...(Body ? { Json: Body } : {}),
    DeadlineAt,
  });
  if (!Res.Ok) return { Ok: false, Error: Res.Error, Transport: true, TimedOut: Res.TimedOut };
  if (Res.Status !== 200) return { Ok: false, Error: `HTTP ${Res.Status}`, Transport: true };
  const Json = ParseBody(Res);
  if (!IsRecord(Json)) return { Ok: false, Error: 'Reply was not JSON', Transport: true };
  if (Json.Success === false) {
    const Message = StrOrNull(Json.ErrorMessage);
    const Code = NumOrNull(Json.ErrorCode);
    return {
      Ok: false,
      Error: `${Message || 'Error'}${Code != null ? ` (code ${Code})` : ''}`,
      Transport: false,
    };
  }
  return { Ok: true, Value: Json };
}

// --- Parsing ----------------------------------------------------------------

export interface Fx4Format {
  Width: number | null;
  Height: number | null;
  RefreshHz: number | null;
  ColourSpace: string | null;
  ColourRange: string | null;
  Subsampling: string | null;
  SdiLevel: string | null;
}

export interface Fx4Output {
  // 1-based, as an operator counts them.
  Output: number;
  Enabled: boolean | null;
  ImageSource: string | null;
  Format: Fx4Format | null;
  Hdcp: string | null;
}

export interface Fx4Snapshot {
  Serial: string | null;
  FriendlyName: string | null;
  FirmwareVersion: number | null;
  ConfigVersion: number | null;
  HardwareVersion: number | null;
  FpgaVersion: number | null;
  BuildDate: string | null;
  PowerRails: Array<{ Name: string; Ok: boolean }>;
  TemperatureAverage: number | null;
  TemperatureMaximum: number | null;
  TemperatureMinimum: number | null;
  // 1-based input numbers; null = none.
  PreferredInput: number | null;
  ActiveInput: number | null;
  InputFormat: Fx4Format | null;
  InputHdcp: string | null;
  Outputs: Fx4Output[];
}

export function ParseFormat(Value: Record<string, unknown>): Fx4Format {
  const MilliHz = NumOrNull(Value.VerFrequency);
  return {
    Width: NumOrNull(Value.HorAddrTime),
    Height: NumOrNull(Value.VerAddrTime),
    // Millihertz, inferred from the doc's 1080p59.94 example (59939).
    RefreshHz: MilliHz != null && MilliHz > 0 ? Math.round(MilliHz / 10) / 100 : null,
    ColourSpace: StrOrNull(Value.ColourSpace),
    ColourRange: StrOrNull(Value.ColourRange),
    Subsampling: StrOrNull(Value.Subsampling),
    SdiLevel: StrOrNull(Value.SDILevel),
  };
}

// API input/output index (0-based, may be null) -> operator number (1-based).
export function OneBased(Value: unknown, Count: number): number | null {
  const N = NumOrNull(Value);
  return N != null && Number.isInteger(N) && N >= 0 && N < Count ? N + 1 : null;
}

export function ParseHealth(Value: Record<string, unknown>): {
  PowerRails: Array<{ Name: string; Ok: boolean }>;
  Average: number | null;
  Maximum: number | null;
  Minimum: number | null;
} {
  const Rails: Array<{ Name: string; Ok: boolean }> = [];
  if (IsRecord(Value.PowerSupply)) {
    for (const [Name, Ok] of Object.entries(Value.PowerSupply)) {
      const B = BoolOrNull(Ok);
      if (B != null) Rails.push({ Name, Ok: B });
    }
  }
  const T = IsRecord(Value.Temperature) ? Value.Temperature : {};
  return {
    PowerRails: Rails,
    Average: NumOrNull(T.Average),
    Maximum: NumOrNull(T.Maximum),
    Minimum: NumOrNull(T.Minimum),
  };
}

export function OutputsOf(Cfg: Record<string, unknown>): number {
  const N = Number(Cfg.Outputs);
  return Number.isFinite(N) ? Math.min(OUTPUT_COUNT, Math.max(1, N | 0)) : OUTPUT_COUNT;
}
