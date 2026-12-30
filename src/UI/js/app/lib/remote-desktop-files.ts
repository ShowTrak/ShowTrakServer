// Remote Desktop: files and folders dropped on the viewer are sent to the client it
// shows. What was dropped is counted, a card asks whether to send it, and a bar along
// the bottom says how far it is.
//
// The bar shows any transfer with this client, whichever window it was started in: it
// belongs to the server, not to the viewer, and goes on when that is closed.
import type { FileTransferView } from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import {
  DescribeTimeLeft,
  DescribeTransfer,
  FormatFileSize,
} from '../../../../common/file-transfer';
import type { RemoteDesktopClient } from './remote-desktop-model';
import { LabelIcons } from './remote-desktop-popover';

const SHOW_DONE_MS = 6000;

const DROP_HTML = `
  <div class="remote-desktop-drop d-none" data-rdf="drop" aria-hidden="true">
    <i class="bi bi-box-arrow-in-down"></i>
    <span data-rdf="drop-text"></span>
  </div>
  <div class="remote-desktop-send d-none" data-rdf="card" role="dialog" aria-label="Send files">
    <div class="remote-desktop-send-title" data-rdf="title"></div>
    <div class="remote-desktop-send-detail" data-rdf="detail" role="status"></div>
    <div class="remote-desktop-send-buttons">
      <button type="button" class="btn btn-sm btn-light" data-rdf="no">Cancel</button>
      <button type="button" class="btn btn-sm btn-success" data-rdf="yes">Send</button>
    </div>
  </div>`;

const BAR_HTML = `
  <div class="remote-desktop-transfer-line">
    <span class="remote-desktop-transfer-name" data-rdf="name"></span>
    <span class="remote-desktop-transfer-state" data-rdf="state" role="status"></span>
    <button type="button" class="btn btn-sm btn-light remote-desktop-icon" data-rdf="stop"><i class="bi bi-x-lg" aria-hidden="true"></i></button>
  </div>
  <div class="remote-desktop-transfer-track" data-rdf="track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="Files sent">
    <div data-rdf="fill"></div>
  </div>`;

const IsEnded = (View: FileTransferView) => View.State === 'done' || View.State === 'failed';
/** Until it is confirmed it is the card's, or that of another window. */
const IsUnconfirmed = ({ State }: FileTransferView) => State === 'counting' || State === 'ready';
const IsUnderWay = (View: FileTransferView) =>
  ['connecting', 'running', 'resuming'].includes(View.State);

/** The one the bar is about: what is being sent, what will be, or what came of it. */
export function PickTransfer(Views: FileTransferView[]): FileTransferView | null {
  return (
    Views.find(IsUnderWay) ??
    Views.find(({ State }) => State === 'waiting') ??
    Views.filter(IsEnded).at(-1) ??
    null
  );
}

export interface TransferWords {
  Name: string;
  State: string;
  /** Whole percent, or null where there is nothing to measure. */
  Percent: number | null;
  Kind: 'busy' | 'done' | 'problem';
}

function DescribeEnd(View: FileTransferView): TransferWords {
  const What = DescribeTransfer(View);
  if (View.State === 'failed') {
    const State = View.Error ?? 'The transfer failed';
    return { Name: `${What} not sent`, State, Percent: null, Kind: 'problem' };
  }
  if (!View.Failed) return { Name: `Sent ${What}`, State: '', Percent: 100, Kind: 'done' };
  const First = View.Problems[0];
  // Links and folders can go wrong too, with every file there.
  if (View.Total.Files ? !View.DoneFiles : View.Failed >= View.Total.Folders) {
    return { Name: `${What} not sent`, State: First?.Error ?? '', Percent: null, Kind: 'problem' };
  }
  return {
    Name: `Sent ${What}, except ${View.Failed}`,
    State: First ? `${First.Path}: ${First.Error}` : '',
    Percent: null,
    Kind: 'problem',
  };
}

/** What the bar says of a transfer, with so many more waiting behind it. */
export function DescribeProgress(View: FileTransferView, Waiting: number): TransferWords {
  if (IsEnded(View)) return DescribeEnd(View);
  const { Total, DoneBytes, DoneFiles, BytesPerSecond } = View;
  const More = Waiting ? `, ${Waiting} more waiting` : '';
  const Words: TransferWords = {
    Name: `Sending ${DescribeTransfer(View)}${More}`,
    State: 'Connecting...',
    // Empty files are something to send too.
    Percent: Math.floor(
      Total.Bytes ? (DoneBytes / Total.Bytes) * 100 : (DoneFiles / (Total.Files || 1)) * 100
    ),
    Kind: 'busy',
  };
  if (View.State === 'resuming') Words.State = 'Connection lost. Trying again...';
  if (View.State !== 'running') return Words;
  Words.State = [
    `${FormatFileSize(DoneBytes)} of ${FormatFileSize(Total.Bytes)}`,
    BytesPerSecond ? `${FormatFileSize(BytesPerSecond)}/s` : null,
    DescribeTimeLeft(Total.Bytes - DoneBytes, BytesPerSecond),
  ]
    .filter(Boolean)
    .join(' - ');
  return Words;
}

