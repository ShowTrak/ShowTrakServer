// The Files tab: what is at its side. The starred folders of this client, the folders
// people look for first, and the drives. Each can be gone to, and things dropped on it.
//
// The stars are kept by this machine, for each client. One whose folder is gone stays, and
// says so: a stick comes back, and a folder may get its old name again.
import type { FileReply, FileRequest } from '@showtrak/protocol';
import type { FilesBrowser } from './files-browser';
import type { FilesMenu, MenuRow } from './files-menu';
import {
  IsInside,
  IsSamePath,
  JoinPath,
  ParentOf,
  PlaceRows,
  type PlaceRow,
  type Separator,
} from './files-model';

const STORAGE_KEY = 'showtrak.files.starred';

const BROKEN_LINK = `<svg class="files-place-broken" viewBox="0 0 16 16" role="img" aria-label="Does not exist">
  <g transform="rotate(-45 8 8)" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
    <path d="M5.6 5.3H4a2.7 2.7 0 0 0 0 5.4h1.6M10.4 5.3H12a2.7 2.7 0 0 1 0 5.4h-1.6M8 1.6v2M8 12.4v2" />
  </g>
</svg>`;

type Stars = Record<string, string[]>;

function StoredStars(): Stars {
  try {
    const Stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Stars;
    return Stored && typeof Stored === 'object' ? Stored : {};
  } catch {
    return {};
  }
}

/** The starred folders of one client, and which of them are gone. */
export class StarredFolders {
  Paths: string[] = [];
  private readonly Gone = new Set<string>();
  /** Where nobody here may look: asked again, that would be asked of someone every time. */
  private readonly Closed = new Set<string>();
  private UUID: string | null = null;

  constructor(
    private readonly Ask: (Request: FileRequest) => Promise<FileReply>,
    private readonly OnChange: () => void
  ) {}

  SetClient(UUID: string): void {
    if (UUID === this.UUID) return;
    this.UUID = UUID;
    this.Gone.clear();
    this.Closed.clear();
    const Paths = StoredStars()[UUID];
    this.Paths = Array.isArray(Paths) ? Paths.filter((Path) => typeof Path === 'string') : [];
  }

  Has(Path: string, Separator: Separator): boolean {
    return this.Paths.some((Star) => IsSamePath(Star, Path, Separator));
  }

  IsGone(Path: string): boolean {
    return this.Gone.has(Path);
  }

  Toggle(Path: string, Separator: Separator): void {
    const Rest = this.Paths.filter((Star) => !IsSamePath(Star, Path, Separator));
    this.Paths = Rest.length < this.Paths.length ? Rest : [...Rest, Path];
    this.Gone.delete(Path);
    this.Keep();
    this.OnChange();
  }

  /** What the folder that is looked at says of them, without asking anything. */
  Learn({ Here, Folder, Refused, Separator }: FilesBrowser): void {
    for (const Path of this.Paths) {
      if (Here !== null && IsSamePath(Path, Here, Separator)) {
        if (Folder) this.Gone.delete(Path);
        else if (Refused?.Code === 'missing') this.Gone.add(Path);
        continue;
      }
      if (!Folder || !IsInside(Path, Folder.Path, Separator)) continue;
      const Start = JoinPath(Folder.Path, '', Separator).length;
      const [Next, ...Deeper] = Path.slice(Start).split(Separator);
      const IsThere = Folder.Items.some(({ Name }) => IsSamePath(Name, Next!, Separator));
      if (!IsThere) this.Gone.add(Path);
      else if (!Deeper.length) this.Gone.delete(Path);
    }
  }

  /** Ask the client, once for each folder that any of them are in. */
  async Check(Separator: Separator): Promise<void> {
    const { UUID } = this;
    const Folders = new Map<string, string[]>();
    for (const Path of this.Paths) {
      const Parent = ParentOf(Path, Separator);
      if (Parent === null || this.Closed.has(Parent)) continue;
      Folders.set(Parent, [...(Folders.get(Parent) ?? []), Path]);
    }
    const Before = [...this.Gone].sort().join('\n');
    await Promise.all(
      [...Folders].map(async ([Folder, Paths]) => {
        const NameOf = (Path: string) => Path.slice(JoinPath(Folder, '', Separator).length);
        const Reply = await this.Ask({ Op: 'exists', Folder, Names: Paths.map(NameOf) });
        if (UUID !== this.UUID) return;
        // Anything else that it says is no answer to this.
        if (!Reply.Ok && Reply.Code === 'denied') this.Closed.add(Folder);
        const There = Reply.Ok && 'Names' in Reply ? Reply.Names : null;
        if (!There && (Reply.Ok || Reply.Code !== 'missing')) return;
        for (const Path of Paths) {
          if (There?.includes(NameOf(Path))) this.Gone.delete(Path);
          else this.Gone.add(Path);
        }
      })
    );
    if (UUID === this.UUID && [...this.Gone].sort().join('\n') !== Before) this.OnChange();
  }

