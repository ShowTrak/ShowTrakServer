// The bar that says how far files are: what is sent to a client and fetched from it, and
// what is copied, moved or deleted there. Remote Desktop and the Files tab have the same
// one, floating over what they show.
//
// It shows whatever goes on with this client, whichever window it was started in: that
// belongs to the server, not to the window, and goes on when that is closed.
import type { FileJobAction, FileJobView, FileTransferView } from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import {
  DescribeTimeLeft,
  DescribeTransfer,
  FormatFileSize,
} from '../../../../common/file-transfer';
import { DescribeItems } from '../../../../common/files';
import { LabelIcons } from './remote-desktop-popover';

const SHOW_DONE_MS = 6000;
/** What is done sooner than this needs no bar: the list shows it. */
const SHOW_JOB_AFTER_MS = 500;

/** Narrower than this, how fast it goes is left out: who it is with matters more. */
const NARROW_PX = 560;

const BAR_HTML = `
  <div class="transfer-bar-line">
    <span class="transfer-bar-name" data-rdf="name"></span>
    <span class="transfer-bar-tail" data-rdf="tail"></span>
    <span class="transfer-bar-state" data-rdf="state" role="status"></span>
    <button type="button" class="btn btn-sm btn-light transfer-bar-show d-none" data-rdf="show">Show</button>
    <button type="button" class="btn btn-sm btn-light remote-desktop-icon" data-rdf="stop"><i class="bi bi-x-lg" aria-hidden="true"></i></button>
  </div>
  <div class="transfer-bar-track" data-rdf="track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="Progress">
    <div data-rdf="fill"></div>
  </div>`;

export type Activity = FileTransferView | FileJobView;

export const IsJob = (View: Activity): View is FileJobView => 'JobID' in View;
const IDOf = (View: Activity): string => (IsJob(View) ? View.JobID : View.TransferID);
export const IsEnded = (View: Activity): boolean =>
  View.State === 'done' || View.State === 'failed';
/** Until it is confirmed it is the card's of Remote Desktop, or that of another window. */
const IsUnconfirmed = ({ State }: Activity) => State === 'counting' || State === 'ready';
const IsUnderWay = ({ State }: Activity) =>
  State === 'connecting' || State === 'running' || State === 'resuming';
const IsCancelled = (View: Activity): boolean =>
  IsJob(View) ? View.Cancelled === true : View.Code === 'cancelled';

/** The one the bar is about: what goes on, what will, or what came of it. */
export function PickActivity<Kind extends Activity>(Views: Kind[]): Kind | null {
  return (
    Views.find(IsUnderWay) ??
    Views.find(({ State }) => State === 'waiting') ??
    Views.filter(IsEnded).at(-1) ??
    null
  );
}

export interface ProgressWords {
  Name: string;
  /** What comes after the name, and is still to be read when that is too long. */
  Tail: string;
  State: string;
  /** The same where there is little room. */
  Brief?: string;
  /** Whole percent, or null where there is nothing to measure. */
  Percent: number | null;
  Kind: 'busy' | 'done' | 'problem';
}

const JOB_VERBS: Record<FileJobAction, [string, string]> = {
  copy: ['Copying', 'Copied'],
  move: ['Moving', 'Moved'],
  delete: ['Deleting', 'Deleted'],
};

/** `Sending` and `Sent`, for what is going on and what has been done. */
function VerbsOf(View: Activity): [string, string] {
  if (IsJob(View)) return JOB_VERBS[View.Action];
  // What did not all arrive is still where it was as well.
  if (View.Between) return JOB_VERBS[View.Between.Move && !View.Failed ? 'move' : 'copy'];
  return View.Direction === 'to-server' ? ['Downloading', 'Downloaded'] : ['Sending', 'Sent'];
}

const WhatOf = (View: Activity): string =>
  IsJob(View) ? DescribeItems(View.Name, View.Count) : DescribeTransfer(View);

/** The other client, for one between two: ` from FOH`, seen from the one it goes to. */
function OtherOf(View: Activity, UUID: string | null): string {
  if (IsJob(View) || !View.Between) return '';
  const { From, To } = View.Between;
  return UUID === From.UUID ? ` to ${To.Name}` : ` from ${From.Name}`;
}

/** Whether nothing at all came of it, for something that says it is done. */
function IsAllLost(View: Activity): boolean {
  if (IsJob(View)) return View.Failed >= View.Count && !View.DoneFiles;
  // Links and folders can go wrong too, with every file there.
  return View.Total.Files ? !View.DoneFiles : View.Failed >= View.Total.Folders;
}

