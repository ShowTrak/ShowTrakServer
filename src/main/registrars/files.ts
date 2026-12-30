// IPC registrar: the files of a client (see FilesManager).
//
// Desktop only, as file transfers are (./file-transfer): what is sent are files of this
// machine, and what is fetched comes to it.
import fs from 'fs/promises';
import { app, BrowserWindow, dialog, shell, type WebContents } from 'electron';
import type {
  FileJobView,
  FileRefusal,
  FileReply,
  FileTransferView,
  ResultTuple,
} from '@showtrak/protocol';
import { Manager as FilesManager } from '../../Modules/FilesManager';
import { Manager as IPCValidation } from '../../Modules/IPCValidation';
import { CreateStreamTracker, StreamKeyOf, StreamSenderOf } from '../ipc/desktop-streams';
import { RPC } from '../rpc';

const DESKTOP_ONLY = 'Files is only available in the ShowTrak Server window.';

// A window that reloads or goes is not told any more. What it started goes on.
const Windows = CreateStreamTracker((Key) => FilesManager.Unwatch(Key));

const Message = (Err: unknown): string => (Err instanceof Error ? Err.message : 'Not possible.');

/** For a window of this machine only, and answered with what was thrown. */
function Guarded<T>(Work: (...Args: unknown[]) => Promise<ResultTuple<T>>) {
  return async (event: unknown, ...Args: unknown[]): Promise<ResultTuple<T>> => {
    if (!StreamSenderOf(event)) return [DESKTOP_ONLY, null];
    try {
      return await Work(event, ...Args);
    } catch (Err) {
      return [Message(Err), null];
    }
  };
}

/** Where a download goes. Null when it was asked, and nobody chose. */
async function DownloadFolder(event: unknown, Choose: boolean): Promise<string | null> {
  if (!Choose) {
    const Downloads = app.getPath('downloads');
    // It may have been removed. Where it cannot be made, the transfer says so.
    await fs.mkdir(Downloads, { recursive: true }).catch(() => undefined);
    return Downloads;
  }
  const Window = BrowserWindow.fromWebContents((event as { sender: WebContents }).sender);
  const Options: Electron.OpenDialogOptions = {
    title: 'Download To',
    buttonLabel: 'Download',
    properties: ['openDirectory', 'createDirectory'],
  };
  const { canceled, filePaths } = await (Window
    ? dialog.showOpenDialog(Window, Options)
    : dialog.showOpenDialog(Options));
  return canceled ? null : (filePaths[0] ?? null);
}

function register(): void {
  RPC.handle(
    'Files:Request',
    async (event: unknown, UUID: unknown, Request: unknown): Promise<FileReply> => {
      const Refuse = (Error: string): FileRefusal => ({ Ok: false, Code: 'failed', Error });
      if (!StreamSenderOf(event)) return Refuse(DESKTOP_ONLY);
      try {
        return await FilesManager.Request(
          IPCValidation.UUID(UUID),
          IPCValidation.FileRequest(Request)
        );
      } catch (Err) {
        return Refuse(Message(Err));
      }
    }
  );

  RPC.handle(
    'Files:Upload',
    Guarded<FileTransferView>((_event, UUID, Paths, Folder, Conflicts) =>
      FilesManager.Upload(
        IPCValidation.UUID(UUID),
        IPCValidation.FileTransferPaths(Paths),
        IPCValidation.ClientFolder(Folder),
        IPCValidation.FileConflicts(Conflicts)
      )
    )
  );

  RPC.handle(
    'Files:Carry',
    Guarded<FileTransferView>((_event, UUID, Wish) =>
      FilesManager.Carry(IPCValidation.UUID(UUID), IPCValidation.FileCarryWish(Wish))
    )
  );

  RPC.handle(
    'Files:Download',
    Guarded<FileTransferView | null>(async (event, UUID, Paths, Choose) => {
      const Client = IPCValidation.UUID(UUID);
      const Wanted = IPCValidation.ClientFilePaths(Paths);
      const Folder = await DownloadFolder(event, Choose === true);
      return Folder ? await FilesManager.Download(Client, Wanted, Folder) : [null, null];
    })
  );

  RPC.handle('Files:ShowDownload', async (event: unknown, TransferID: unknown) => {
    if (!StreamSenderOf(event)) return null;
    const There = FilesManager.DownloadedTo(IPCValidation.FileTransferID(TransferID));
    if (There?.IsFolder) await shell.openPath(There.Path);
    else if (There) shell.showItemInFolder(There.Path);
    return null;
  });

  RPC.handle(
    'Files:StartJob',
    Guarded<FileJobView>((_event, UUID, Wish) =>
      FilesManager.StartJob(IPCValidation.UUID(UUID), IPCValidation.FileJobWish(Wish))
    )
  );

  RPC.handle('Files:CancelJob', async (event: unknown, JobID: unknown) => {
    if (StreamSenderOf(event)) FilesManager.CancelJob(IPCValidation.FileJobID(JobID));
    return null;
  });

  RPC.handle('Files:Watch', async (event: unknown, UUID: unknown): Promise<FileJobView[]> => {
    const Sender = StreamSenderOf(event);
    if (!Sender) return [];
    const Client = IPCValidation.UUID(UUID);
    Windows.Track(Sender);
    return FilesManager.Watch(Client, StreamKeyOf(Sender), (View) => {
      if (Sender.isDestroyed()) throw new Error('Sender destroyed');
      Sender.send('Files:JobChanged', View);
    });
  });

  // From a menu: only the browser itself can say what files are on the clipboard, and it
  // says so to a paste.
  RPC.handle('Files:Paste', async (event: unknown) => {
    if (StreamSenderOf(event)) (event as { sender: WebContents }).sender.paste();
    return null;
  });
}

export { register };
