// The Files tab: what can be done with files, wherever it was asked for: the toolbar, the
// menu, a shortcut, or something that was dropped.
import type {
  FileConflicts,
  FileJobView,
  FileJobWish,
  FilePlatform,
  FileReply,
  FileRequest,
} from '@showtrak/protocol';
import { DescribeItems, NameOf } from '../../../../common/files';
import type { Folder } from './files-browser';
import {
  FreeName,
  IsInside,
  IsSamePath,
  JoinPath,
  ParentOf,
  SystemWords,
  type FileItem,
} from './files-model';
import { ConfirmationDialog } from './toasts';
import { IsEnded, IsJob, type Activity } from './transfer-bar';

/** What is chosen when it is there: done sooner than this it was only just asked for. */
const SELECT_WITHIN_MS = 3000;

export interface FilesStage {
  readonly UUID: string | null;
  readonly ClientName: string;
  readonly Platform: FilePlatform | null;
  /** What is on the page now. */
  readonly Folder: Folder | null;
  readonly Chosen: FileItem[];
  Ask(Request: FileRequest): Promise<FileReply>;
  Go(Path: string): void;
  /** Look again, and choose these when they are there. */
  Refresh(Choose?: string[]): void;
  /** Have a new name typed for something that is there. */
  StartRename(Name: string): void;
  Say(Text: string): void;
  /** Something else was cut or copied. */
  OnClipboard(): void;
}

/** What was copied or cut on a client. It stays when its tab is closed. */
interface RemoteClipboard {
  UUID: string;
  Paths: string[];
  Folder: string;
  IsCut: boolean;
  /** What this machine's own clipboard was given: once it has something else, that counts. */
  Text: string;
}
let Clipboard: RemoteClipboard | null = null;

interface Started {
  UUID: string;
  At: number;
  /** What to choose once it is there. */
  Names: string[];
  Folder: string;
}

export class FilesActions {
  private readonly Started = new Map<string, Started>();

  constructor(private readonly Stage: FilesStage) {}

  /** Names in this folder that were cut. */
  CutIn(Folder: Folder | null): ReadonlySet<string> {
    if (!Clipboard?.IsCut || Clipboard.UUID !== this.Stage.UUID || !Folder) return new Set();
    if (!IsSamePath(Clipboard.Folder, Folder.Path, Folder.Separator)) return new Set();
    return new Set(Clipboard.Paths.map(NameOf));
  }

  private PathOf(Name: string): string {
    const { Folder } = this.Stage;
    return Folder ? JoinPath(Folder.Path, Name, Folder.Separator) : Name;
  }

  /** The paths of what is chosen, without what cannot be named. */
  private get Paths(): string[] {
    return this.Stage.Chosen.filter(({ Unusable }) => !Unusable).map(({ Name }) =>
      this.PathOf(Name)
    );
  }

  private async Do(Request: FileRequest): Promise<string | null> {
    const Reply = await this.Stage.Ask(Request);
    if (Reply.Ok && 'Path' in Reply) return Reply.Path;
    if (!Reply.Ok) this.Stage.Say(Reply.Error);
    return null;
  }

  // --- One thing ----------------------------------------------------------------------------

  async Open(Item: FileItem): Promise<void> {
    const { Stage } = this;
    if (Item.Unusable) return Stage.Say('Its name cannot be read, so it cannot be opened.');
    if (Item.Blocked) return Stage.Say(`No permission to open ${Item.Name}.`);
    if (Item.IsFolder) return Stage.Go(this.PathOf(Item.Name));
    if (await this.Do({ Op: 'open', Path: this.PathOf(Item.Name) })) {
      Stage.Say(`Opened on ${Stage.ClientName}.`);
    }
  }

  /** Open something with the client's own program, or show it in its file browser. */
  async OnClient(Op: 'open' | 'show', Path: string): Promise<void> {
    if (!(await this.Do({ Op, Path }))) return;
    const { Browser } = SystemWords(this.Stage.Platform);
    this.Stage.Say(
      Op === 'open'
        ? `Opened on ${this.Stage.ClientName}.`
        : `Shown in ${Browser} on ${this.Stage.ClientName}.`
    );
  }

  async Rename(Item: FileItem, Name: string): Promise<void> {
    const Path = await this.Do({ Op: 'rename', Path: this.PathOf(Item.Name), Name });
    this.Stage.Refresh(Path ? [NameOf(Path)] : [Item.Name]);
  }

