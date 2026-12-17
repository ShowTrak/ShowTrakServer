// The Blackmagic camera check's REST reading (see blackmagic-camera.ts for the
// endpoints): the base URL and request helper, the snapshot shape and the
// parsers for the media working set, the active slot and power.
import {
  BuildBaseUrl,
  WithPath,
  RequestJson,
  StrOrNull,
  NumOrNull,
  type JsonResponse,
} from './_videoproc-http-shared';
import { IsRecord } from '@showtrak/protocol/common';
import type { MonitoringTargetLike } from './types';

const API_ROOT = '/control/api/v1';
// Cameras have two or three slots (CFast, SD, USB-C); the cap only bounds a
// nonsense working-set size.
const MAX_SLOTS = 8;

// --- Transport --------------------------------------------------------------

interface CameraConfig {
  Base: URL;
  IgnoreTlsErrors: boolean;
}

export function ParseConfig(Target: MonitoringTargetLike): CameraConfig | null {
  const Cfg = (Target && Target.Settings) || {};
  const Protocol = Cfg.Protocol === 'https' ? 'https' : 'http';
  const Port = Number.isFinite(Number(Cfg.Port)) ? Number(Cfg.Port) | 0 : 0;
  const Base = BuildBaseUrl(Target && Target.Address, Protocol, Port);
  if (!Base) return null;
  return { Base, IgnoreTlsErrors: Cfg.IgnoreTlsErrors !== false };
}

export function Send(
  Config: CameraConfig,
  Method: 'GET' | 'POST' | 'PUT',
  Path: string,
  DeadlineAt: number,
  Json?: unknown
): Promise<JsonResponse> {
  return RequestJson(WithPath(Config.Base, `${API_ROOT}${Path}`), {
    Method,
    ...(Json !== undefined ? { Json } : {}),
    DeadlineAt,
    IgnoreTlsErrors: Config.IgnoreTlsErrors,
  });
}

// --- Parsing ----------------------------------------------------------------

export interface CameraSlot {
  // 1-based, as an operator counts them.
  Slot: number;
  Present: boolean;
  Volume: string | null;
  DeviceName: string | null;
  RemainingRecordSec: number | null;
  TotalBytes: number | null;
  RemainingBytes: number | null;
  ClipCount: number | null;
}

export interface CameraBattery {
  MilliVolt: number | null;
  Percent: number | null;
  Flags: string[];
}

export interface CameraSnapshot {
  DeviceName: string | null;
  ProductName: string | null;
  SoftwareVersion: string | null;
  VideoFormat: string | null;
  FrameRate: string | null;
  Width: number | null;
  Height: number | null;
  Codec: string | null;
  Container: string | null;
  TransportMode: string | null;
  // null = not read.
  Recording: boolean | null;
  Timecode: string | null;
  // null = the working set was not read.
  Slots: CameraSlot[] | null;
  // 1-based; null = none active (or not read; see ActiveRead).
  ActiveSlot: number | null;
  ActiveRead: boolean;
  PowerSource: string | null;
  PowerMilliVolt: number | null;
  Batteries: CameraBattery[] | null;
  Tally: string | null;
  ReferenceLocked: boolean | null;
}

export function ParseWorkingSet(Value: unknown): CameraSlot[] | null {
  if (!IsRecord(Value) || !Array.isArray(Value.workingset)) return null;
  return Value.workingset.slice(0, MAX_SLOTS).map((Entry: unknown, I: number) => {
    if (!IsRecord(Entry)) {
      return {
        Slot: I + 1,
        Present: false,
        Volume: null,
        DeviceName: null,
        RemainingRecordSec: null,
        TotalBytes: null,
        RemainingBytes: null,
        ClipCount: null,
      };
    }
    return {
      Slot: I + 1,
      Present: true,
      Volume: StrOrNull(Entry.volume),
      DeviceName: StrOrNull(Entry.deviceName),
      RemainingRecordSec: NumOrNull(Entry.remainingRecordTime),
      TotalBytes: NumOrNull(Entry.totalSpace),
      RemainingBytes: NumOrNull(Entry.remainingSpace),
      ClipCount: NumOrNull(Entry.clipCount),
    };
  });
}

// The active slot, 1-based, from GET /media/active; null when none is active.
export function ParseActive(Value: unknown): number | null {
  if (!IsRecord(Value)) return null;
  const Index = NumOrNull(Value.workingsetIndex);
  return Index != null && Number.isInteger(Index) && Index >= 0 ? Index + 1 : null;
}

export function ParsePower(Value: unknown): {
  Source: string | null;
  MilliVolt: number | null;
  Batteries: CameraBattery[];
} | null {
  if (!IsRecord(Value)) return null;
  const Batteries = Array.isArray(Value.batteries)
    ? Value.batteries.filter(IsRecord).map((B) => ({
        MilliVolt: NumOrNull(B.milliVolt),
        Percent: NumOrNull(B.chargeRemainingPercent),
        Flags: Array.isArray(B.statusFlags)
          ? B.statusFlags.map((F) => StrOrNull(F)).filter((F): F is string => !!F)
          : [],
      }))
    : [];
  return { Source: StrOrNull(Value.source), MilliVolt: NumOrNull(Value.milliVolt), Batteries };
}
