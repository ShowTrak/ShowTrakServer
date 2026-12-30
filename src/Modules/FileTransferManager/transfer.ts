// One file transfer, from what was picked to what came of it (./index).
//
// The client makes the connections, and it is this end that asks for them: for the first
// one, and for another whenever one is lost, until everything is there or nobody has
// come for too long. What is sent and what is kept over a lost connection is the
// business of the shared engine (docs/file-transfer.md in the shared protocol).
import path from 'path';
import type { Duplex } from 'stream';
import type {
  FileConflicts,
  FileTransferDirection,
  FileTransferFailure,
  FileTransferProblem,
  FileTransferPurpose,
  FileTransferStartRequest,
  FileTransferStartResult,
  FileTransferState,
  FileTransferTotals,
  FileTransferView,
  FileTransferWhenDone,
} from '@showtrak/protocol';
import type {
  FileDestination,
  FileManifest,
  FileReceiver,
  FileSender,
  TransferHooks,
  TransferOutcome,
} from '@showtrak/protocol/file-transfer';
import { Manager as SocketValidation } from '../SocketValidation';

const RETRY_MS = 2_000;
/** From being asked to having connected. A token lives as long. */
const CONNECT_MS = 20_000;
/** How long a transfer that never got going, and one that did, wait for a connection. */
const FIRST_PATIENCE_MS = 30_000;
const PATIENCE_MS = 10 * 60_000;
/** What was counted longer ago than this is counted again before it is sent. */
const COUNT_AGAIN_MS = 5_000;
/** At most this often is a window told how far it is. */
const TELL_MS = 200;
/** What the speed is worked out over. */
const SPEED_WINDOW_MS = 3_000;

/** Loaded with the first transfer: a server nobody sends files from never does. */
export const Engine = () =>
  require('@showtrak/protocol/file-transfer') as typeof import('@showtrak/protocol/file-transfer');

const NOTHING: FileTransferTotals = { Files: 0, Folders: 0, Bytes: 0 };

export interface TransferSurroundings {
  /** Ask the client to take part. Null when it is not connected, or does not offer it. */
  Ask(Request: Omit<FileTransferStartRequest, 'Token'>): Promise<FileTransferStartResult> | null;
  /** The client need not come any more. */
  Withdraw(): void;
  /** Tell the client on its main connection that it is over. */
  TellCancelled(): void;
  Changed(View: FileTransferView): void;
  /** It is over. Said once. */
  Ended(): void;
}

export interface TransferSubject {
  TransferID: string;
  UUID: string;
  Purpose: FileTransferPurpose;
  Direction: FileTransferDirection;
}

/** Where the files go on the client. Without it, a temporary folder of their own. */
export interface TransferTarget {
  Folder: string;
  Conflicts: FileConflicts;
}

const BEFORE_SENDING: readonly FileTransferState[] = ['counting', 'ready', 'waiting'];

export class Transfer {
  readonly #Subject: TransferSubject;
  readonly #Around: TransferSurroundings;
  #State: FileTransferState = 'counting';
  #Name: string | null = null;
  #Total = NOTHING;
  #DoneBytes = 0;
  #DoneFiles = 0;
  #Failed = 0;
  #Problems: FileTransferProblem[] = [];
  #End: { Code: FileTransferFailure; Error: string } | null = null;

  readonly #Counting = new AbortController();
  #Manifest: FileManifest | null = null;
  #CountedAt = 0;
  #Sources: string[] = [];
  #WhenDone: FileTransferWhenDone = 'nothing';
  #Target: TransferTarget | null = null;
  #Work: FileSender | FileReceiver | null = null;

  /** Since when it is without a connection that was of any use: how long to go on trying. */
  #LostAt = 0;
  #EverAttached = false;
  #AttachedAt = 0;
  /** Something arrived over the connection there is, or was last. */
  #GotFurther = false;
  /** Counts the times the client was asked, so that a late answer to one is ignored. */
  #Asked = 0;
  #Timer: NodeJS.Timeout | null = null;
  #Teller: NodeJS.Timeout | null = null;
  #ToldAt = 0;
  readonly #Speed: { At: number; Bytes: number }[] = [];

  constructor(Subject: TransferSubject, Around: TransferSurroundings) {
    this.#Subject = Subject;
    this.#Around = Around;
  }

  get UUID(): string {
    return this.#Subject.UUID;
  }

  get Purpose(): FileTransferPurpose {
    return this.#Subject.Purpose;
  }

  get Direction(): FileTransferDirection {
    return this.#Subject.Direction;
  }

  get State(): FileTransferState {
    return this.#State;
  }

