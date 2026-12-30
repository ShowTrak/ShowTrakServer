// FileTransferManager
// The server half of file transfers: files and folders streamed to a client or fetched
// from one, on a connection of their own (Client 3.32.1+; docs/file-transfer.md in the
// shared protocol, which also has the code both ends run).
//
// Nothing here knows what a transfer is for. A feature that wants files moved adds its
// purpose (./purposes), and says when it may be used; the client decides for itself as
// well. Then:
//
//   Prepare   look at what was picked: how many files, how much
//   Start     send it, after the transfers with that client that came before
//   Send      both at once, into a folder there
//   Fetch     the other way round
//   Carry     from one client into a folder of another. This server passes it on, and
//             keeps nothing of it
//   Cancel    at any point
//
// Whoever wants to show them says so with Watch, for one client, and is told of every
// change. A transfer belongs to no window: it goes on when the one it was started in is
// closed. It ends with the show, with its client, and with the server.
import { randomUUID } from 'crypto';
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import type {
  FileJobRequest,
  FileJobStartResult,
  FileReply,
  FileRequest,
  FileTransferAvailability,
  FileTransferDirection,
  FileTransferPurpose,
  FileTransferStartRequest,
  FileTransferStartResult,
  FileTransferView,
  FileTransferWhenDone,
  Result,
} from '@showtrak/protocol';
import type { FileDestination } from '@showtrak/protocol/file-transfer';

import { CurrentAuditSource } from '../AuditLog/source';
import { ClientDisplayName } from '../AuditLog/status';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ClientManager } from '../ClientManager';
import type { Client } from '../ClientManager/client';
import { CreateLogger } from '../Logger';
import { CreateTokenStore } from '../SecureTransport/stream-tokens';
import { Manager as SocketValidation } from '../SocketValidation';
import { Fail, Ok } from '../Utils';
import { RecordEnded, RecordStarted } from './audit';
import { Transfer, type TransferSide, type TransferTarget } from './transfer';

const Logger = CreateLogger('FileTransfer');

const ANSWER_MS = 10_000;
/** How long one that ended can still be seen, and one that was prepared be started. */
const KEEP_ENDED_MS = 60_000;
const KEEP_PREPARED_MS = 10 * 60_000;
const MAX_PER_CLIENT = 20;

/** The part of a client's socket this module uses. */
export interface FileTransferSocket {
  UUID: string;
  connected: boolean;
  /** Encrypted, with the key on record for this client. */
  Proven: boolean;
  Blocked: boolean;
  emit(event: 'FileTransferCancel' | 'FileJobCancel', ID: string): unknown;
  timeout(ms: number): {
    emit(
      event: 'FileTransferStart',
      Request: FileTransferStartRequest,
      Callback: (Err: Error | null, Result: FileTransferStartResult) => void
    ): unknown;
    // Those of ../FilesManager, which has no connection of its own.
    emit(
      event: 'FileRequest',
      Request: FileRequest,
      Callback: (Err: Error | null, Reply: FileReply) => void
    ): unknown;
    emit(
      event: 'FileJobStart',
      Request: FileJobRequest,
      Callback: (Err: Error | null, Result: FileJobStartResult) => void
    ): unknown;
  };
}

export interface Purpose {
  /** Why it cannot be used with this client now, or null when it can. */
  Block(Client: Client): Promise<string | null>;
  /** What the audit log says it was done with. */
  Label: string;
}

export interface CarryRequest {
  /** The client the files are on, and the one that is to have them. */
  From: string;
  To: string;
  Purpose: FileTransferPurpose;
  /** Absolute paths on the first. */
  Paths: string[];
  /** Said with it. What becomes of the originals is up to whoever starts it. */
  Move: boolean;
}

export type TransferSink = (View: FileTransferView) => void;

const Purposes = new Map<FileTransferPurpose, Purpose>();
/** What each client's proven connection last said it takes part in. */
const Offers = new Map<
  string,
  { Socket: FileTransferSocket; Availability: FileTransferAvailability }
