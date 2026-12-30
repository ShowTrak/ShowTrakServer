// FilesManager
// The files of a client: looking through them, and working with them where they are
// (Client 3.32.1+; file-browser.d.ts in the shared protocol). The Files tab.
//
//   Request    one question, answered at once
//   StartJob   copying, moving and deleting there, which can take a while
//   Upload     files of this machine into a folder there, and
//   Download   the other way round: transfers, which are ../FileTransferManager's
//   Carry      from one client to another, without keeping any of it here
//
// The client does the work, and decides for itself what is allowed. Nothing is kept of
// what was looked at.
import { randomUUID } from 'crypto';
import type {
  FileCarryWish,
  FileConflicts,
  FileJobProgress,
  FileJobStartResult,
  FileJobView,
  FileJobWish,
  FileListing,
  FileRefusal,
  FileReply,
  FileRequest,
  FileTransferView,
  Result,
} from '@showtrak/protocol';
import type { PickedFolder } from '@showtrak/protocol/file-transfer';
import {
  DescribeFilesBlock,
  DescribeItems,
  FILES_SETTING_KEY,
  GetFilesBlock,
  NameOf,
} from '../../common/files';
import { CurrentAuditSource, RunWithAuditSource } from '../AuditLog/source';
import { ClientDisplayName } from '../AuditLog/status';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ClientManager } from '../ClientManager';
import type { Client } from '../ClientManager/client';
import { Manager as FileTransferManager, type FileTransferSocket } from '../FileTransferManager';
import { CreateLogger } from '../Logger';
import { Manager as SettingsManager } from '../SettingsManager';
import { Manager as SocketValidation } from '../SocketValidation';
import { Fail, Ok } from '../Utils';
import { RecordJob, RecordRequest, type FilesRecord } from './audit';

const Logger = CreateLogger('Files');

/**
 * A share that is gone takes half a minute to say so, and a Mac may ask whoever sits
 * there first.
 */
const ANSWER_MS = 60_000;
/** A folder that keeps changing while it is fetched is given up on. */
const TRIES = 3;
const MAX_ENTRIES = 200_000;
const MAX_JOBS = 20;
const KEEP_ENDED_MS = 60_000;
/** How long a client that is away may come back and say what became of a job. */
const PATIENCE_MS = 10 * 60_000;
/** And how long after it came back. */
const SAY_SO_MS = 5_000;

export type JobSink = (View: FileJobView) => void;

interface Job {
  View: FileJobView;
  Wish: FileJobWish;
  About: FilesRecord;
  /** Forgets one that is over, or gives up on one nothing is heard of. */
  Timer: NodeJS.Timeout | null;
  Recorded: Promise<void> | null;
  Then: JobSink | null;
}

const Jobs = new Map<string, Job>();
const Watchers = new Map<string, { UUIDs: Set<string>; Sink: JobSink }>();
/** Where the files of a download are: for showing them once they are there. */
const Downloads = new Map<string, PickedFolder>();

const Refuse = (Error: string): FileRefusal => ({ Ok: false, Code: 'failed', Error });

export const IsEnabled = async (): Promise<boolean> =>
  (await SettingsManager.GetValue(FILES_SETTING_KEY)) !== false;

/** Why the files of a client cannot be used, or null when they can. */
export async function Blocked(Client: Client): Promise<string | null> {
  const Block = GetFilesBlock(Client, await IsEnabled());
  return Block ? DescribeFilesBlock(Block) : null;
}

async function Reach(
  UUID: string
): Promise<Result<{ Client: Client; Socket: FileTransferSocket }>> {
  const [Err, Client] = await ClientManager.Get(UUID);
  if (Err || !Client) return Fail(Err || 'Client not found.');
  const Why = await Blocked(Client);
  if (Why) return Fail(Why);
  const Socket = FileTransferManager.SocketForFiles(UUID);
  return Socket ? Ok({ Client, Socket }) : Fail('The client is not connected.');
}

const Answered = <T>(Send: (Callback: (Err: Error | null, Said: unknown) => void) => void) =>
  new Promise<T>((Resolve, Reject) =>
    Send((Err, Said) =>
      Err ? Reject(new Error('The client did not answer in time.')) : Resolve(Said as T)
    )
  );

