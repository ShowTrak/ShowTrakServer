// What goes on with the files of the clients: what is sent, fetched and carried between
// them, and what is copied, moved or deleted there. One list for the whole page, so that
// what is closed or cancelled in one place is so in every other: the bar of Remote Desktop
// and of the Files tab (./transfer-bar), and the cards in the corner of the main window
// (../activity-float).
//
// All of it belongs to the server, not to the window, and goes on when that is closed.
import type { FileJobView, FileTransferView } from '@showtrak/protocol';
import { HandleNonFatalError } from '@showtrak/protocol/ui/errors';

const SHOW_DONE_MS = 6000;
/** What is done sooner than this needs no word: the list of files shows it. */
const SHOW_JOB_AFTER_MS = 500;

export type Activity = FileTransferView | FileJobView;

export const IsJob = (View: Activity): View is FileJobView => 'JobID' in View;
export const IDOf = (View: Activity): string => (IsJob(View) ? View.JobID : View.TransferID);
export const IsEnded = (View: Activity): boolean =>
  View.State === 'done' || View.State === 'failed';
/** Until it is confirmed it is the card's of Remote Desktop, or that of another window. */
const IsUnconfirmed = ({ State }: Activity) => State === 'counting' || State === 'ready';
const IsCancelled = (View: Activity): boolean =>
  IsJob(View) ? View.Cancelled === true : View.Code === 'cancelled';

/** Whether it is about this client: for one between two, either of them. */
export const Involves = (View: Activity, UUID: string | null): boolean =>
  View.UUID === UUID || (!IsJob(View) && View.Between?.From.UUID === UUID);

/** Told of one that changed, or of null when one is no longer to be shown. */
export type ActivityListener = (View: Activity | null) => void;

class ActivityList {
  private readonly Views = new Map<string, Activity>();
  /** Those that were confirmed: what came of any other is nobody else's to say. */
  private readonly Confirmed = new Set<string>();
  /** Jobs that may be over before anybody needs to know. */
  private readonly Young = new Set<string>();
  private readonly Timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly Listeners = new Set<ActivityListener>();
  private readonly Unsubscribe: (() => void)[];
  private IsClosed = false;

  constructor() {
    this.Unsubscribe = [
      window.API.OnFileTransferChanged((View) => this.Hear(View)),
      window.API.OnFileJobChanged((View) => this.Hear(View)),
    ];
    Promise.all([window.API.GetFileTransfers(), window.API.GetFileJobs()])
      .then((Lists) => {
        if (this.IsClosed) return;
        for (const View of Lists.flat()) {
          this.Confirmed.add(IDOf(View));
          if (!this.Views.has(IDOf(View))) this.Hear(View);
        }
      })
      .catch((Err: unknown) => HandleNonFatalError('Files:Activities', Err));
  }

  /** What was last heard of a transfer or a job. */
  Get(ID: string): Activity | null {
    return this.Views.get(ID) ?? null;
  }

  /** Those there is something to say of, in the order they were started. */
  get Shown(): Activity[] {
    return [...this.Views.values()].filter(
      (View) => this.Confirmed.has(IDOf(View)) && !this.Young.has(IDOf(View))
    );
  }

  Listen(Listener: ActivityListener): () => void {
    this.Listeners.add(Listener);
    return () => {
      this.Listeners.delete(Listener);
      if (!this.Listeners.size) this.Close();
    };
  }

  /** Cancel what goes on, or have seen what came of it. */
  Stop(View: Activity): void {
    if (IsEnded(View)) this.Forget(IDOf(View));
    else if (IsJob(View)) void window.API.CancelFileJob(View.JobID);
    else void window.API.CancelFileTransfer(View.TransferID);
  }

  /** Show what was downloaded, where it is. */
  ShowDownload(View: Activity): void {
    if (IsJob(View)) return;
    void window.API.ShowDownload(View.TransferID);
    this.Forget(View.TransferID);
  }

  private Tell(View: Activity | null): void {
    for (const Listener of [...this.Listeners]) Listener(View);
  }

  private After(Ms: number, Then: () => void): void {
    const Timer = setTimeout(() => {
      this.Timers.delete(Timer);
      Then();
    }, Ms);
    this.Timers.add(Timer);
  }

  private Hear(View: Activity): void {
    const ID = IDOf(View);
    const Before = this.Views.get(ID)?.State;
    this.Views.set(ID, View);
    if (IsJob(View) && !IsEnded(View) && !Before) {
      this.Young.add(ID);
      this.After(SHOW_JOB_AFTER_MS, () => {
        if (this.Young.delete(ID)) this.Tell(null);
      });
    }
    if (IsJob(View) || (!IsUnconfirmed(View) && !IsEnded(View))) this.Confirmed.add(ID);
    const IsFine = View.State === 'done' && !View.Failed;
    // Cancelled by somebody who knows that they did, or done before it was worth a word.
    if (IsCancelled(View) || (IsFine && IsJob(View) && (!Before || this.Young.has(ID)))) {
      this.Views.delete(ID);
    } else if (IsFine && Before !== 'done') {
      this.After(SHOW_DONE_MS, () => this.Forget(ID));
    }
    if (IsEnded(View)) this.Young.delete(ID);
    this.Tell(View);
  }

  private Forget(ID: string): void {
    this.Views.delete(ID);
    this.Tell(null);
  }

  private Close(): void {
    this.IsClosed = true;
    for (const Each of this.Unsubscribe) Each();
    for (const Timer of this.Timers) clearTimeout(Timer);
    if (Current === this) Current = null;
  }
}

export type { ActivityList };

let Current: ActivityList | null = null;

/** The page's list. It is there for as long as somebody listens to it. */
export function PageActivities(): ActivityList {
  return (Current ??= new ActivityList());
}
