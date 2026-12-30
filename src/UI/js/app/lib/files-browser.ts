// The Files tab: where it is, how it got there, and what is in that folder.
//
// A folder that was seen before is shown at once, as it was, while the client is asked
// what it is like now. While it is looked at that is asked again every so often: the
// client says `Same` as long as nothing changed.
import type { FilePlaces, FileRefusal, FileReply, FileRequest } from '@showtrak/protocol';
import { ParentOf, ReadEntry, type FileItem, type Separator } from './files-model';

const LOOK_AGAIN_MS = 2500;
/** A folder that takes long is asked about that much less often. */
const LOOK_AGAIN_TIMES = 10;
const PLACES_AGAIN_MS = 15_000;
/** Folders that are remembered, and entries in all of them. */
const KEEP_FOLDERS = 40;
const KEEP_ENTRIES = 300_000;

export interface Folder {
  Path: string;
  Separator: Separator;
  Stamp: string;
  Items: readonly FileItem[];
  Writable: boolean;
  Free: number | null;
}

export interface BrowserHooks {
  Ask(Request: FileRequest): Promise<FileReply>;
  /** Something about it is different. */
  OnChange(): void;
  /** The client said what drives and folders it has, as it does every so often. */
  OnPlaces?(): void;
  /** Whether what is shown must stay as it is for now. */
  IsBusy(): boolean;
}

export class FilesBrowser {
  Places: FilePlaces | null = null;
  /** The folder that was asked for. */
  Here: string | null = null;
  /** What is in it, once that is known. */
  Folder: Folder | null = null;
  Refused: FileRefusal | null = null;
  /** Since when it is waited for with nothing to show. */
  WaitingSince: number | null = null;

  private readonly Known = new Map<string, Folder>();
  private Behind: string[] = [];
  private Ahead: string[] = [];
  /** Bumped whenever an answer on its way is no longer wanted. */
  private Token = 0;
  private Timer: ReturnType<typeof setTimeout> | null = null;
  private PlacesTimer: ReturnType<typeof setTimeout> | null = null;
  private IsRunning = false;

  constructor(private readonly Hooks: BrowserHooks) {}

  get CanGoBack(): boolean {
    return this.Behind.length > 0;
  }

  get CanGoForward(): boolean {
    return this.Ahead.length > 0;
  }

  get Parent(): string | null {
    const { Folder, Here } = this;
    if (!Here) return null;
    return ParentOf(Here, Folder?.Separator ?? this.Separator);
  }

  get Separator(): Separator {
    return this.Folder?.Separator ?? (this.Places?.Platform === 'windows' ? '\\' : '/');
  }

  /** It is looked at: from now on it follows what the client has. */
  Start(): void {
    if (this.IsRunning) return;
    this.IsRunning = true;
    void this.LoadPlaces();
    if (this.Here !== null) void this.Load();
  }

  Pause(): void {
    this.IsRunning = false;
    this.Token += 1;
    if (this.Timer) clearTimeout(this.Timer);
    if (this.PlacesTimer) clearTimeout(this.PlacesTimer);
    this.Timer = this.PlacesTimer = null;
  }

  Go(Path: string): void {
    if (Path === this.Here) return this.Refresh();
    if (this.Here !== null) this.Behind.push(this.Here);
    this.Ahead = [];
    this.MoveTo(Path);
  }

  Back(): void {
    const Path = this.Behind.pop();
    if (Path === undefined) return;
    if (this.Here !== null) this.Ahead.push(this.Here);
    this.MoveTo(Path);
  }

  Forward(): void {
    const Path = this.Ahead.pop();
    if (Path === undefined) return;
    if (this.Here !== null) this.Behind.push(this.Here);
    this.MoveTo(Path);
  }

  Up(): void {
    const { Parent } = this;
    if (Parent !== null) this.Go(Parent);
  }

  Refresh(): void {
    if (this.Here !== null && this.IsRunning) void this.Load();
  }