>();
/** In the order they were made. */
const Transfers = new Map<string, Entry>();
const Watchers = new Map<string, { UUIDs: Set<string>; Sink: TransferSink }>();
const Tokens = CreateTokenStore();

interface Entry {
  Work: Transfer;
  ClientName: string;
  AuditSource: string | null;
  Label: string;
  /** Its start is in the audit log: only then is its end. */
  Recorded: Promise<void> | null;
  Timer: NodeJS.Timeout | null;
  /** Whoever started it wants to know what came of it. */
  Then: TransferSink | null;
}

function Tell(View: FileTransferView): void {
  for (const [Owner, { UUIDs, Sink }] of Watchers) {
    if (!UUIDs.has(View.UUID) && !UUIDs.has(View.Between?.From.UUID ?? '')) continue;
    try {
      Sink(View);
    } catch {
      // The window has gone without having said so.
      Watchers.delete(Owner);
    }
  }
}

const OfferedTo = (
  UUID: string,
  Purpose: FileTransferPurpose,
  Direction: FileTransferDirection
) => {
  const Offer = Offers.get(UUID);
  if (!Offer?.Socket.connected || Offer.Socket.Blocked) return null;
  const Takes = Offer.Availability.Offers.some(
    (Offered) => Offered.Purpose === Purpose && Offered.Directions.includes(Direction)
  );
  return Takes ? Offer.Socket : null;
};

async function Reach(
  UUID: string,
  PurposeName: FileTransferPurpose,
  Direction: FileTransferDirection
): Promise<Result<{ Client: Client; Purpose: Purpose }>> {
  const Purpose = Purposes.get(PurposeName);
  if (!Purpose) return Fail('Files cannot be sent for that.');
  const [Err, Client] = await ClientManager.Get(UUID);
  if (Err || !Client) return Fail(Err || 'Client not found.');
  const Blocked = await Purpose.Block(Client);
  if (Blocked) return Fail(Blocked);
  const Offer = Offers.get(UUID);
  if (!Offer) return Fail('Update ShowTrak Client on this machine to send files to it.');
  if (Offer.Availability.Disabled) return Fail('File Management is disabled on this client.');
  if (!OfferedTo(UUID, PurposeName, Direction)) return Fail('This client does not take files.');
  return Ok({ Client, Purpose });
}

/** A transfer between two clients has a token for each: this is what one is for. */
const TokenFor = (TransferID: string, Direction: FileTransferDirection) =>
  `${TransferID} ${Direction}`;

function Ask(
  { UUID }: TransferSide,
  Request: Omit<FileTransferStartRequest, 'Token'>
): Promise<FileTransferStartResult> | null {
  const Socket = OfferedTo(UUID, Request.Purpose, Request.Direction);
  if (!Socket) return null;
  const Token = Tokens.Issue(TokenFor(Request.TransferID, Request.Direction));
  return new Promise((Resolve) => {
    Socket.timeout(ANSWER_MS).emit('FileTransferStart', { ...Request, Token }, (Err, Said) =>
      Resolve(
        Err
          ? { Ok: false, Error: 'The client did not answer in time.' }
          : SocketValidation.FileTransferStartResult(Said)
      )
    );
  });
}

function Add(
  UUID: string,
  Purpose: FileTransferPurpose,
  Direction: FileTransferDirection,
  { Client, Purpose: { Label } }: { Client: Client; Purpose: Purpose },
  Between?: FileTransferView['Between']
): Result<Entry> {
  const Theirs = [...Transfers.values()].filter(({ Work }) => Work.Involves(UUID) && !Work.IsOver);
  if (Theirs.length >= MAX_PER_CLIENT) return Fail('Too many transfers with this client.');
  const TransferID = `f${randomUUID().replace(/-/g, '')}`;
  const Work: Transfer = new Transfer(
    { TransferID, UUID, Purpose, Direction, ...(Between ? { Between } : {}) },
    {
      IsThere: (Side) => OfferedTo(Side.UUID, Purpose, Side.Direction) !== null,
      Ask,
      Withdraw: () => {
        for (const Side of Work.Sides) Tokens.Revoke(TokenFor(TransferID, Side.Direction));
      },
      TellCancelled: () => {
        for (const Side of Work.Sides) {
          const Socket = Offers.get(Side.UUID)?.Socket;
          if (Socket?.connected) Socket.emit('FileTransferCancel', TransferID);
        }
      },
      Changed: Tell,
      Ended: () => Ended(TransferID),
    }
  );
  const Made: Entry = {
    Work,
    ClientName: ClientDisplayName(Client),
    AuditSource: CurrentAuditSource(),
    Label,
    Recorded: null,
    Timer: null,
    Then: null,
  };
  Transfers.set(TransferID, Made);
  ForgetIn(TransferID, KEEP_PREPARED_MS);
  return Ok(Made);
}

