// The wall: small still pictures of many clients, for the window that shows them
// side by side.
//
// Nothing here is a stream. Every picture is asked for, one at a time per
// client, and only while a window is showing the tile:
//
//   - the requests are spread over the interval, so that forty clients at one
//     second are forty small answers a second and not one burst;
//   - a client that has not answered yet is not asked again, and only so many are
//     being waited for at once;
//   - one that fails is asked less and less often until it works again;
//   - a picture that did not change is not sent by the client, and nothing goes to
//     the window;
//   - one whose pictures take long to come is asked for smaller ones: they travel on
//     the client's main connection, and must not hold its pings up (the client would
//     be shown as offline);
//   - one timer, for the next tile due. None when no window asks for anything, or
//     when the ones that do are hidden.
import type {
  Result,
  RemoteDesktopDisplay,
  RemoteDesktopStillPush,
  RemoteDesktopStillRequest,
  RemoteDesktopStillResult,
} from '@showtrak/protocol';

/** How many clients are waited for at once, over every wall. */
export const MAX_RUNNING = 8;
// One that takes longer than this gives its place up to the next. It is still
// waited for, and not asked again meanwhile, but a few machines that have hung
// must not keep every other tile waiting.
const PLACE_HELD_MS = 2000;
/** The longest a client that keeps failing is left alone. */
export const MAX_BACKOFF_MS = 60_000;
// The first pictures come in as fast as this, however long the interval is.
const FIRST_GAP_MS = 50;
// How often a tile that cannot be asked for (offline, switched off) is looked at
// again. Costs nothing on the network.
const BLOCKED_RECHECK_MS = 5000;
const JPEG_QUALITY = 70;
// A picture that took this long is too large for the client's link. The client's own
// work on one is a small part of a second.
const SLOW_ANSWER_MS = 1000;
// And one that took only this long may be twice as wide and high next time: four times
// the bytes still stay under that.
const QUICK_ANSWER_MS = 200;
/** The least part of the size asked for that a slow client is brought down to. */
const MAX_SHRINK = 4;

export interface WallRequest {
  Tiles: { UUID: string; ScreenNumber: number | null }[];
  IntervalMs: number;
  MaxWidth: number;
  MaxHeight: number;
}

export interface WallDeps {
  /** The monitor to ask for, or why there is no picture of this client. */
  Resolve(UUID: string, ScreenNumber: number | null): Promise<Result<RemoteDesktopDisplay>>;
  /** Ask the client. Never rejects. */
  Fetch(UUID: string, Request: RemoteDesktopStillRequest): Promise<RemoteDesktopStillResult>;
  /**
   * Milliseconds, only ever forward. Not the time of day: set back by an hour, that
   * would leave every tile waiting for as long. (A test brings its own.)
   */
  Now?(): number;
}

export type WallSink = (Still: RemoteDesktopStillPush) => void;

interface Tile {
  UUID: string;
  ScreenNumber: number | null;
  /** When it is next asked for (WallDeps.Now). */
  DueAt: number;
  /** Its place in the interval. */
  Phase: number;
  /** The picture the window has. */
  Hash: string | null;
  /** What the window was told instead of a picture. */
  Error: string | null;
  Failures: number;
  /** Asked for at one part in this many of its size, because the link is slow. */
  Shrink: number;
}

interface Wall {
  Request: WallRequest;
  Sink: WallSink;
  Visible: boolean;
  StartedAt: number;
  Tiles: Map<string, Tile>;
}

const TileKey = (Entry: { UUID: string; ScreenNumber: number | null }): string =>
  `${Entry.UUID}/${Entry.ScreenNumber ?? ''}`;

export interface WallScheduler {
  /**
   * What a window shows now, in place of what it showed (null: nothing any more),
   * and whether the window can be seen at the moment.
   */
  Set(Owner: string, Request: WallRequest | null, Sink: WallSink, Visible: boolean): void;
  /** Whether the window can be seen at all. Pictures stop while it cannot. */
  SetVisible(Owner: string, Visible: boolean): void;
  /** Something about this client changed: look at its tiles now. */
  Nudge(UUID: string): void;
  NudgeAll(): void;
  Clear(): void;
  /** For tests: whether a timer is waiting. */
  _idle(): boolean;
}

