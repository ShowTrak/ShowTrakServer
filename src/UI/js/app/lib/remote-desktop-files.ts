// Remote Desktop: files and folders dropped on the viewer are sent to the client it
// shows. What was dropped is counted, a card asks whether to send it, and a bar along
// the bottom says how far it is (./transfer-bar).
import type { FileTransferView } from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';
import { DescribeTransfer, FormatFileSize } from '../../../../common/file-transfer';
import type { RemoteDesktopClient } from './remote-desktop-model';
import { IsJob } from './activities';
import { TransferBar } from './transfer-bar';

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
  private readonly Bar: TransferBar;
  private Client: RemoteDesktopClient | null = null;
  /** What the card asks about. */
  private Asking: string | null = null;

  constructor(
    private readonly Root: HTMLElement,
    Popover: HTMLElement,
    private readonly Hooks: { Say(Text: string): void; OnClosed(): void },
    private readonly signal: AbortSignal
  ) {
    Root.insertAdjacentHTML('beforeend', DROP_HTML);
    for (const Element of Root.querySelectorAll<HTMLElement>('[data-rdf]')) {
      this.Parts.set(Element.dataset.rdf ?? '', Element);
    }
    // It floats over the picture, beside it and not in it: what is clicked in there is
    // clicked on the client.
    this.Bar = new TransferBar(
      Root.querySelector<HTMLElement>('[data-rd="stage"]')!,
      Popover,
      {
        OnChange: (View) => {
          if (!IsJob(View) && View.TransferID === this.Asking) this.DrawCard(View);
        },
      },
      signal
    );
    this.WireDrop();
    this.WireButtons();
    signal.addEventListener('abort', () => {
      if (this.Asking) void window.API.CancelFileTransfer(this.Asking);
    });
  }

  private Part(Name: string): HTMLElement {
    return this.Parts.get(Name)!;
  }

  SetClient(Client: RemoteDesktopClient): void {
    const Another = this.Client?.UUID !== Client.UUID;
    this.Client = Client;
    if (!Another) return;
    this.Close();
    this.Bar.SetClient(Client.UUID);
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
    this.DrawCard((this.Bar.Get(View.TransferID) as FileTransferView | null) ?? View);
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
}