/** The size and what else there is to know before sending it. */
export function DescribeOffer({ Total, Failed }: FileTransferView): string {
  const Files = `${Total.Files.toLocaleString('en')} file${Total.Files === 1 ? '' : 's'}`;
  return [
    Total.Folders ? Files : null,
    FormatFileSize(Total.Bytes),
    Failed ? `${Failed} cannot be read` : null,
  ]
    .filter(Boolean)
    .join(', ');
}

export class RemoteDesktopFiles {
  private readonly Parts = new Map<string, HTMLElement>();
  private readonly Bar: HTMLElement;
  private Client: RemoteDesktopClient | null = null;
  private readonly Views = new Map<string, FileTransferView>();
  /** Those that were confirmed: what came of any other is not the bar's to say. */
  private readonly Confirmed = new Set<string>();
  /** What the card asks about. */
  private Asking: string | null = null;
  private readonly HideTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly Root: HTMLElement,
    Popover: HTMLElement,
    private readonly Hooks: { Say(Text: string): void; OnClosed(): void },
    private readonly signal: AbortSignal
  ) {
    this.Bar = document.createElement('div');
    this.Bar.className = 'remote-desktop-transfer d-none';
    this.Bar.innerHTML = BAR_HTML;
    this.Part('stage-end').after(this.Bar);
    Root.insertAdjacentHTML('beforeend', DROP_HTML);
    for (const Element of Root.querySelectorAll<HTMLElement>('[data-rdf]')) {
      this.Parts.set(Element.dataset.rdf ?? '', Element);
    }
    LabelIcons(this.Bar, Popover, signal);
    this.WireDrop();
    this.WireButtons();
    signal.addEventListener(
      'abort',
      window.API.OnFileTransferChanged((View) => this.Hear(View))
    );
    signal.addEventListener('abort', () => {
      for (const Timer of this.HideTimers) clearTimeout(Timer);
      if (this.Asking) void window.API.CancelFileTransfer(this.Asking);
    });
  }

  private Part(Name: string): HTMLElement {
    // The bar floats over the picture, beside it and not in it: what is clicked in there
    // is clicked on the client.
    if (Name === 'stage-end') return this.Root.querySelector<HTMLElement>('[data-rd="stage"]')!;
    return this.Parts.get(Name)!;
  }

  SetClient(Client: RemoteDesktopClient): void {
    const Another = this.Client?.UUID !== Client.UUID;
    this.Client = Client;
    if (!Another) return;
    this.Close();
    this.Views.clear();
    this.Confirmed.clear();
    this.Draw();
    window.API.GetFileTransfers(Client.UUID)
      .then((Views) => {
        for (const View of Views) {
          this.Confirmed.add(View.TransferID);
          if (!this.Views.has(View.TransferID)) this.Hear(View);
        }
        this.Draw();
      })
      .catch((Err: unknown) => HandleNonFatalError('RemoteDesktop:Files', Err));
  }

  private get Name(): string {
    return this.Client?.Nickname || this.Client?.Hostname || 'this client';
  }

  // --- Dropping ----------------------------------------------------------------------

  private WireDrop(): void {
    const { Root, signal } = this;
    const HasFiles = (Event: DragEvent) => !!Event.dataTransfer?.types.includes('Files');
    const Show = (Is: boolean) => this.Part('drop').classList.toggle('d-none', !Is);
    for (const Type of ['dragenter', 'dragover'] as const) {
      Root.addEventListener(
        Type,
        (Event) => {
          if (!HasFiles(Event) || !Event.dataTransfer) return;
          Event.preventDefault();
          Event.stopPropagation();
          Event.dataTransfer.dropEffect = 'copy';
          this.Part('drop-text').textContent = `Send to ${this.Name}`;
          Show(true);
        },
        { signal }
      );
    }
    Root.addEventListener(
      'dragleave',
      (Event) => {
        if (!Root.contains(Event.relatedTarget as Node | null)) Show(false);
      },
      { signal }
    );
    Root.addEventListener(
      'drop',
      (Event) => {
        if (!HasFiles(Event)) return;
        Event.preventDefault();
        Event.stopPropagation();
        Show(false);
        const Paths = [...(Event.dataTransfer?.files ?? [])]
          .map((File) => window.API.PathOfDroppedFile(File))
          .filter(Boolean);
        this.Prepare(Paths).catch((Err: unknown) =>
          HandleNonFatalError('RemoteDesktop:Files', Err)
        );
      },
      { signal }
    );
  }

  /** Have it counted, and ask. */
  private async Prepare(Paths: string[]): Promise<void> {
    const { Client } = this;
    if (!Client) return;
    // A picture dragged out of a web page, say.
    if (!Paths.length) return this.Hooks.Say('Only files and folders can be sent.');
    this.Close();
    const [Err, View] = await window.API.PrepareFileTransfer(Client.UUID, 'remote-desktop', Paths);
    if (Err || !View) return this.Hooks.Say(Err || 'The files could not be sent.');
    if (this.signal.aborted || this.Client?.UUID !== Client.UUID) {
      void window.API.CancelFileTransfer(View.TransferID);
      return;
    }
    // Another one, dropped while this was on its way.
    this.Close();
    this.Asking = View.TransferID;
    // It may have been counted by now, and said so.
    this.DrawCard(this.Views.get(View.TransferID) ?? View);
  }

  // --- Asking --------------------------------------------------------------------------

  private WireButtons(): void {
    const { signal } = this;
    this.Part('no').addEventListener('click', () => this.Dismiss(), { signal });
    this.Part('yes').addEventListener('click', () => void this.Send(), { signal });
    this.Part('card').addEventListener(
      'keydown',
      (Event) => {
        // For the card, and not for the dialog or the full screen behind it.
        Event.stopPropagation();
        if (Event.key !== 'Escape') return;
        Event.preventDefault();
        this.Dismiss();
      },
      { signal }
    );
    this.Part('stop').addEventListener(
      'click',
      () => {
        const Shown = this.Shown();
        if (!Shown) return;
        if (IsEnded(Shown)) this.Forget(Shown.TransferID);
        else void window.API.CancelFileTransfer(Shown.TransferID);
      },
      { signal }
    );
  }

  private DrawCard(View: FileTransferView): void {
    if (View.State === 'failed') {
      this.Close();
      this.Hooks.Say(View.Error ?? 'The files could not be sent.');
      return;
    }
    const Yes = this.Part('yes') as HTMLButtonElement;
    const Counting = View.State === 'counting';
    const What = Counting && !View.Name ? 'files' : DescribeTransfer(View);
    this.Part('title').textContent = `Send ${What} to ${this.Name}?`;
    this.Part('detail').textContent = Counting ? 'Counting...' : DescribeOffer(View);
    Yes.disabled = Counting;
    this.Part('card').classList.remove('d-none');
    if (!this.Part('card').contains(document.activeElement) || !Counting) {
      (Counting ? this.Part('no') : Yes).focus({ preventScroll: true });
    }
  }

  private async Send(): Promise<void> {
    const { Asking } = this;
    if (!Asking) return;
    this.Asking = null;
    this.Close();
    this.Hooks.OnClosed();
    const [Err] = await window.API.StartFileTransfer(Asking, 'reveal');
    if (Err) this.Hooks.Say(Err);
  }

  private Dismiss(): void {
    this.Close();
    this.Hooks.OnClosed();
  }

  /** The card goes, and what it asked about with it. */
  private Close(): void {
    this.Part('card').classList.add('d-none');
    if (this.Asking) void window.API.CancelFileTransfer(this.Asking);
    this.Asking = null;
  }

  // --- The bar -------------------------------------------------------------------------

  private Hear(View: FileTransferView): void {
    if (View.UUID !== this.Client?.UUID) return;
    const Before = this.Views.get(View.TransferID)?.State;
    this.Views.set(View.TransferID, View);
    if (!IsUnconfirmed(View) && !IsEnded(View)) this.Confirmed.add(View.TransferID);
    if (View.TransferID === this.Asking) this.DrawCard(View);
    // Cancelled by somebody who knows that they did.
    if (View.Code === 'cancelled') {
      this.Views.delete(View.TransferID);
    } else if (View.State === 'done' && Before !== 'done' && !View.Failed) {
      const Timer = setTimeout(() => {
        this.HideTimers.delete(Timer);
        this.Forget(View.TransferID);
      }, SHOW_DONE_MS);
      this.HideTimers.add(Timer);
    }
    this.Draw();
  }

  private Forget(TransferID: string): void {
    this.Views.delete(TransferID);
    this.Draw();
  }

  private Shown(): FileTransferView | null {
    return PickTransfer(
      [...this.Views.values()].filter(({ TransferID }) => this.Confirmed.has(TransferID))
    );
  }

  private Draw(): void {
    const View = this.Shown();
    this.Bar.classList.toggle('d-none', !View);
    if (!View) return;
    const Waiting = [...this.Views.values()].filter(
      ({ State, TransferID }) => State === 'waiting' && TransferID !== View.TransferID
    ).length;
    const Words = DescribeProgress(View, Waiting);
    this.Part('name').textContent = Words.Name;
    this.Part('state').textContent = Words.State;
    this.Part('state').title = View.Problems.map(({ Path, Error }) => `${Path}: ${Error}`).join(
      '\n'
    );
    this.Part('stop').ariaLabel = Words.Kind === 'busy' ? 'Cancel' : 'Close';
    this.Bar.dataset.kind = Words.Kind;
    this.Bar.classList.toggle('is-stalled', View.State !== 'running' && Words.Kind === 'busy');
    const Track = this.Part('track');
    Track.classList.toggle('d-none', Words.Percent === null);
    Track.ariaValueNow = String(Words.Percent ?? 0);
    this.Part('fill').style.transform = `scaleX(${(Words.Percent ?? 0) / 100})`;
  }
}