/** The tiles of a wall, keeping what is already on it from `Old`. */
function BuildTiles(Request: WallRequest, Old: Wall | undefined, Now: number): Map<string, Tile> {
  const Tiles = new Map<string, Tile>();
  const Before = Old?.Request;
  const SameSize = Before?.MaxWidth === Request.MaxWidth && Before?.MaxHeight === Request.MaxHeight;
  const SameBeat = Before?.IntervalMs === Request.IntervalMs;
  const Gap = FirstGap(Request.IntervalMs, Request.Tiles.length);
  let Fresh = 0;
  Request.Tiles.forEach((Wanted, Index) => {
    const Key = TileKey(Wanted);
    if (Tiles.has(Key)) return;
    const Phase = (Index * Request.IntervalMs) / Request.Tiles.length;
    const Kept = Old?.Tiles.get(Key);
    if (!Kept) {
      const DueAt = Now + Fresh++ * Gap;
      Tiles.set(Key, {
        ...Wanted,
        DueAt,
        Phase,
        Hash: null,
        Error: null,
        Failures: 0,
        Shrink: 1,
      });
      return;
    }
    // Still on the wall: it goes on where it was, unless its picture is no longer
    // the right one or the beat changed.
    Kept.Phase = Phase;
    if (!SameSize) {
      Kept.Hash = null;
      Kept.Shrink = 1;
    }
    if (!Kept.Error && !(SameSize && SameBeat)) {
      Kept.DueAt = Math.min(Kept.DueAt, Now + Fresh++ * Gap);
    }
    Tiles.set(Key, Kept);
  });
  return Tiles;
}

function FirstGap(IntervalMs: number, Tiles: number): number {
  return Math.min(FIRST_GAP_MS, IntervalMs / Math.max(1, Tiles));
}

/** The tile's next turn after `After`, on the beat of its wall. */
function NextTurn(Wall: Wall, Tile: Tile, After: number): number {
  const Every = Wall.Request.IntervalMs;
  const First = Wall.StartedAt + Tile.Phase;
  return First + Math.max(1, Math.floor((After - First) / Every) + 1) * Every;
}

function Tell(Wall: Wall, Still: RemoteDesktopStillPush): void {
  try {
    Wall.Sink(Still);
  } catch {
    // The window has gone; whoever watches it calls Set with null.
  }
}

function TellError(Wall: Wall, Tile: Tile, ScreenNumber: number | null, Why: string): void {
  if (Tile.Error === Why) return;
  Tile.Error = Why;
  // It stands where the picture was, so the next picture is news, changed or not.
  Tile.Hash = null;
  Tell(Wall, { UUID: Tile.UUID, ScreenNumber, Image: null, At: Date.now(), Error: Why });
}

class Scheduler implements WallScheduler {
  private readonly Walls = new Map<string, Wall>();
  /** Clients with a request out, over every wall. */
  private readonly Busy = new Set<string>();
  /** How many of them hold a place (MAX_RUNNING). */
  private Running = 0;
  private Timer: NodeJS.Timeout | null = null;

  private readonly Now: () => number;

  constructor(private readonly Deps: WallDeps) {
    this.Now = Deps.Now ?? (() => performance.now());
  }

  Set(Owner: string, Request: WallRequest | null, Sink: WallSink, Visible: boolean): void {
    if (!Request || !Request.Tiles.length) {
      if (this.Walls.delete(Owner)) this.Pump();
      return;
    }
    const Now = this.Now();
    const Old = this.Walls.get(Owner);
    const Tiles = BuildTiles(Request, Old, Now);
    // The same wall, so that an answer still on its way finds its tile.
    if (Old) Object.assign(Old, { Request, Sink, Visible, Tiles });
    else this.Walls.set(Owner, { Request, Sink, Visible, StartedAt: Now, Tiles });
    this.Pump();
  }

  SetVisible(Owner: string, Visible: boolean): void {
    const Wall = this.Walls.get(Owner);
    if (!Wall || Wall.Visible === Visible) return;
    Wall.Visible = Visible;
    if (Visible) {
      // Everything is overdue; bring it back over a moment, not all at once.
      const Now = this.Now();
      const Gap = FirstGap(Wall.Request.IntervalMs, Wall.Tiles.size);
      let Index = 0;
      for (const Tile of Wall.Tiles.values()) {
        if (Tile.DueAt <= Now) Tile.DueAt = Now + Index++ * Gap;
      }
    }
    this.Pump();
  }

  Nudge(UUID: string): void {
    this.Hurry((Tile) => Tile.UUID === UUID);
  }

  NudgeAll(): void {
    this.Hurry(() => true);
  }

  Clear(): void {
    this.Walls.clear();
    if (this.Timer) clearTimeout(this.Timer);
    this.Timer = null;
  }

  _idle(): boolean {
    return this.Timer === null && this.Busy.size === 0;
  }

  // Only tiles that show why there is no picture: the reason may be gone, or
  // another. One with a picture has its turn already.
  private Hurry(Which: (Tile: Tile) => boolean): void {
    let Any = false;
    for (const Wall of this.Walls.values()) {
      for (const Tile of Wall.Tiles.values()) {
        if (!Tile.Error || !Which(Tile)) continue;
        Tile.DueAt = this.Now();
        Tile.Failures = 0;
        Any = true;
      }
    }
    if (Any) this.Pump();
  }

