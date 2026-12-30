// The Files tab: the way to the folder that is shown, and the places at its side. Each of
// them can be clicked, and things can be dropped on it. A click beside the way turns it
// into a field to type a path in.
import type { Crumb, PlaceRow } from './files-model';

/** Of a long way: the drive, and the last few folders. */
const LAST_SHOWN = 4;

/** What is between those is one step, to the last of them. */
export function ShortenCrumbs(Crumbs: readonly Crumb[]): Crumb[] {
  if (Crumbs.length <= LAST_SHOWN + 2) return [...Crumbs];
  const Hidden = Crumbs.at(-LAST_SHOWN - 1)!;
  return [Crumbs[0]!, { Name: '...', Path: Hidden.Path }, ...Crumbs.slice(-LAST_SHOWN)];
}

export class FilesPath {
  private Drawn = '';
  private Typing: HTMLInputElement | null = null;
  private Path = '';

  constructor(
    private readonly Bar: HTMLElement,
    private readonly Go: (Path: string) => void,
    private readonly GiveBack: () => void,
    signal: AbortSignal
  ) {
    Bar.addEventListener(
      'click',
      (Event) => {
        const Crumb = (Event.target as Element).closest<HTMLElement>('.files-crumb');
        if (Crumb) this.Go(Crumb.dataset.drop!);
        else if (!this.Typing) this.Type();
      },
      { signal }
    );
  }

  Draw(Crumbs: readonly Crumb[]): void {
    const Now = Crumbs.map(({ Name, Path }) => `${Name}\n${Path}`).join('\n');
    if (Now === this.Drawn) return;
    this.Drawn = Now;
    this.Path = Crumbs.at(-1)?.Path ?? '';
    if (this.Typing) return;
    this.Bar.replaceChildren(
      ...ShortenCrumbs(Crumbs).flatMap(({ Name, Path }, At, Shown) => {
        const Button = document.createElement('button');
        Button.type = 'button';
        Button.className = 'files-crumb';
        Button.dataset.drop = Path;
        Button.textContent = Name;
        Button.title = Path;
        if (At === Shown.length - 1) Button.setAttribute('aria-current', 'location');
        if (!At) return [Button];
        const Between = document.createElement('i');
        Between.className = 'bi bi-chevron-right files-crumb-between';
        Between.ariaHidden = 'true';
        return [Between, Button];
      })
    );
  }

  /** Type where to go. */
  Type(): void {
    if (!this.Path) return;
    const Input = document.createElement('input');
    Input.type = 'text';
    Input.className = 'files-path-input';
    Input.value = this.Path;
    Input.spellcheck = false;
    Input.ariaLabel = 'Path';
    this.Typing = Input;
    this.Bar.replaceChildren(Input);
    Input.focus({ preventScroll: true });
    Input.select();
    const End = (): void => {
      if (!this.Typing) return;
      this.Typing = null;
      const Lines = this.Drawn.split('\n');
      this.Drawn = '';
      this.Draw(
        Array.from({ length: Lines.length / 2 }, (_, At) => ({
          Name: Lines[At * 2]!,
          Path: Lines[At * 2 + 1]!,
        }))
      );
    };
    Input.addEventListener('keydown', (Event) => {
      Event.stopPropagation();
      if (Event.key !== 'Enter' && Event.key !== 'Escape') return;
      Event.preventDefault();
      // As it is copied from a file browser: in quotes, now and then.
      const Path = Input.value.trim().replace(/^"(.*)"$/, '$1');
      End();
      this.GiveBack();
      if (Event.key === 'Enter' && Path) this.Go(Path);
    });
    Input.addEventListener('blur', End);
  }
}

/** The folders people look for first, and the drives. */
export function DrawPlaces(
  Host: HTMLElement,
  Rows: readonly PlaceRow[],
  IsCurrent: (Row: PlaceRow) => boolean
): void {
  Host.replaceChildren(
    ...Rows.map((Row, At) => {
      const Button = document.createElement('button');
      Button.type = 'button';
      Button.className = 'files-place';
      Button.classList.toggle('is-current', IsCurrent(Row));
      Button.classList.toggle('is-first-drive', Row.IsDrive && !Rows[At - 1]?.IsDrive && At > 0);
      Button.dataset.drop = Row.Path;
      Button.title = Row.Title;
      const Icon = document.createElement('i');
      Icon.className = `bi ${Row.Icon}`;
      Icon.ariaHidden = 'true';
      const Name = document.createElement('span');
      Name.className = 'files-place-name';
      Name.textContent = Row.Name;
      Button.append(Icon, Name);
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
    })
  );
}
