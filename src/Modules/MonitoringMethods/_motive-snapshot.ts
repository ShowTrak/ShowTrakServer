// What a Motive probe (./_motive-natnet-session) is asked for and returns, and
// the pure resolution of listed rigid bodies against what it saw: the probe
// uses that to stop sampling early, the check (./motive) for its verdict.
import type { RigidBodyDef } from './_natnet-shared';

export interface MotiveConfig {
  Address: string;
  Port: number;
  TimeoutMs: number;
}

// --- Probe results -----------------------------------------------------------

export interface FrameBodyStats {
  Id: number;
  Frames: number;
  TrackedFrames: number;
}

export interface MotiveSnapshot {
  LatencyMs: number;
  // NAT_SERVERINFO arrived and parsed.
  IsNatNet: boolean;
  // Host application name contains "Motive".
  IsMotive: boolean;
  ServerIp: string | null;
  AppName: string | null;
  AppVersion: string | null;
  NatNetVersion: string | null;
  NatNetMajor: number;
  NatNetMinor: number;
  Streaming: { Multicast: boolean; Group: string; DataPort: number } | null;
  Mode: number | null;
  FrameRate: number | null;
  UnitsToMillimeters: number | null;
  SessionPath: string | null;
  // Commands Motive answered with NAT_UNRECOGNIZED_REQUEST.
  Unsupported: string[];
  // Rigid body sampling (only when asked for).
  RigidBodyDefs: RigidBodyDef[] | null;
  ModelDefComplete: boolean;
  FramesSampled: number;
  FramesUndecodable: number;
  FrameBodies: FrameBodyStats[];
  // Why no frame verdict is possible at all (too old, listen failed, no frames).
  FrameError: string | null;
}

export type MotiveProbeOutcome =
  { Reachable: true; Snapshot: MotiveSnapshot } | { Reachable: false; Error: string };

export interface MotiveProbeWants {
  // The rigid body entries to resolve; empty = do not sample frames.
  RigidBodies: string[];
}

// --- Rigid bodies -----------------------------------------------------------

export type RigidBodyState =
  'tracked' | 'not-tracked' | 'not-streamed' | 'not-found' | 'no-list' | 'unresolved' | 'no-frames';

export interface RigidBodyStatus {
  Entry: string;
  Id: number | null;
  Name: string | null;
  State: RigidBodyState;
  Frames: number;
  TrackedFrames: number;
}

type RigidBodyEvidence = Pick<
  MotiveSnapshot,
  'RigidBodyDefs' | 'ModelDefComplete' | 'FramesSampled' | 'FrameBodies'
>;

// Map each listed entry to a streaming ID and a verdict. A name is matched
// case-insensitively against Motive's rigid body list; an all-digit entry that
// is not also a name is taken as the Streaming ID. Pure.
export function ResolveRigidBodies(
  Entries: string[],
  Evidence: RigidBodyEvidence
): RigidBodyStatus[] {
  const Defs = Evidence.RigidBodyDefs;
  const Bodies = Array.isArray(Evidence.FrameBodies) ? Evidence.FrameBodies : [];
  return Entries.map((Entry) => {
    const Lower = Entry.toLowerCase();
    const ByName = Defs ? Defs.find((D) => D.Name.toLowerCase() === Lower) : undefined;
    let Id: number | null = ByName ? ByName.Id : null;
    let Name: string | null = ByName ? ByName.Name : null;
    const Numeric = !ByName && /^\d{1,9}$/.test(Entry);
    if (Numeric) {
      Id = Number(Entry);
      const Def = Defs ? Defs.find((D) => D.Id === Id) : undefined;
      Name = Def ? Def.Name || null : null;
    }
    const Base = { Entry, Id, Name, Frames: 0, TrackedFrames: 0 };
    if (Id == null) {
      const State: RigidBodyState = !Defs
        ? 'no-list'
        : Evidence.ModelDefComplete
          ? 'not-found'
          : 'unresolved';
      return { ...Base, State };
    }
    if (!Evidence.FramesSampled) return { ...Base, State: 'no-frames' as const };
    const Seen = Bodies.find((B) => B.Id === Id);
    if (!Seen) {
      const Unknown = Numeric && Defs && Evidence.ModelDefComplete && Name == null;
      return { ...Base, State: Unknown ? ('not-found' as const) : ('not-streamed' as const) };
    }
    return {
      ...Base,
      Frames: Seen.Frames,
      TrackedFrames: Seen.TrackedFrames,
      State: Seen.TrackedFrames > 0 ? ('tracked' as const) : ('not-tracked' as const),
    };
  });
}