async function Ask(Socket: FileTransferSocket, Request: FileRequest): Promise<FileReply> {
  const Said = await Answered((Callback) =>
    Socket.timeout(ANSWER_MS).emit('FileRequest', Request, Callback)
  );
  return SocketValidation.FileReply(Request, Said);
}

/** All of a listing, which comes in as many messages as it takes. */
async function List(
  Socket: FileTransferSocket,
  Request: FileRequest & { Op: 'list' }
): Promise<FileReply> {
  for (let Try = 1; ; Try += 1) {
    const First = (await Ask(Socket, Request)) as FileListing | FileRefusal;
    if (!First.Ok) return First;
    const { Entries } = First;
    let { Next } = First;
    while (Next !== null && Entries.length < MAX_ENTRIES) {
      const More = (await Ask(Socket, {
        Op: 'list',
        Path: Request.Path,
        Unless: First.Stamp,
        From: Next,
      })) as FileListing | FileRefusal;
      if (!More.Ok) {
        if (Try >= TRIES) return More;
        break;
      }
      for (const Entry of More.Entries) Entries.push(Entry);
      // One that does not get any further would go on for ever.
      Next = More.Next !== null && More.Next > Next ? More.Next : null;
      if (Next === null) return { ...First, Entries, Next };
    }
    if (Next === null || Entries.length >= MAX_ENTRIES) return { ...First, Next: null };
  }
}

// --- Jobs ------------------------------------------------------------------------------

function Tell(View: FileJobView): void {
  for (const [Owner, { UUIDs, Sink }] of Watchers) {
    if (!UUIDs.has(View.UUID)) continue;
    try {
      Sink(View);
    } catch {
      // The window has gone without having said so.
      Watchers.delete(Owner);
    }
  }
}

function In(Entry: Job, Ms: number, Then: () => void): void {
  if (Entry.Timer) clearTimeout(Entry.Timer);
  Entry.Timer = setTimeout(Then, Ms);
  Entry.Timer.unref();
}

function Update(Entry: Job, Progress: Omit<FileJobProgress, 'JobID'>): void {
  if (Entry.View.State !== 'running') return;
  if (Entry.Timer) clearTimeout(Entry.Timer);
  Entry.Timer = null;
  Object.assign(Entry.View, Progress);
  Tell({ ...Entry.View });
  if (Entry.View.State === 'running') return;
  const { UUID, Action, State } = Entry.View;
  Logger.log(`Files of ${UUID}: ${Action} ${State}`);
  Entry.Recorded = RecordJob(Entry.About, { ...Entry.View }, Entry.Wish);
  In(Entry, KEEP_ENDED_MS, () => Jobs.delete(Entry.View.JobID));
  Entry.Then?.({ ...Entry.View });
}

const End = (Entry: Job, Error: string): void =>
  Update(Entry, { ...Entry.View, State: 'failed', Error });

const RunningOn = (UUID: string): Job[] =>
  [...Jobs.values()].filter(({ View }) => View.UUID === UUID && View.State === 'running');

function CancelThose(Which: (View: FileJobView) => boolean, Why: string): void {
  for (const Entry of [...Jobs.values()]) {
    if (Entry.View.State !== 'running' || !Which(Entry.View)) continue;
    FileTransferManager.SocketForFiles(Entry.View.UUID)?.emit('FileJobCancel', Entry.View.JobID);
    End(Entry, Why);
  }
}

BroadcastManager.on('ClientDeleted', (UUID: string) =>
  CancelThose((View) => View.UUID === UUID, 'The client was removed')
);
BroadcastManager.on('ReinitializeSystem', () => CancelThose(() => true, 'Another show was opened'));
BroadcastManager.on('FilesSettingChanged', () => {
  IsEnabled()
    .then((Enabled) => {
      if (Enabled) return;
      CancelThose(() => true, 'File Management was switched off');
      FileTransferManager.StopPurpose('files', 'File Management was switched off');
    })
    .catch((Err: unknown) => Logger.error('Failed to read the File Management setting:', Err));
});
BroadcastManager.on('ClientFilesOffer', (UUID: string, IsThere: boolean) => {
  for (const Entry of RunningOn(UUID)) {
    // It goes on without us, and says how far it is as soon as it is back.
    if (IsThere) In(Entry, SAY_SO_MS, () => End(Entry, 'ShowTrak Client was restarted'));
    else In(Entry, PATIENCE_MS, () => End(Entry, 'The client did not come back'));
  }
});