  async MakeFolder(): Promise<void> {
    const { Folder } = this.Stage;
    if (!Folder) return;
    const Name = FreeName('New Folder', Folder.Items);
    const Path = await this.Do({ Op: 'make', Folder: Folder.Path, Name });
    if (Path) this.Stage.StartRename(NameOf(Path));
  }

  // --- To and from this machine -------------------------------------------------------------

  async Upload(Paths: string[], Into: string): Promise<void> {
    const { UUID } = this.Stage;
    if (!UUID) return;
    // A picture from a web page, say.
    if (!Paths.length) return this.Stage.Say('Only files and folders can be sent.');
    const Names = Paths.map(NameOf);
    const Conflicts = await this.AskAboutNames(Into, Names);
    if (!Conflicts) return;
    const [Err, View] = await window.API.UploadFiles(UUID, Paths, Into, Conflicts);
    if (Err || !View) return this.Stage.Say(Err || 'The files could not be sent.');
    this.Remember(View.TransferID, Into, Names);
  }

  async Download(Choose: boolean, Paths = this.Paths): Promise<void> {
    const { UUID } = this.Stage;
    if (!UUID || !Paths.length) return;
    const [Err] = await window.API.DownloadFiles(UUID, Paths, Choose);
    if (Err) this.Stage.Say(Err);
  }

  /**
   * Ask what to do about names that are there already. Null when it was called off, or
   * could not be found out.
   */
  private async AskAboutNames(Into: string, Names: string[]): Promise<FileConflicts | null> {
    const Reply = await this.Stage.Ask({ Op: 'exists', Folder: Into, Names });
    if (!Reply.Ok || !('Names' in Reply)) {
      this.Stage.Say(Reply.Ok ? 'Not possible.' : Reply.Error);
      return null;
    }
    const { Names: There } = Reply;
    if (!There.length) return 'keep-both';
    const What =
      There.length === 1 ? `${There[0]} is` : `${There.length.toLocaleString('en')} items are`;
    const Answer = await ConfirmationDialog(`${What} already in ${NameOf(Into)}.`, {
      ConfirmLabel: 'Replace',
      AltLabel: 'Keep Both',
    });
    if (!Answer) return null;
    return Answer === 'alt' ? 'keep-both' : 'replace';
  }

  // --- On the client ------------------------------------------------------------------------

  /** Copy or move what is on the client to another place there. */
  async Transfer(Action: 'copy' | 'move', Paths: string[], Into: string): Promise<boolean> {
    const Separator = this.Stage.Folder?.Separator ?? '/';
    const IsThere = (Path: string) => {
      const Parent = ParentOf(Path, Separator);
      return Parent !== null && IsSamePath(Parent, Into, Separator);
    };
    if (
      Paths.some((Path) => IsSamePath(Path, Into, Separator) || IsInside(Into, Path, Separator))
    ) {
      this.Stage.Say('A folder cannot go into itself.');
      return false;
    }
    const Wanted = Action === 'move' ? Paths.filter((Path) => !IsThere(Path)) : Paths;
    if (!Wanted.length) return true;
    // Beside itself a copy can only be another one.
    const Asked = Wanted.filter((Path) => !IsThere(Path)).map(NameOf);
    const Conflicts = Asked.length ? await this.AskAboutNames(Into, Asked) : 'keep-both';
    if (!Conflicts) return false;
    return await this.Start(
      { Action, Paths: Wanted, Folder: Into, Conflicts },
      Asked.length === Wanted.length ? Wanted.map(NameOf) : [],
      Into
    );
  }

  /** To the bin, or for good. Asked about first, either way. */
  async Delete(Forever: boolean, Paths = this.Paths): Promise<void> {
    if (!Paths.length) return;
    const What = DescribeItems(Paths.length === 1 ? NameOf(Paths[0]!) : null, Paths.length);
    const { Bin } = SystemWords(this.Stage.Platform);
    const On = `on ${this.Stage.ClientName}`;
    const Sure = await ConfirmationDialog(
      Forever ? `Permanently delete ${What} ${On}?` : `Move ${What} to the ${Bin} ${On}?`,
      { ConfirmLabel: Forever ? 'Delete Permanently' : `Move to ${Bin}` }
    );
    if (Sure) await this.Start({ Action: 'delete', Paths, ...(Forever ? { Forever } : {}) });
  }

  private async Start(Wish: FileJobWish, Names: string[] = [], Folder = ''): Promise<boolean> {
    const { UUID } = this.Stage;
    if (!UUID) return false;
    const [Err, View] = await window.API.StartFileJob(UUID, Wish);
    if (Err || !View) {
      this.Stage.Say(Err || 'Not possible.');
      return false;
    }
    const Early = this.Early.get(View.JobID);
    this.Remember(View.JobID, Folder, Names);
    if (Early) this.Hear(Early);
    return true;
  }

