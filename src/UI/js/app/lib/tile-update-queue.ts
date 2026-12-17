import type { ClientPatch } from '@showtrak/protocol';

// Which client tiles to redraw, and when (see osc-feeds.ts for the patches that
// feed it). The DOM work for a changed client waits for the next animation
// frame and is done once for everything that changed in between; while the
// window is hidden no frame comes, so none of it runs until there is something
// to see.
//
// Routine changes - only readings: a heartbeat's (CPU, RAM, last seen), and the
// temperatures and network sample time that come round every minute or so -
// wait for a once-a-second tick instead, and then go out together. Every
// client heartbeats once a second, so each tile still changes once a second;
// what changes is that they all change at the same moment. The tick keeps that
// beat: it comes a second after the previous one, however late in that second
// the first new reading arrived (and straight away after a quiet spell). That matters for the
// CPU/RAM bars, which slide to each reading (on rigs small enough to animate
// them, see ShouldAnimateBars): while any bar is sliding, the window draws a
// frame at the display's refresh rate. With heartbeats spread across the second
// some bar was always sliding, and at 10 clients that was three quarters of the
// server's CPU; sliding together, they leave the window still between slides.
// It also means one frame a second for readings rather than up to four (the
// server flushes every 250ms). Anything else (online, alarms, names, groups...)
// is drawn on the next frame as before, taking that client's pending readings
// with it.

export const ROUTINE_TILE_INTERVAL_MS = 1000;
const ROUTINE_FIELDS: ReadonlySet<string> = new Set([
  'UUID',
  'Vitals',
  'LastSeen',
  'Temperatures',
  'NetworkSampledAt',
]);

/** A patch carrying nothing but readings. */
export function IsRoutinePatch(Patch: ClientPatch): boolean {
  if (Patch.$Removed) return false;
  for (const Key of Object.keys(Patch)) if (!ROUTINE_FIELDS.has(Key)) return false;
  return true;
}

export interface TileUpdateQueueOptions {
  RequestFrame(Callback: () => void): void;
  SetTimer(Callback: () => void, Ms: number): void;
  /** Milliseconds on a clock that never goes back (performance.now in a window). */
  Now(): number;
  /** Redraw these clients' tiles (and whatever follows them). */
  Flush(UUIDs: string[]): void;
  RoutineIntervalMs?: number;
}

export interface TileUpdateQueue {
  /** A client's tile is out of date; `Routine` if only a heartbeat's readings changed. */
  Mark(UUID: string, Routine: boolean): void;
  /** Ask for the frame and the tick that marked clients are waiting on. */
  Schedule(): void;
}

export function CreateTileUpdateQueue(Options: TileUpdateQueueOptions): TileUpdateQueue {
  const Pending = new Set<string>();
  const Routine = new Set<string>();
  const IntervalMs = Options.RoutineIntervalMs ?? ROUTINE_TILE_INTERVAL_MS;
  let FrameRequested = false;
  let TickArmed = false;
  let LastTickAt = Number.NEGATIVE_INFINITY;

  const RequestFlush = () => {
    if (!Pending.size || FrameRequested) return;
    FrameRequested = true;
    Options.RequestFrame(() => {
      FrameRequested = false;
      const UUIDs = Array.from(Pending);
      Pending.clear();
      Options.Flush(UUIDs);
    });
  };

  const Tick = () => {
    TickArmed = false;
    LastTickAt = Options.Now();
    for (const UUID of Routine) Pending.add(UUID);
    Routine.clear();
    RequestFlush();
  };

  // Due a full interval after the last tick, never later than an interval from
  // now (should the clock misbehave), and at once if that time has passed.
  const ArmTick = () => {
    if (!Routine.size || TickArmed) return;
    TickArmed = true;
    const Wait = Math.min(IntervalMs, Math.max(0, LastTickAt + IntervalMs - Options.Now()));
    Options.SetTimer(Tick, Wait);
  };

  return {
    Mark(UUID: string, IsRoutine: boolean): void {
      if (IsRoutine && !Pending.has(UUID)) {
        Routine.add(UUID);
      } else {
        Pending.add(UUID);
        Routine.delete(UUID);
      }
    },
    Schedule(): void {
      RequestFlush();
      ArmTick();
    },
  };
}