  private Keep(): void {
    if (!this.UUID) return;
    const Stars = StoredStars();
    if (this.Paths.length) Stars[this.UUID] = this.Paths;
    else delete Stars[this.UUID];
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Stars));
    } catch {
      // For this time only, then.
    }
  }
}

function DrawRow(Row: PlaceRow, Before: PlaceRow | undefined, IsCurrent: boolean): HTMLElement {
  const Button = document.createElement('button');
  Button.type = 'button';
  Button.className = 'files-place';
  Button.classList.toggle('is-current', IsCurrent);
  Button.classList.toggle('is-another-group', Before !== undefined && Before.Group !== Row.Group);
  Button.classList.toggle('is-gone', Row.IsGone);
  Button.dataset.path = Row.Path;
  if (Row.Group === 'starred') Button.dataset.star = '';
  // Nothing can be dropped on what is not there.
  if (!Row.IsGone) Button.dataset.drop = Row.Path;
  Button.title = Row.IsGone ? `${Row.Path}\nThis folder does not exist` : Row.Path;
  const Icon = document.createElement('i');
  Icon.className = `bi ${Row.Icon}`;
  Icon.ariaHidden = 'true';
  const Name = document.createElement('span');
  Name.className = 'files-place-name';
  Name.textContent = Row.Name;
  Button.append(Icon, Name);
  if (Row.IsGone) Button.insertAdjacentHTML('beforeend', BROKEN_LINK);
  if (Row.Used !== null) {
    const Free = document.createElement('span');
    Free.className = 'files-place-free';
    Free.textContent = Row.Detail;
    const Track = document.createElement('span');
    Track.className = 'files-place-track';
    Track.classList.toggle('is-full', Row.Used > 0.9);
    const Fill = document.createElement('span');
    Fill.style.width = `${Math.round(Row.Used * 100)}%`;
    Track.append(Fill);
    Button.append(Free, Track);
  }
  return Button;
}

export class FilesPlaces {
  private readonly Starred: StarredFolders;

  constructor(
    private readonly Host: HTMLElement,
    private readonly Browser: FilesBrowser,
    private readonly Menu: FilesMenu,
    Ask: (Request: FileRequest) => Promise<FileReply>,
    GiveBack: () => void,
    signal: AbortSignal
  ) {
    this.Starred = new StarredFolders(Ask, () => this.Draw());
    Host.addEventListener(
      'click',
      (Event) => {
        const Place = (Event.target as Element).closest<HTMLElement>('.files-place');
        if (Place) Browser.Go(Place.dataset.path!);
        GiveBack();
      },
      { signal }
    );
    Host.addEventListener(
      'contextmenu',
      (Event) => {
        const Star = (Event.target as Element).closest<HTMLElement>('[data-star]');
        if (Star) this.ShowMenu(Star, Event);
      },
      { signal }
    );
  }

  SetClient(UUID: string): void {
    this.Starred.SetClient(UUID);
  }

  /** The client was asked for its places again: it can say of the stars, too. */
  Check(): void {
    void this.Starred.Check(this.Browser.Separator);
  }

  /** For the menu of a folder. The top of a drive is at the side already. */
  StarRow(Path: string): MenuRow {
    const { Separator } = this.Browser;
    if (ParentOf(Path, Separator) === null) return false;
    const IsStarred = this.Starred.Has(Path, Separator);
    return {
      Title: IsStarred ? 'Unstar' : 'Star',
      Icon: IsStarred ? 'bi-star-fill' : 'bi-star',
      Run: () => this.Starred.Toggle(Path, Separator),
    };
  }

  Draw(): void {
    const { Host, Browser, Starred } = this;
    const { Places, Separator } = Browser;
    if (!Places) return;
    Starred.Learn(Browser);
    const Stars = Starred.Paths.map((Path): PlaceRow => ({
      Name: Path.slice(Path.lastIndexOf(Separator) + 1),
      Path,
      Icon: 'bi-star-fill',
      Group: 'starred',
      Used: null,
      Detail: '',
      IsGone: Starred.IsGone(Path),
    }));
    const Rows = [...Stars, ...PlaceRows(Places)];
    const Here = Browser.Here ?? '';
    // Drawn again while it has the keyboard, it keeps it.
    const Focused = [...Host.children].indexOf(document.activeElement!);
    Host.replaceChildren(
      ...Rows.map((Row, At) => DrawRow(Row, Rows[At - 1], IsSamePath(Row.Path, Here, Separator)))
    );
    if (Focused >= 0) (Host.children[Focused] as HTMLElement | undefined)?.focus();
  }

  private ShowMenu(Star: HTMLElement, { clientX: X, clientY: Y }: MouseEvent): void {
    const Path = Star.dataset.path!;
    this.Menu.Show(X, Y, [
      { Title: 'Open', Icon: 'bi-folder2-open', Run: () => this.Browser.Go(Path) },
      this.StarRow(Path),
    ]);
  }
}