  // --- What came of it ----------------------------------------------------------------------

  /** Jobs that were over before it was known that they are ours. */
  private readonly Early = new Map<string, FileJobView>();

  private Remember(ID: string, Folder: string, Names: string[]): void {
    const { UUID } = this.Stage;
    if (UUID) this.Started.set(ID, { UUID, At: performance.now(), Folder, Names });
  }

  /** Something with this client changed. */
  Hear(View: Activity): void {
    if (!IsEnded(View)) return;
    const ID = IsJob(View) ? View.JobID : View.TransferID;
    const Ours = this.Started.get(ID);
    this.Started.delete(ID);
    this.Early.clear();
    if (!Ours && IsJob(View)) this.Early.set(ID, View);
    const { Folder } = this.Stage;
    const IsFresh =
      Ours &&
      Folder &&
      performance.now() - Ours.At < SELECT_WITHIN_MS &&
      IsSamePath(Ours.Folder, Folder.Path, Folder.Separator);
    this.Stage.Refresh(IsFresh ? Ours.Names : undefined);
    if (Ours && IsJob(View) && View.NotBinned?.length) void this.AskForever(View.NotBinned);
  }

  private async AskForever(Paths: string[]): Promise<void> {
    const What = DescribeItems(Paths.length === 1 ? NameOf(Paths[0]!) : null, Paths.length);
    const { Bin } = SystemWords(this.Stage.Platform);
    const Sure = await ConfirmationDialog(
      `${What} cannot go to the ${Bin}. Permanently delete ${Paths.length === 1 ? 'it' : 'them'}?`,
      { ConfirmLabel: 'Delete Permanently' }
    );
    if (Sure) await this.Start({ Action: 'delete', Paths, Forever: true });
  }

  /** What was copied or cut on another client: from there to here, through this server. */
  private async Carry(Own: RemoteClipboard, Into: string): Promise<void> {
    const { UUID } = this.Stage;
    if (!UUID) return;
    const { UUID: From, Paths, IsCut: Move } = Own;
    const Names = Paths.map(NameOf);
    const Conflicts = await this.AskAboutNames(Into, Names);
    if (!Conflicts) return;
    const Wish = { From, Paths, Folder: Into, Conflicts, Move };
    const [Err, View] = await window.API.CarryFiles(UUID, Wish);
    if (Err || !View) return this.Stage.Say(Err || 'The files could not be copied.');
    this.Remember(View.TransferID, Into, Names);
    if (Move && Clipboard === Own) this.Uncut();
  }

  // --- The clipboard ------------------------------------------------------------------------

  Copy(IsCut: boolean): void {
    const { UUID, Folder } = this.Stage;
    const { Paths } = this;
    if (!UUID || !Folder || !Paths.length) return;
    // Files copied on this machine before are not what is meant from now on.
    const Text = Paths.join('\n');
    Clipboard = { UUID, Paths, Folder: Folder.Path, IsCut, Text };
    void navigator.clipboard.writeText(Text).catch(() => {
      // Without it, what was copied here counts until something else is.
      if (Clipboard?.Text === Text) Clipboard.Text = '';
    });
    this.Stage.OnClipboard();
  }

  /** Nothing is cut any more. */
  Uncut(): boolean {
    if (!Clipboard?.IsCut) return false;
    Clipboard = null;
    this.Stage.OnClipboard();
    return true;
  }

  /** Whatever was copied last: files of this machine, of this client or of another. */
  async Paste(Data: { Paths: string[]; HasFiles: boolean; Text: string }): Promise<void> {
    const { Folder, UUID } = this.Stage;
    if (!Folder) return;
    if (!Folder.Writable)
      return this.Stage.Say(`No permission to write to ${NameOf(Folder.Path)}.`);
    if (Data.HasFiles) return await this.Upload(Data.Paths, Folder.Path);
    const Own = Clipboard;
    // Written with other line ends on Windows.
    const Same = !Own?.Text || Own.Text === Data.Text.replace(/\r\n/g, '\n');
    if (!Own || !Same) return this.Stage.Say('There are no files to paste.');
    if (Own.UUID !== UUID) return await this.Carry(Own, Folder.Path);
    const Done = await this.Transfer(Own.IsCut ? 'move' : 'copy', Own.Paths, Folder.Path);
    if (Done && Own.IsCut && Clipboard === Own) this.Uncut();
  }
}