function ForgetIn(TransferID: string, Ms: number): void {
  const Entry = Transfers.get(TransferID);
  if (!Entry) return;
  if (Entry.Timer) clearTimeout(Entry.Timer);
  Entry.Timer = setTimeout(() => {
    Entry.Work.Stop('cancelled', 'It was not started');
    Transfers.delete(TransferID);
  }, Ms);
  Entry.Timer.unref();
}

function Ended(TransferID: string): void {
  const Entry = Transfers.get(TransferID);
  if (!Entry) return;
  const View = Entry.Work.View();
  if (Entry.Recorded) {
    Logger.log(
      `File transfer with ${View.UUID} ended: ${View.Error ?? `${View.Total.Files} files, ${View.Failed} failed`}`
    );
    Entry.Recorded = Entry.Recorded.then(() => RecordEnded(Entry, View));
  }
  ForgetIn(TransferID, KEEP_ENDED_MS);
  RunNext(Entry.Work);
  Entry.Then?.(View);
}

/**
 * One at a time with each client: two at once would only take turns on its disk. One
 * between two clients has to be the next with both.
 */
function RunNext({ Sides }: Transfer): void {
  const All = [...Transfers.values()].map(({ Work }) => Work);
  const IsNext = (Work: Transfer) =>
    Work.Sides.every(({ UUID }) => {
      const Theirs = All.filter((Each) => Each.Involves(UUID));
      if (Theirs.some((Each) => Each.IsUnderWay)) return false;
      return Theirs.find((Each) => Each.State === 'waiting') === Work;
    });
  for (const { UUID } of Sides) {
    const Next = All.find((Work) => Work.State === 'waiting' && Work.Involves(UUID));
    if (Next && IsNext(Next)) Next.Begin();
  }
}

function Confirm(
  Entry: Entry,
  WhenDone: FileTransferWhenDone,
  Target: TransferTarget | null = null
): void {
  if (Entry.Timer) clearTimeout(Entry.Timer);
  Entry.Timer = null;
  const View = Entry.Work.View();
  Logger.log(
    `File transfer with ${View.UUID} started (${View.Purpose}, ${View.Direction}): ` +
      `${View.Total.Files} files, ${View.Total.Bytes} bytes`
  );
  Entry.Recorded = RecordStarted(Entry, View);
  Entry.Work.Wait(WhenDone, Target);
  RunNext(Entry.Work);
}

/** Tell the windows and ../FilesManager what a client says of its files now. */
function PublishFiles(UUID: string, Socket: FileTransferSocket | null): void {
  const Said = Offers.get(UUID)?.Availability;
  const Reason = !Socket?.Proven
    ? 'unencrypted'
    : Said?.Disabled
      ? 'client-disabled'
      : 'unsupported';
  const Available = Said?.Browse === true;
  ClientManager.SetFiles(
    UUID,
    Socket ? { Available, Reason: Available ? null : Reason } : null
  ).catch((Err: unknown) => Logger.error('Failed to record what a client says of files:', Err));
  BroadcastManager.emit('ClientFilesOffer', UUID, Available);
}

function StopThose(Which: (Work: Transfer) => boolean, Why: string): void {
  for (const { Work } of [...Transfers.values()]) if (Which(Work)) Work.Stop('cancelled', Why);
}

BroadcastManager.on('ClientDeleted', (UUID: string) =>
  StopThose((Work) => Work.Involves(UUID), 'The client was removed')
);
// Another show was opened. Its clients may have the same names and be other machines.
BroadcastManager.on('ReinitializeSystem', () => StopThose(() => true, 'Another show was opened'));