  private MoveTo(Path: string): void {
    this.Here = Path;
    this.Folder = this.Known.get(Path) ?? null;
    this.Refused = null;
    this.WaitingSince = this.Folder ? null : performance.now();
    this.Hooks.OnChange();
    void this.Load();
  }

  private async LoadPlaces(): Promise<void> {
    const Reply = await this.Hooks.Ask({ Op: 'places' });
    if (!this.IsRunning) return;
    if (this.PlacesTimer) clearTimeout(this.PlacesTimer);
    this.PlacesTimer = setTimeout(() => void this.LoadPlaces(), PLACES_AGAIN_MS);
    if (!Reply.Ok) {
      // Without them there is nowhere to begin.
      if (!this.Places && this.Here === null) this.Refused = Reply;
      this.Hooks.OnChange();
      return;
    }
    if (!('Drives' in Reply)) return;
    this.Places = Reply;
    this.Hooks.OnPlaces?.();
    if (this.Here === null) {
      const First = Reply.Folders[0]?.Path ?? Reply.Drives[0]?.Path;
      if (First !== undefined) return this.MoveTo(First);
    }
    this.Hooks.OnChange();
  }

  private async Load(): Promise<void> {
    const Path = this.Here;
    if (Path === null) return;
    const Token = (this.Token += 1);
    if (this.Timer) clearTimeout(this.Timer);
    const Before = this.Known.get(Path);
    const Began = performance.now();
    const Reply = await this.Hooks.Ask({
      Op: 'list',
      Path,
      ...(Before ? { Unless: Before.Stamp } : {}),
    });
    if (Token !== this.Token || !this.IsRunning) return;
    const Took = performance.now() - Began;
    this.Timer = setTimeout(
      () => this.LookAgain(),
      Math.max(LOOK_AGAIN_MS, Took * LOOK_AGAIN_TIMES)
    );
    if (Reply.Ok && 'Entries' in Reply) {
      const IsNews = !Reply.Same || !Before || this.Refused !== null || !this.Folder;
      // Somebody is writing over a name, or drawing a box: it can wait until the next time.
      if (this.Folder && !Reply.Same && this.Hooks.IsBusy()) return;
      if (!Reply.Same || !Before) {
        this.Folder = {
          Path: Reply.Path,
          Separator: Reply.Separator,
          Stamp: Reply.Stamp,
          Items: Reply.Entries.map(ReadEntry),
          Writable: Reply.Writable,
          Free: Reply.Free,
        };
      } else {
        this.Folder = Before;
      }
      // As the client writes it, whatever was typed.
      this.Here = this.Folder.Path;
      this.Remember(this.Here, this.Folder);
      this.Refused = null;
      this.WaitingSince = null;
      if (IsNews) this.Hooks.OnChange();
      return;
    }
    // A connection that was gone for a moment takes nothing away.
    if (!Reply.Ok && Reply.Code === 'failed' && this.Folder) return;
    this.Known.delete(Path);
    this.Folder = null;
    this.WaitingSince = null;
    this.Refused = Reply.Ok ? { Ok: false, Code: 'failed', Error: 'Not possible.' } : Reply;
    this.Hooks.OnChange();
  }

  private LookAgain(): void {
    // Nobody can see it, or it was refused: asked for again it would ask the client's user,
    // or its administrator helper, every time.
    if (document.hidden || this.Refused?.Code === 'denied') {
      this.Timer = setTimeout(() => this.LookAgain(), LOOK_AGAIN_MS);
      return;
    }
    void this.Load();
  }

  private Remember(Path: string, Folder: Folder): void {
    this.Known.delete(Path);
    this.Known.set(Path, Folder);
    let Entries = 0;
    for (const { Items } of this.Known.values()) Entries += Items.length;
    for (const [Oldest, { Items }] of this.Known) {
      if (Oldest === Path || (this.Known.size <= KEEP_FOLDERS && Entries <= KEEP_ENTRIES)) break;
      this.Known.delete(Oldest);
      Entries -= Items.length;
    }
  }
}