const AboutClient = (Client: Client): FilesRecord => ({
  UUID: Client.UUID,
  ClientName: ClientDisplayName(Client),
  AuditSource: CurrentAuditSource(),
});

/**
 * What was moved to another client goes to the bin of the one it came from: somebody may
 * have saved something in a folder of it meanwhile. What the bin does not take is deleted
 * for good, without another question.
 */
async function RemoveOriginals(
  { Between }: FileTransferView,
  From: string,
  Paths: string[]
): Promise<void> {
  const Say = (Name: string | null, Left: number) => {
    const Were = Left === 1 ? ['was', 'is'] : ['were', 'are'];
    const Where = Between?.From.Name ?? 'the client';
    const What = DescribeItems(Name, Left).replace(/^1 items$/, '1 item');
    const Text = `${What} ${Were[0]} copied, but ${Were[1]} still on ${Where}.`;
    BroadcastManager.emit('Notify', Text, 'error');
  };
  const Only = (These: string[]) => (These.length === 1 ? NameOf(These[0] ?? '') : null);
  const Source = CurrentAuditSource();
  const Remove = async (These: string[], Forever: boolean, Before = 0): Promise<void> => {
    const Wish: FileJobWish = { Action: 'delete', Paths: These, ...(Forever ? { Forever } : {}) };
    const [Err] = await Manager.StartJob(From, Wish, (View) => {
      const Kept = View.NotBinned ?? [];
      // Cut off, it is not known which of them are left.
      const Left = View.State === 'done' ? View.Failed : These.length;
      if (View.State === 'done' && Kept.length && !Forever) {
        const Step = () => Remove(Kept, true, Left);
        void (Source ? RunWithAuditSource(Source, Step) : Step());
      } else if (Before + Left) {
        const Name = Before || Left < These.length ? null : Only(These);
        Say(Name, Math.min(Before + Left, Paths.length));
      }
    });
    if (Err) Say(Before ? null : Only(These), Before + These.length);
  };
  await Remove(Paths, false);
}