export const Manager = {
  /** Let a feature use transfers. */
  AddPurpose(Name: FileTransferPurpose, Purpose: Purpose): void {
    Purposes.set(Name, Purpose);
  },

  // --- From a client's socket ------------------------------------------------

  /** A client said what it takes part in. Only a proven connection is believed. */
  SetAvailability(Socket: FileTransferSocket, Availability: FileTransferAvailability): void {
    if (Socket.Proven) Offers.set(Socket.UUID, { Socket, Availability });
    PublishFiles(Socket.UUID, Socket);
    if (!Socket.Proven) return;
    for (const { Work } of [...Transfers.values()]) {
      const Side = Work.Sides.find(({ UUID }) => UUID === Socket.UUID);
      if (!Side || Work.IsOver) continue;
      if (OfferedTo(Side.UUID, Work.Purpose, Side.Direction)) Work.Nudge();
      // Switched off there while nobody could be told: it need not be waited for.
      else Work.Stop('refused', 'This client does not allow it any more');
    }
  },

  /** A client's main connection closed. Its transfers have their own, and go on. */
  HandleDisconnect(Socket: FileTransferSocket): void {
    const Current = Offers.get(Socket.UUID)?.Socket;
    // Another connection of the same client has taken over.
    if (Current && Current !== Socket) return;
    Offers.delete(Socket.UUID);
    PublishFiles(Socket.UUID, null);
  },

  /** An upgrade request for the stream endpoint arrived at the HTTP server. */
  HandleUpgrade(Upgrade: IncomingMessage, Socket: Duplex, Head: Buffer): void {
    const { HandleFileUpgrade } = require('./endpoint') as typeof import('./endpoint');
    const Taken = HandleFileUpgrade(Upgrade, Socket, Head, Tokens.Claim);
    if (!Taken) return;
    const [TransferID = '', Direction] = Taken.For.split(' ');
    const Entry = Transfers.get(TransferID);
    if (Entry) Entry.Work.Attach(Taken.Stream, Direction as FileTransferDirection);
    else Taken.Stream.destroy();
  },

  // --- For the features ---------------------------------------------------------

  /**
   * Look at what is to be sent: absolute paths on this machine. Answers at once, while
   * it is still being counted.
   */
  async Prepare(
    UUID: string,
    Purpose: FileTransferPurpose,
    Paths: string[]
  ): Promise<Result<FileTransferView>> {
    const [Err, Found] = await Reach(UUID, Purpose, 'to-client');
    if (Err || !Found) return Fail(Err || 'Client not found.');
    const [AddErr, Entry] = Add(UUID, Purpose, 'to-client', Found);
    if (AddErr || !Entry) return Fail(AddErr || 'It could not start.');
    void Entry.Work.Count(Paths);
    return Ok(Entry.Work.View());
  },

  /** Send files and folders of this machine into a folder there, as soon as they are counted. */
  async Send(
    UUID: string,
    Purpose: FileTransferPurpose,
    Paths: string[],
    Target: TransferTarget
  ): Promise<Result<FileTransferView>> {
    const [Err, Found] = await Reach(UUID, Purpose, 'to-client');
    if (Err || !Found) return Fail(Err || 'Client not found.');
    const [AddErr, Entry] = Add(UUID, Purpose, 'to-client', Found);
    if (AddErr || !Entry) return Fail(AddErr || 'It could not start.');
    void Entry.Work.Count(Paths).then(() => {
      if (Entry.Work.State === 'ready') Confirm(Entry, 'nothing', Target);
    });
    return Ok(Entry.Work.View());
  },

  /** Send what was prepared, once it was counted. */
  Start(TransferID: string, WhenDone: FileTransferWhenDone): Result<FileTransferView> {
    const Entry = Transfers.get(TransferID);
    if (Entry?.Work.State !== 'ready') return Fail('This transfer cannot be started any more.');
    Confirm(Entry, WhenDone);
    return Ok(Entry.Work.View());
  },

  /** Fetch files and folders from a client: absolute paths there. Starts at once. */
  async Fetch(
    UUID: string,
    Purpose: FileTransferPurpose,
    Paths: string[],
    Destination: FileDestination
  ): Promise<Result<FileTransferView>> {
    const [Err, Found] = await Reach(UUID, Purpose, 'to-server');
    if (Err || !Found) return Fail(Err || 'Client not found.');
    const [AddErr, Entry] = Add(UUID, Purpose, 'to-server', Found);
    if (AddErr || !Entry) return Fail(AddErr || 'It could not start.');
    Entry.Work.Fetch(Paths, Destination);
    Confirm(Entry, 'nothing');
    return Ok(Entry.Work.View());
  },

  /**
   * From one client into a folder of another. Starts at once. `Then` hears what came of
   * it, whoever is still looking.
   */
  async Carry(
    { From, To, Purpose, Paths, Move }: CarryRequest,
    Target: TransferTarget,
    Then: TransferSink
  ): Promise<Result<FileTransferView>> {
    const [Err, There] = await Reach(To, Purpose, 'to-client');
    if (Err || !There) return Fail(Err || 'Client not found.');
    const [, Source] = await ClientManager.Get(From);
    if (!Source) return Fail('The client these files are on was removed.');
    const Name = ClientDisplayName(Source);
    const [FromErr] = await Reach(From, Purpose, 'to-server');
    if (FromErr) return Fail(`${Name}: ${FromErr}`);
    const [AddErr, Entry] = Add(To, Purpose, 'to-client', There, {
      From: { UUID: From, Name },
      To: { UUID: To, Name: ClientDisplayName(There.Client) },
      Move,
    });
    if (AddErr || !Entry) return Fail(AddErr || 'It could not start.');
    Entry.Then = Then;
    Entry.Work.Carry(Paths);
    Confirm(Entry, 'nothing', Target);
    return Ok(Entry.Work.View());
  },

  /** The connection a client's files can be looked through on, or null. */
  SocketForFiles(UUID: string): FileTransferSocket | null {
    const Offer = Offers.get(UUID);
    if (!Offer?.Availability.Browse || !Offer.Socket.connected || Offer.Socket.Blocked) return null;
    return Offer.Socket;
  },

  Has: (TransferID: string): boolean => Transfers.has(TransferID),

  /** Stop a transfer wherever it is, or forget one that was only prepared. */
  Cancel(TransferID: string): void {
    const Entry = Transfers.get(TransferID);
    if (!Entry) return;
    Entry.Work.Stop('cancelled', 'It was cancelled');
    // Nobody asked for it, so nobody needs to be told how it ended.
    if (!Entry.Recorded) Transfers.delete(TransferID);
  },

  /** End those of one purpose: its feature was switched off. */
  StopPurpose(Purpose: FileTransferPurpose, Why: string): void {
    StopThose((Work) => Work.Purpose === Purpose, Why);
  },

  /** Tell a window of every change with this client, until `Unwatch`. What there is now. */
  Watch(UUID: string, Owner: string, Sink: TransferSink): FileTransferView[] {
    const Watcher = Watchers.get(Owner) ?? { UUIDs: new Set<string>(), Sink };
    Watcher.UUIDs.add(UUID);
    Watcher.Sink = Sink;
    Watchers.set(Owner, Watcher);
    return [...Transfers.values()]
      .filter(({ Work, Recorded }) => Work.Involves(UUID) && Recorded)
      .map(({ Work }) => Work.View());
  },

  Unwatch(Owner: string): void {
    Watchers.delete(Owner);
  },

  /** The server is shutting down. Resolves once every end is in the audit log. */
  async CloseAll(): Promise<void> {
    StopThose(() => true, 'ShowTrak Server was closed');
    await Promise.all([...Transfers.values()].map(({ Recorded }) => Recorded));
  },

  // For tests.
  _reset(): void {
    StopThose(() => true, 'Reset');
    for (const { Timer } of Transfers.values()) if (Timer) clearTimeout(Timer);
    Transfers.clear();
    Offers.clear();
    Watchers.clear();
    Tokens.Clear();
  },
};