function DescribeEnd(View: Activity, UUID: string | null): ProgressWords {
  const What = WhatOf(View);
  const Other = OtherOf(View, UUID);
  const [, Done] = VerbsOf(View);
  const Not = { Name: What, Tail: `${Other} not ${Done.toLowerCase()}` };
  if (View.State === 'failed') {
    return { ...Not, State: View.Error ?? 'It did not work', Percent: null, Kind: 'problem' };
  }
  const Name = `${Done} ${What}`;
  if (!View.Failed) return { Name, Tail: Other, State: '', Percent: 100, Kind: 'done' };
  const First = View.Problems[0];
  if (IsAllLost(View)) {
    return { ...Not, State: First?.Error ?? '', Percent: null, Kind: 'problem' };
  }
  return {
    Name,
    Tail: `${Other}, except ${View.Failed}`,
    State: First ? `${First.Path}: ${First.Error}` : '',
    Percent: null,
    Kind: 'problem',
  };
}

/** What the bar of a client says of something, with so many more waiting behind it. */
export function DescribeProgress(
  View: Activity,
  Waiting = 0,
  UUID: string | null = null
): ProgressWords {
  if (IsEnded(View)) return DescribeEnd(View, UUID);
  const { Total, DoneBytes, DoneFiles } = View;
  const More = Waiting ? `, ${Waiting} more waiting` : '';
  const Rate = IsJob(View) ? 0 : View.BytesPerSecond;
  const Words: ProgressWords = {
    Name: `${VerbsOf(View)[0]} ${WhatOf(View)}`,
    Tail: `${OtherOf(View, UUID)}${More}`,
    State: IsJob(View) ? '' : 'Connecting...',
    // Empty files are something to send too.
    Percent: Math.floor(
      Total.Bytes ? (DoneBytes / Total.Bytes) * 100 : (DoneFiles / (Total.Files || 1)) * 100
    ),
    Kind: 'busy',
  };
  if (View.State === 'resuming') Words.State = 'Connection lost. Trying again...';
  if (View.State !== 'running') return Words;
  // Not counted yet, or never.
  if (IsJob(View) && !Total.Bytes) return { ...Words, Percent: Total.Files ? Words.Percent : null };
  const Size = `${FormatFileSize(DoneBytes)} of ${FormatFileSize(Total.Bytes)}`;
  const Left = DescribeTimeLeft(Total.Bytes - DoneBytes, Rate);
  const Join = (...Parts: (string | null)[]) => Parts.filter(Boolean).join(' - ');
  Words.State = Join(Size, Rate ? `${FormatFileSize(Rate)}/s` : null, Left);
  Words.Brief = Join(Size, Left);
  return Words;
}

export interface TransferBarHooks {
  /** Something with this client changed, whether the bar shows it or not. */
  OnChange?(View: Activity): void;
}

export class TransferBar {
  readonly Root: HTMLElement;
  private readonly Parts = new Map<string, HTMLElement>();
  private readonly Views = new Map<string, Activity>();
  /** Those that were confirmed: what came of any other is not the bar's to say. */
  private readonly Confirmed = new Set<string>();
  /** Jobs that may be over before anybody needs to know. */
  private readonly Young = new Set<string>();
  private readonly Timers = new Set<ReturnType<typeof setTimeout>>();
  private UUID: string | null = null;
  private IsNarrow = false;

  constructor(
    After: HTMLElement,
    Popover: HTMLElement,
    private readonly Hooks: TransferBarHooks,
    signal: AbortSignal
  ) {
    this.Root = document.createElement('div');
    this.Root.className = 'transfer-bar d-none';
    this.Root.innerHTML = BAR_HTML;
    After.after(this.Root);
    for (const Element of this.Root.querySelectorAll<HTMLElement>('[data-rdf]')) {
      this.Parts.set(Element.dataset.rdf ?? '', Element);
    }
    LabelIcons(this.Root, Popover, signal);
    this.Part('stop').addEventListener('click', () => this.Stop(), { signal });
    this.Part('show').addEventListener('click', () => this.ShowDownload(), { signal });
    const Unsubscribe = [
      window.API.OnFileTransferChanged((View) => this.Hear(View)),
      window.API.OnFileJobChanged((View) => this.Hear(View)),
    ];
    // Another tab was shown, or the window is another size.
    const Observer = new ResizeObserver(() => {
      const IsNarrow = this.Root.clientWidth < NARROW_PX;
      if (IsNarrow === this.IsNarrow) return;
      this.IsNarrow = IsNarrow;
      this.Draw();
    });
    Observer.observe(this.Root);
    signal.addEventListener('abort', () => {
      Observer.disconnect();
      for (const Each of Unsubscribe) Each();
      for (const Timer of this.Timers) clearTimeout(Timer);
    });
  }

  private Part(Name: string): HTMLElement {
    return this.Parts.get(Name)!;
  }