  // Start whatever is due, and set the timer for what is next.
  private Pump(): void {
    if (this.Timer) clearTimeout(this.Timer);
    this.Timer = null;
    const Now = this.Now();
    const Due: { Owner: string; Wall: Wall; Tile: Tile }[] = [];
    let Next = Infinity;
    for (const [Owner, Wall] of this.Walls) {
      if (!Wall.Visible) continue;
      for (const Tile of Wall.Tiles.values()) {
        // Its answer brings us back here.
        if (this.Busy.has(Tile.UUID)) continue;
        if (Tile.DueAt <= Now) Due.push({ Owner, Wall, Tile });
        else Next = Math.min(Next, Tile.DueAt);
      }
    }
    // Longest overdue first, or the same few would always win a full house.
    Due.sort((A, B) => A.Tile.DueAt - B.Tile.DueAt);
    for (const { Owner, Wall, Tile } of Due) {
      // The next one to finish comes back here.
      if (this.Running >= MAX_RUNNING) return;
      if (!this.Busy.has(Tile.UUID)) this.Run(Owner, Wall, Tile);
    }
    if (Next === Infinity) return;
    this.Timer = setTimeout(() => this.Pump(), Math.max(1, Math.ceil(Next - Now)));
    this.Timer.unref();
  }

  private Run(Owner: string, Wall: Wall, Tile: Tile): void {
    this.Busy.add(Tile.UUID);
    this.Running += 1;
    let Holds = true;
    const GiveUpPlace = () => {
      if (Holds) this.Running -= 1;
      Holds = false;
    };
    const Slow = setTimeout(() => {
      GiveUpPlace();
      this.Pump();
    }, PLACE_HELD_MS);
    Slow.unref();
    void this.Ask(Owner, Wall, Tile)
      .catch(() => {
        Tile.DueAt = this.Now() + MAX_BACKOFF_MS;
      })
      .finally(() => {
        clearTimeout(Slow);
        GiveUpPlace();
        this.Busy.delete(Tile.UUID);
        this.Pump();
      });
  }

  private async Ask(Owner: string, Wall: Wall, Tile: Tile): Promise<void> {
    const StillWanted = () =>
      this.Walls.get(Owner) === Wall && Wall.Tiles.get(TileKey(Tile)) === Tile;
    const [Blocked, Display] = await this.Deps.Resolve(Tile.UUID, Tile.ScreenNumber);
    if (!StillWanted()) return;
    if (Blocked || !Display) {
      TellError(Wall, Tile, Tile.ScreenNumber, Blocked || 'Remote Desktop is not available.');
      Tile.Failures = 0;
      Tile.DueAt = this.Now() + Math.max(BLOCKED_RECHECK_MS, Wall.Request.IntervalMs);
      return;
    }
    const { MaxWidth, MaxHeight } = Wall.Request;
    const AskedAt = this.Now();
    const Answer = await this.Deps.Fetch(Tile.UUID, {
      Display,
      MaxWidth: Math.ceil(MaxWidth / Tile.Shrink),
      MaxHeight: Math.ceil(MaxHeight / Tile.Shrink),
      Quality: JPEG_QUALITY,
      Since: Tile.Hash,
    });
    if (!StillWanted()) return;
    const Now = this.Now();
    const Took = Now - AskedAt;
    if (!Answer.Ok) {
      Tile.Failures += 1;
      TellError(Wall, Tile, Display.ScreenNumber, Answer.Error);
      // Asked again after two intervals, then four, and so on.
      const Every = Wall.Request.IntervalMs;
      const Wait = Math.min(MAX_BACKOFF_MS, Every * 2 ** Math.min(Tile.Failures, 10));
      Tile.DueAt = Now + Math.max(Every, Wait);
      return;
    }
    Tile.Failures = 0;
    // The tiles have changed size since it was asked: it does until the next one,
    // which is due already and is asked for afresh.
    const Fits = Wall.Request.MaxWidth === MaxWidth && Wall.Request.MaxHeight === MaxHeight;
    if (Fits) Tile.DueAt = NextTurn(Wall, Tile, Now);
    if (!Answer.Image) return;
    if (Fits && Took >= SLOW_ANSWER_MS) Tile.Shrink = Math.min(MAX_SHRINK, Tile.Shrink * 2);
    else if (Took <= QUICK_ANSWER_MS) Tile.Shrink = Math.max(1, Tile.Shrink / 2);
    Tile.Hash = Fits ? Answer.Hash : null;
    Tile.Error = null;
    Tell(Wall, {
      UUID: Tile.UUID,
      ScreenNumber: Display.ScreenNumber,
      Image: Answer.Image,
      Width: Answer.Width,
      Height: Answer.Height,
      At: Date.now(),
      Error: null,
    });
  }
}

export function CreateWallScheduler(Deps: WallDeps): WallScheduler {
  return new Scheduler(Deps);
}