  get IsOver(): boolean {
    return this.#State === 'done' || this.#State === 'failed';
  }

  /** It takes up the client: another has to wait. */
  get IsUnderWay(): boolean {
    return !this.IsOver && !BEFORE_SENDING.includes(this.#State);
  }

  View(): FileTransferView {
    return {
      ...this.#Subject,
      State: this.#State,
      Name: this.#Name,
      Total: this.#Total,
      DoneBytes: this.#DoneBytes,
      DoneFiles: this.#DoneFiles,
      BytesPerSecond: this.#State === 'running' ? this.#MeasuredSpeed() : 0,
      Failed: this.#Failed,
      Problems: this.#Problems,
      Code: this.#End?.Code ?? null,
      Error: this.#End?.Error ?? null,
    };
  }

  // --- Before it starts ----------------------------------------------------------------

  /** Find out what is in the files and folders that were picked on this machine. */
  async Count(Paths: string[]): Promise<void> {
    this.#Name = Paths.length === 1 ? path.basename(Paths[0] ?? '') || (Paths[0] ?? '') : null;
    this.#Sources = Paths;
    try {
      this.#Manifest = await this.#Scan();
      if (!this.IsOver) this.#Become('ready');
    } catch (Err) {
      if (!this.IsOver) this.Stop('failed', (Err as Error).message);
    }
  }

  async #Scan(): Promise<FileManifest> {
    const Manifest = await Engine().ScanSources(this.#Sources, { Signal: this.#Counting.signal });
    const { Files, Folders, Bytes, Failed, Problems } = Manifest;
    if (!Files && !Folders) throw new Error(Problems[0]?.Error ?? 'There is nothing to send');
    this.#CountedAt = Date.now();
    this.#Total = { Files, Folders, Bytes };
    this.#Failed = Failed;
    this.#Problems = Problems;
    return Manifest;
  }

  /** What to fetch from the client, and where to put it. */
  Fetch(Sources: string[], Destination: FileDestination): void {
    this.#Name = Sources.length === 1 ? (Sources[0] ?? '').replace(/^.*[\\/](?=.)/, '') : null;
    this.#Sources = Sources;
    const { FileReceiver } = Engine();
    this.#Work = new FileReceiver(Destination, this.#Hooks());
    this.#Become('ready');
  }

  /** It was confirmed, and another one comes first. */
  Wait(WhenDone: FileTransferWhenDone, Target: TransferTarget | null): void {
    this.#WhenDone = WhenDone;
    this.#Target = Target;
    this.#Become('waiting');
  }

  // --- Connecting ------------------------------------------------------------------------

  Begin(): void {
    if (this.#Manifest) {
      const { FileSender } = Engine();
      // Only what is as it was listed is sent, and somebody may have saved a file while
      // the question was open, or while another transfer came first.
      const Counted = Date.now() - this.#CountedAt < COUNT_AGAIN_MS ? this.#Manifest : this.#Scan();
      this.#Work = new FileSender(Counted, this.#Hooks());
      // The engine keeps it for as long as it is needed.
      this.#Manifest = null;
    }
    if (!this.#Work) return;
    this.#LostAt = Date.now();
    this.#Become('connecting');
    this.#Connect();
  }

  /** The client said something new: do not wait to ask it. */
  Nudge(): void {
    if (this.IsUnderWay && this.#Work?.Attached === false) this.#Connect();
  }

  #Connect(): void {
    if (this.IsOver || !this.#Work || this.#Work.Attached) return;
    const Patience = this.#EverAttached ? PATIENCE_MS : FIRST_PATIENCE_MS;
    if (Date.now() - this.#LostAt > Patience) {
      this.Stop('lost', 'The client did not connect');
      return;
    }
    const { TransferID, Purpose, Direction } = this.#Subject;
    const Asked = (this.#Asked += 1);
    const Answer = this.#Around.Ask({
      TransferID,
      Purpose,
      Direction,
      ...(Direction === 'to-client'
        ? { WhenDone: this.#WhenDone, ...this.#Target }
        : { Sources: this.#Sources }),
      ...(this.#EverAttached ? { Resume: true } : {}),
    });
    if (!Answer) {
      this.#ConnectIn(RETRY_MS);
      return;
    }
    // Should the client agree, and never come.
    this.#ConnectIn(CONNECT_MS);
    void Answer.then((Result) => {
      if (this.IsOver || this.#Asked !== Asked || Result.Ok) return;
      if (Result.Final) this.Stop('refused', Result.Error);
      else this.#ConnectIn(RETRY_MS);
    });
  }

  #ConnectIn(Ms: number): void {
    if (this.#Timer) clearTimeout(this.#Timer);
    this.#Timer = setTimeout(() => this.#Connect(), Ms);
    this.#Timer.unref();
  }

  /** The client has connected, with a token that was for this. */
  Attach(Stream: Duplex): void {
    if (this.IsOver || !this.#Work) {
      Stream.destroy();
      return;
    }
    if (this.#Timer) clearTimeout(this.#Timer);
    this.#Timer = null;
    this.#EverAttached = true;
    this.#AttachedAt = Date.now();
    this.#GotFurther = false;
    this.#Work.Attach(Stream);
  }

  #Hooks(): TransferHooks {
    return {
      OnOffer: (Totals) => {
        this.#Total = { ...Totals };
        this.#Tell();
      },
      OnProgress: (Bytes, Files) => {
        if (this.IsOver) return;
        if (Bytes > this.#DoneBytes || Files > this.#DoneFiles) this.#GotFurther = true;
        this.#DoneBytes = Math.min(Math.max(Bytes, this.#DoneBytes), this.#Total.Bytes);
        this.#DoneFiles = Math.min(Math.max(Files, this.#DoneFiles), this.#Total.Files);
        this.#NoteSpeed();
        if (this.#State !== 'running') this.#Become('running');
        else this.#Tell();
      },
      OnDetached: () => {
        const Now = Date.now();
        // Only the time without one counts against a connection that brought nothing.
        this.#LostAt = this.#GotFurther ? Now : this.#LostAt + (Now - this.#AttachedAt);
        this.#Speed.length = 0;
        this.#Become('resuming');
        if (this.#GotFurther) this.#Connect();
        else this.#ConnectIn(RETRY_MS);
      },
      OnEnd: (Outcome) => this.#Finish(Outcome),
    };
  }

  // --- The end ---------------------------------------------------------------------------

  /** End it, wherever it is. What arrived of it goes. */
  Stop(Code: FileTransferFailure, Error: string): void {
    if (this.IsOver) return;
    this.#Counting.abort();
    const WasUnderWay = this.IsUnderWay;
    if (WasUnderWay && this.#Work) {
      // Over the stream when there is one, and in case there is none.
      this.#Work.Stop(Code, Error);
      this.#Around.TellCancelled();
    }
    this.#Finish({ Ok: false, Code, Error });
  }

  #Finish(Outcome: TransferOutcome): void {
    if (this.IsOver) return;
    if (this.#Timer) clearTimeout(this.#Timer);
    this.#Around.Withdraw();
    if (Outcome.Ok) {
      // Both are the client's word, when it was the client that received.
      const Result = SocketValidation.FileTransferResult(Outcome.Result);
      this.#Failed = Result.Failed;
      this.#Problems = Result.Problems;
      // What arrived, which is not all of it when something went wrong with a file.
      this.#DoneBytes = Math.min(Result.Bytes, this.#Total.Bytes);
      this.#DoneFiles = Math.min(Result.Files, this.#Total.Files);
      this.#Become('done');
    } else {
      this.#End = SocketValidation.FileTransferEnd(Outcome.Code, Outcome.Error);
      this.#Become('failed');
    }
    this.#Work = null;
    this.#Manifest = null;
    this.#Around.Ended();
  }

  // --- Telling ---------------------------------------------------------------------------

  #Become(State: FileTransferState): void {
    this.#State = State;
    this.#TellNow();
  }

  #TellNow(): void {
    if (this.#Teller) clearTimeout(this.#Teller);
    this.#Teller = null;
    this.#ToldAt = Date.now();
    this.#Around.Changed(this.View());
  }

  #Tell(): void {
    if (this.#Teller) return;
    const Rest = this.#ToldAt + TELL_MS - Date.now();
    if (Rest <= 0) this.#TellNow();
    else this.#Teller = setTimeout(() => this.#TellNow(), Rest);
  }

  #NoteSpeed(): void {
    const Now = Date.now();
    this.#Speed.push({ At: Now, Bytes: this.#DoneBytes });
    while ((this.#Speed[1]?.At ?? Now) < Now - SPEED_WINDOW_MS) this.#Speed.shift();
  }

  #MeasuredSpeed(): number {
    const First = this.#Speed[0];
    const Last = this.#Speed.at(-1);
    if (!First || !Last) return 0;
    const Ms = Math.max(Date.now(), Last.At) - First.At;
    // Too short a time says nothing yet.
    return Ms < 400 ? 0 : Math.round(((Last.Bytes - First.Bytes) * 1000) / Ms);
  }
}
