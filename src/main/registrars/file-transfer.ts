// IPC registrar: file transfers, desktop side (see FileTransferManager).
//
// Desktop only: what is sent are files of this machine. The Web UI and ShowTrak Remote
// have no sender (the shared rpc bridge passes a null event) and are refused here, as
// well as by their allowlists, which do not include these channels.
import type { FileTransferView, ResultTuple } from '@showtrak/protocol';
import { Manager as FileTransferManager } from '../../Modules/FileTransferManager';
import { AddPurposes } from '../../Modules/FileTransferManager/purposes';
import { Manager as IPCValidation } from '../../Modules/IPCValidation';
import { CreateStreamTracker, StreamKeyOf, StreamSenderOf } from '../ipc/desktop-streams';
import { RPC } from '../rpc';

const DESKTOP_ONLY = 'Files can only be sent from the ShowTrak Server window.';

// A window that reloads or goes is not told any more. Its transfers go on.
const Windows = CreateStreamTracker((Key) => FileTransferManager.Unwatch(Key));

const Message = (Err: unknown): string => (Err instanceof Error ? Err.message : 'Not possible.');

function register(): void {
  AddPurposes();

  RPC.handle(
    'FileTransfer:Prepare',
    async (
      event: unknown,
      UUID: unknown,
      Purpose: unknown,
      Paths: unknown
    ): Promise<ResultTuple<FileTransferView>> => {
      if (!StreamSenderOf(event)) return [DESKTOP_ONLY, null];
      try {
        return await FileTransferManager.Prepare(
          IPCValidation.UUID(UUID),
          IPCValidation.FileTransferPurpose(Purpose),
          IPCValidation.FileTransferPaths(Paths)
        );
      } catch (Err) {
        return [Message(Err), null];
      }
    }
  );

  RPC.handle(
    'FileTransfer:Start',
    async (
      event: unknown,
      TransferID: unknown,
      WhenDone: unknown
    ): Promise<ResultTuple<FileTransferView>> => {
      if (!StreamSenderOf(event)) return [DESKTOP_ONLY, null];
      try {
        return FileTransferManager.Start(
          IPCValidation.FileTransferID(TransferID),
          IPCValidation.FileTransferWhenDone(WhenDone)
        );
      } catch (Err) {
        return [Message(Err), null];
      }
    }
  );

  RPC.handle('FileTransfer:Cancel', async (event: unknown, TransferID: unknown) => {
    if (StreamSenderOf(event)) FileTransferManager.Cancel(IPCValidation.FileTransferID(TransferID));
    return null;
  });

  RPC.handle(
    'FileTransfer:Watch',
    async (event: unknown, UUID: unknown): Promise<FileTransferView[]> => {
      const Sender = StreamSenderOf(event);
      if (!Sender) return [];
      const Client = IPCValidation.UUID(UUID);
      Windows.Track(Sender);
      return FileTransferManager.Watch(Client, StreamKeyOf(Sender), (View) => {
        if (Sender.isDestroyed()) throw new Error('Sender destroyed');
        Sender.send('FileTransfer:Changed', View);
      });
    }
  );
}

export { register };
