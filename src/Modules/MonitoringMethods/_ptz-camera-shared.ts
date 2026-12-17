// Shapes shared by the PTZ camera check (see ptz-camera.ts) and its vendor
// modules: the protocol choice, the parsed settings and the one-probe snapshot.

export type PtzProtocol = 'panasonic' | 'sony';

export interface PtzConfig {
  Protocol: PtzProtocol;
  Address: string;
  Port: number;
  Username: string;
  Password: string;
  BindVisca: boolean;
  TimeoutMs: number;
}

// --- Shared snapshot shape ------------------------------------------------------

export interface PtzSnapshot {
  Reachable: boolean;
  Error?: string;
  LatencyMs?: number;
  Protocol: PtzProtocol;
  /** The power reply proved this is a camera of the chosen protocol. */
  IsCamera: boolean;
  /** The camera wants a login (none configured, or it was refused). */
  AuthFailed: boolean;
  Power: 'on' | 'standby' | 'starting' | null;
  Model: string | null;
  Firmware: string | null;
  /** Red tally, where queryable. */
  Tally: boolean | null;
  /** Reported faults, as plain sentences. */
  Faults: string[];
  /** Panasonic #RER code (hex) when non-zero. */
  ErrorCode: string | null;
  /** Sony pan/tilt status word, when read. */
  PanTiltStatus: number | null;
  /** Queries the camera refused, e.g. `QSV: ER1 (not supported)`. */
  Refused: string[];
  Incomplete: string | null;
}

export function EmptySnapshot(Protocol: PtzProtocol): PtzSnapshot {
  return {
    Reachable: false,
    Protocol,
    IsCamera: false,
    AuthFailed: false,
    Power: null,
    Model: null,
    Firmware: null,
    Tally: null,
    Faults: [],
    ErrorCode: null,
    PanTiltStatus: null,
    Refused: [],
    Incomplete: null,
  };
}
