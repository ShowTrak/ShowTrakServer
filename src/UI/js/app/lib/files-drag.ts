// The Files tab: dragging. Files of this machine are sent to the folder they are dropped
// on; files of the client are moved there, or copied when it is on another drive, as both
// Windows and macOS do. Held over a folder for a moment, it opens.
import type { FilesActions } from './files-actions';
import type { Folder } from './files-browser';
import type { FilesList } from './files-list';
import { DriveOf, IsSamePath, JoinPath, type FileItem } from './files-model';

const OPEN_AFTER_MS = 900;
const OWN_TYPE = 'application/x-showtrak-files';

export interface FilesDragStage {
  readonly Folder: Folder | null;
  readonly Drives: readonly { Path: string; Name: string }[];
  Go(Path: string): void;
}

interface Target {
  Path: string;
  /** What to light up: an entry of the list, a place, or the folder itself. */
  Item: FileItem | null;
  Element: HTMLElement | null;
}

const PathsOf = (Data: DataTransfer | null): string[] =>
  [...(Data?.files ?? [])].map((File) => window.API.PathOfDroppedFile(File)).filter(Boolean);

export class FilesDrag {
  private Own: { Paths: string[]; Items: FileItem[] } | null = null;
  private Lit: HTMLElement | null = null;
  private Waiting: { Path: string; Timer: ReturnType<typeof setTimeout> } | null = null;

  constructor(
    private readonly Root: HTMLElement,
    private readonly Pane: HTMLElement,
    private readonly List: FilesList,
    private readonly Actions: FilesActions,
    private readonly Stage: FilesDragStage,
    signal: AbortSignal
  ) {
    List.Scroller.addEventListener('dragstart', (Event) => this.Begin(Event), { signal });
    List.Scroller.addEventListener('dragend', () => this.End(), { signal });
    for (const Type of ['dragenter', 'dragover'] as const) {
      Root.addEventListener(Type, (Event) => this.Over(Event), { signal });
    }
    Root.addEventListener(
      'dragleave',
      (Event) => {
        if (!Root.contains(Event.relatedTarget as Node | null)) this.Light(null);
      },
      { signal }
    );
    Root.addEventListener('drop', (Event) => this.Drop(Event), { signal });
    signal.addEventListener('abort', () => this.End());
  }

  get IsActive(): boolean {
    return this.Own !== null;
  }

  private Begin(Event: DragEvent): void {
    // The app's own dragging is about tiles.
    Event.stopPropagation();
    const { Folder } = this.Stage;
    const Items = this.List.Chosen.filter(({ Unusable }) => !Unusable);
    if (!Folder || !Items.length || !Event.dataTransfer) return Event.preventDefault();
    this.Own = {
      Items,
      Paths: Items.map(({ Name }) => JoinPath(Folder.Path, Name, Folder.Separator)),
    };
    Event.dataTransfer.setData(OWN_TYPE, '');
    Event.dataTransfer.effectAllowed = 'copyMove';
    const Picture = document.createElement('div');
    Picture.className = 'files-dragged';
    Picture.textContent = Items.length === 1 ? Items[0]!.Name : `${Items.length} items`;
    this.Root.append(Picture);
    Event.dataTransfer.setDragImage(Picture, -12, -8);
    // It has been photographed by then.
    setTimeout(() => Picture.remove(), 0);
  }

  private End(): void {
    this.Own = null;
    this.Light(null);
  }

  private TargetOf(Event: DragEvent): Target | null {
    const { Folder } = this.Stage;
    const At = Event.target as Element | null;
    const Element = At?.closest?.<HTMLElement>('[data-drop]') ?? null;
    if (Element) return { Path: Element.dataset.drop!, Item: null, Element };
    if (!Folder || !this.Pane.contains(At)) return null;
    const Item = this.List.ItemOf(At);
    if (Item?.IsFolder && !Item.Blocked && !Item.Unusable) {
      const Path = JoinPath(Folder.Path, Item.Name, Folder.Separator);
      // Onto one of those that are being dragged is onto nothing at all.
      if (!this.Own?.Paths.includes(Path)) return { Path, Item, Element: null };
    }
    return Folder.Writable ? { Path: Folder.Path, Item: null, Element: this.Pane } : null;
  }

  /** What dropping it there would do. */
  private EffectOf(Event: DragEvent, Target: Target | null): 'copy' | 'move' | 'none' {
    if (!Target) return 'none';
    const { Own, Stage } = this;
    if (!Own) return 'copy';
    const Separator = Stage.Folder?.Separator ?? '/';
    const IsHere = !!Stage.Folder && IsSamePath(Target.Path, Stage.Folder.Path, Separator);
    const From = Own.Paths[0]!;
    if (Event.ctrlKey || Event.altKey) return 'copy';
    if (IsHere && this.IsFromHere) return 'none';
    if (Event.shiftKey) return 'move';
    const DriveAt = (Path: string) => DriveOf(Path, Stage.Drives, Separator).Path;
    return DriveAt(From) === DriveAt(Target.Path) ? 'move' : 'copy';
  }

  /** Still in the folder it was picked up in. */
  private get IsFromHere(): boolean {
    const { Own, Stage } = this;
    const { Folder } = Stage;
    if (!Own || !Folder) return false;
    return Own.Paths[0] === JoinPath(Folder.Path, Own.Items[0]!.Name, Folder.Separator);
  }

  private IsOurs(Event: DragEvent): boolean {
    return this.Own !== null || Event.dataTransfer?.types.includes('Files') === true;
  }

  private Over(Event: DragEvent): void {
    if (!this.IsOurs(Event) || !Event.dataTransfer) return;
    Event.preventDefault();
    Event.stopPropagation();
    const Target = this.TargetOf(Event);
    const Effect = this.EffectOf(Event, Target);
    Event.dataTransfer.dropEffect = Effect;
    this.Light(Effect === 'none' ? null : Target);
  }

  private Light(Target: Target | null): void {
    this.Lit?.classList.remove('is-drop');
    this.Lit = Target?.Element ?? null;
    this.Lit?.classList.add('is-drop');
    this.List.MarkDrop(Target?.Item?.Name ?? null);
    const Opens = Target && Target.Element !== this.Pane ? Target.Path : null;
    if (Opens === (this.Waiting?.Path ?? null)) return;
    if (this.Waiting) clearTimeout(this.Waiting.Timer);
    this.Waiting = null;
    if (Opens === null) return;
    const Timer = setTimeout(() => this.Stage.Go(Opens), OPEN_AFTER_MS);
    this.Waiting = { Path: Opens, Timer };
  }

  private Drop(Event: DragEvent): void {
    if (!this.IsOurs(Event)) return;
    Event.preventDefault();
    Event.stopPropagation();
    const Target = this.TargetOf(Event);
    const Effect = this.EffectOf(Event, Target);
    const { Own } = this;
    this.End();
    if (!Target || Effect === 'none') return;
    if (Own) void this.Actions.Transfer(Effect, Own.Paths, Target.Path);
    else void this.Actions.Upload(PathsOf(Event.dataTransfer), Target.Path);
  }
}

export { PathsOf as PathsOfFiles };
