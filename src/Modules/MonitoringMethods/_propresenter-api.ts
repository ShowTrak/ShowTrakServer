// The ProPresenter network API as the ProPresenter check uses it (see
// propresenter.ts for the endpoints): the base URL, one request, and the reply
// parsers.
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

export const DEFAULT_PORT = 50001;
export const DEFAULT_TIMEOUT_MS = 5000;
// Keys of GET /v1/status/layers, in the order the debug panel lists them.
export const STATUS_LAYERS: Array<[string, string]> = [
  ['slide', 'Slide'],
  ['media', 'Media'],
  ['video_input', 'Video input'],
  ['announcements', 'Announcements'],
  ['props', 'Props'],
  ['messages', 'Messages'],
  ['audio', 'Audio'],
];

// --- Transport --------------------------------------------------------------

export function BaseOf(Target: MonitoringTargetLike): URL | null {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number.isFinite(Number(Cfg.Port)) ? Number(Cfg.Port) | 0 : 0;
  return BuildBaseUrl(Target && Target.Address, 'http', Port > 0 ? Port : DEFAULT_PORT);
}

export function Send(
  Base: URL,
  Method: 'GET' | 'PUT',
  Path: string,
  DeadlineAt: number,
  Json?: unknown
): Promise<JsonResponse> {
  return RequestJson(WithPath(Base, Path), {
    Method,
    ...(Json !== undefined ? { Json } : {}),
    DeadlineAt,
  });
}

// --- Parsing ----------------------------------------------------------------

// The `name` of an {id: {uuid, name, index}} item.
export function IdName(Value: unknown): string | null {
  return IsRecord(Value) && IsRecord(Value.id) ? StrOrNull(Value.id.name) : null;
}

export interface ProPresenterTimer {
  Name: string;
  Time: string | null;
  State: string | null;
}

export interface ProPresenterSnapshot {
  MachineName: string | null;
  Platform: string | null;
  OsVersion: string | null;
  HostDescription: string | null;
  ApiVersion: string | null;
  AudienceScreens: boolean | null;
  StageScreens: boolean | null;
  Look: string | null;
  Presentation: string | null;
  SlideIndex: number | null;
  Playlist: string | null;
  PlaylistItem: string | null;
  // null = not read.
  Layers: Record<string, boolean> | null;
  Timers: ProPresenterTimer[];
  StageMessage: string | null;
  ClearGroups: string[];
  Looks: string[];
}

export function ParseVersion(Value: unknown): {
  Name: string | null;
  Platform: string | null;
  OsVersion: string | null;
  HostDescription: string | null;
  ApiVersion: string | null;
} | null {
  if (!IsRecord(Value)) return null;
  const HostDescription = StrOrNull(Value.host_description);
  const ApiVersion = StrOrNull(Value.api_version);
  // The spec promises both; one missing is enough to say "not ProPresenter".
  if (!HostDescription || !ApiVersion) return null;
  return {
    Name: StrOrNull(Value.name),
    Platform: StrOrNull(Value.platform),
    OsVersion: StrOrNull(Value.os_version),
    HostDescription,
    ApiVersion,
  };
}

export function ParseSlideIndex(Value: unknown): { Name: string | null; Index: number | null } {
  const Pi = IsRecord(Value) ? Value.presentation_index : null;
  if (!IsRecord(Pi)) return { Name: null, Index: null };
  const Pid = IsRecord(Pi.presentation_id) ? Pi.presentation_id : {};
  return { Name: StrOrNull(Pid.name), Index: NumOrNull(Pi.index) };
}

export function ParseActivePlaylist(Value: unknown): {
  Playlist: string | null;
  Item: string | null;
} {
  const P = IsRecord(Value) && IsRecord(Value.presentation) ? Value.presentation : {};
  return {
    Playlist: IsRecord(P.playlist) ? StrOrNull(P.playlist.name) : null,
    Item: IsRecord(P.item) ? StrOrNull(P.item.name) : null,
  };
}

export function ParseLayers(Value: unknown): Record<string, boolean> | null {
  if (!IsRecord(Value)) return null;
  const Out: Record<string, boolean> = {};
  for (const [Key] of STATUS_LAYERS) {
    const B = BoolOrNull(Value[Key]);
    if (B != null) Out[Key] = B;
  }
  return Object.keys(Out).length ? Out : null;
}

export function ParseTimers(Value: unknown): ProPresenterTimer[] {
  if (!Array.isArray(Value)) return [];
  return Value.filter(IsRecord)
    .map((T) => ({ Name: IdName(T) || '', Time: StrOrNull(T.time), State: StrOrNull(T.state) }))
    .filter((T) => T.Name);
}

export function Names(Value: unknown): string[] {
  if (!Array.isArray(Value)) return [];
  return Value.map(IdName).filter((N): N is string => !!N);
}