  /** What was last heard of a transfer or a job. */
  Get(ID: string): Activity | null {
    return this.Views.get(ID) ?? null;
  }

  SetClient(UUID: string): void {
    if (this.UUID === UUID) return;
    this.UUID = UUID;
    this.Views.clear();
    this.Confirmed.clear();
    this.Draw();
    Promise.all([window.API.GetFileTransfers(UUID), window.API.GetFileJobs(UUID)])
      .then((Lists) => {
        if (this.UUID !== UUID) return;
        for (const View of Lists.flat()) {
          this.Confirmed.add(IDOf(View));
          if (!this.Views.has(IDOf(View))) this.Hear(View);
        }
        this.Draw();
      })
      .catch((Err: unknown) => HandleNonFatalError('Files:Transfers', Err));
  }

  private After(Ms: number, Then: () => void): void {
    const Timer = setTimeout(() => {
      this.Timers.delete(Timer);
      Then();
    }, Ms);
    this.Timers.add(Timer);
  }

  private Hear(View: Activity): void {
    const IsOurs =
      View.UUID === this.UUID || (!IsJob(View) && View.Between?.From.UUID === this.UUID);
    if (!IsOurs) return;
    const ID = IDOf(View);
    const Before = this.Views.get(ID)?.State;
    this.Views.set(ID, View);
    if (IsJob(View) && !IsEnded(View) && !Before) {
      this.Young.add(ID);
      this.After(SHOW_JOB_AFTER_MS, () => {
        if (this.Young.delete(ID)) this.Draw();
      });
    }
    if (IsJob(View) || (!IsUnconfirmed(View) && !IsEnded(View))) this.Confirmed.add(ID);
    this.Hooks.OnChange?.(View);
    const IsFine = View.State === 'done' && !View.Failed;
    // Cancelled by somebody who knows that they did, or done before it was worth a word.
    if (IsCancelled(View) || (IsFine && IsJob(View) && (!Before || this.Young.has(ID)))) {
      this.Views.delete(ID);
    } else if (IsFine && Before !== 'done') {
      this.After(SHOW_DONE_MS, () => this.Forget(ID));
    }
    if (IsEnded(View)) this.Young.delete(ID);
    this.Draw();
  }

  private Forget(ID: string): void {
    this.Views.delete(ID);
    this.Draw();
  }

  private Shown(): Activity | null {
    return PickActivity(
      [...this.Views.values()].filter(
        (View) => this.Confirmed.has(IDOf(View)) && !this.Young.has(IDOf(View))
      )
    );
  }

  private Stop(): void {
    const Shown = this.Shown();
    if (!Shown) return;
    if (IsEnded(Shown)) this.Forget(IDOf(Shown));
    else if (IsJob(Shown)) void window.API.CancelFileJob(Shown.JobID);
    else void window.API.CancelFileTransfer(Shown.TransferID);
  }

  private ShowDownload(): void {
    const Shown = this.Shown();
    if (!Shown || IsJob(Shown)) return;
    void window.API.ShowDownload(Shown.TransferID);
    this.Forget(Shown.TransferID);
  }

  private Draw(): void {
    const View = this.Shown();
    this.Root.classList.toggle('d-none', !View);
    if (!View) return;
    const Waiting = [...this.Views.values()].filter(
      (Other) => Other.State === 'waiting' && Other !== View
    ).length;
    const Words = DescribeProgress(View, Waiting, this.UUID);
    const IsBusy = Words.Kind === 'busy';
    this.Part('name').textContent = Words.Name;
    this.Part('name').title = `${Words.Name}${Words.Tail}`;
    this.Part('tail').textContent = Words.Tail;
    this.Part('state').textContent = (this.IsNarrow && Words.Brief) || Words.State;
    this.Part('state').title = View.Problems.map(({ Path, Error }) => `${Path}: ${Error}`).join(
      '\n'
    );
    this.Part('stop').ariaLabel = IsBusy ? 'Cancel' : 'Close';
    const IsHere = !IsJob(View) && View.Direction === 'to-server' && View.State === 'done';
    this.Part('show').classList.toggle('d-none', !IsHere || IsAllLost(View));
    this.Root.dataset.kind = Words.Kind;
    this.Root.classList.toggle('is-stalled', View.State !== 'running' && IsBusy);
    this.Root.classList.toggle('is-uncounted', IsBusy && Words.Percent === null);
    const Track = this.Part('track');
    Track.classList.toggle('d-none', Words.Percent === null && !IsBusy);
    Track.ariaValueNow = String(Words.Percent ?? 0);
    this.Part('fill').style.transform = `scaleX(${(Words.Percent ?? 0) / 100})`;
  }
}