export const Manager = {
  /** A client said how far a job is. */
  HandleProgress(Socket: { UUID: string; Proven: boolean }, Progress: FileJobProgress): void {
    const Entry = Jobs.get(Progress.JobID);
    if (!Socket.Proven || Entry?.View.UUID !== Socket.UUID) return;
    Update(Entry, Progress);
  },

  async Request(UUID: string, Request: FileRequest): Promise<FileReply> {
    const [Err, Found] = await Reach(UUID);
    if (Err || !Found) return Refuse(Err || 'Client not found.');
    const About = AboutClient(Found.Client);
    try {
      if (Request.Op === 'list') return await List(Found.Socket, Request);
      const Reply = await Ask(Found.Socket, Request);
      if (Reply.Ok && 'Path' in Reply) void RecordRequest(About, Request, Reply.Path);
      return Reply;
    } catch (Err) {
      return Refuse((Err as Error).message);
    }
  },

  async StartJob(
    UUID: string,
    Wish: FileJobWish,
    Then: JobSink | null = null
  ): Promise<Result<FileJobView>> {
    const [Err, Found] = await Reach(UUID);
    if (Err || !Found) return Fail(Err || 'Client not found.');
    if (RunningOn(UUID).length >= MAX_JOBS) return Fail('Too much is under way on this client.');
    const JobID = `j${randomUUID().replace(/-/g, '')}`;
    const { Action, Paths } = Wish;
    const Entry: Job = {
      View: {
        JobID,
        UUID,
        Action,
        Name: Paths.length === 1 ? NameOf(Paths[0] ?? '') : null,
        Count: Paths.length,
        State: 'running',
        Total: { Files: 0, Folders: 0, Bytes: 0 },
        DoneBytes: 0,
        DoneFiles: 0,
        Failed: 0,
        Problems: [],
        Error: null,
      },
      Wish,
      About: AboutClient(Found.Client),
      Timer: null,
      Recorded: null,
      Then,
    };
    // Before it is asked for: how far it is may be here before the answer.
    Jobs.set(JobID, Entry);
    let Started: FileJobStartResult;
    try {
      Started = SocketValidation.FileJobStartResult(
        await Answered((Callback) =>
          Found.Socket.timeout(ANSWER_MS).emit('FileJobStart', { ...Wish, JobID }, Callback)
        )
      );
    } catch (Err) {
      Started = Refuse((Err as Error).message);
    }
    if (Started.Ok) return Ok({ ...Entry.View });
    Jobs.delete(JobID);
    return Fail(Started.Error);
  },

  CancelJob(JobID: string): void {
    const Entry = Jobs.get(JobID);
    if (Entry?.View.State !== 'running') return;
    const Socket = FileTransferManager.SocketForFiles(Entry.View.UUID);
    if (Socket) Socket.emit('FileJobCancel', JobID);
    else End(Entry, 'The client is offline');
  },

  /** Files of this machine into a folder of a client. */
  Upload(
    UUID: string,
    Paths: string[],
    Folder: string,
    Conflicts: FileConflicts
  ): Promise<Result<FileTransferView>> {
    return FileTransferManager.Send(UUID, 'files', Paths, { Folder, Conflicts });
  },

  /** Files of a client into a folder of this machine. What is there already stays. */
  async Download(UUID: string, Paths: string[], Folder: string): Promise<Result<FileTransferView>> {
    const { FolderPlace } =
      require('@showtrak/protocol/file-transfer') as typeof import('@showtrak/protocol/file-transfer');
    const Place = FolderPlace('ShowTrak Server', Folder, 'keep-both');
    const [Err, View] = await FileTransferManager.Fetch(UUID, 'files', Paths, Place);
    if (Err || !View) return Fail(Err || 'It could not start.');
    for (const TransferID of Downloads.keys()) {
      if (!FileTransferManager.Has(TransferID)) Downloads.delete(TransferID);
    }
    Downloads.set(View.TransferID, Place);
    return Ok(View);
  },

  /** Files of one client into a folder of another. */
  Carry(
    UUID: string,
    { From, Paths, Folder, Conflicts, Move }: FileCarryWish
  ): Promise<Result<FileTransferView>> {
    if (From === UUID) return Promise.resolve(Fail('These files are on this client.'));
    const Source = CurrentAuditSource();
    return FileTransferManager.Carry(
      { From, To: UUID, Purpose: 'files', Paths, Move },
      { Folder, Conflicts },
      (View) => {
        // Only when every one of them is there. Until then they are not to be missed.
        if (!Move || View.State !== 'done' || View.Failed) return;
        const Step = () => RemoveOriginals(View, From, Paths);
        void (Source ? RunWithAuditSource(Source, Step) : Step());
      }
    );
  },

  /** What a download brought: the one thing, or the folder many are in. */
  DownloadedTo(TransferID: string): { Path: string; IsFolder: boolean } | null {
    const Place = Downloads.get(TransferID);
    const [First, Second] = Place?.Placed ?? [];
    if (!Place || !First) return null;
    return Second
      ? { Path: Place.Disk as string, IsFolder: true }
      : { Path: First, IsFolder: false };
  },

  /** Tell a window of every job on this client, until `Unwatch`. What there is now. */
  Watch(UUID: string, Owner: string, Sink: JobSink): FileJobView[] {
    const Watcher = Watchers.get(Owner) ?? { UUIDs: new Set<string>(), Sink };
    Watcher.UUIDs.add(UUID);
    Watcher.Sink = Sink;
    Watchers.set(Owner, Watcher);
    return [...Jobs.values()].filter(({ View }) => View.UUID === UUID).map(({ View }) => View);
  },

  Unwatch(Owner: string): void {
    Watchers.delete(Owner);
  },

  /** The server is shutting down. Resolves once every end is in the audit log. */
  async CloseAll(): Promise<void> {
    CancelThose(() => true, 'ShowTrak Server was closed');
    await Promise.all([...Jobs.values()].map(({ Recorded }) => Recorded));
  },

  // For tests.
  _reset(): void {
    for (const { Timer } of Jobs.values()) if (Timer) clearTimeout(Timer);
    Jobs.clear();
    Watchers.clear();
    Downloads.clear();
  },
};
