// What file transfers are used for on this server.
import {
  DescribeRemoteDesktopBlock,
  GetRemoteDesktopBlockReason,
} from '../../common/remote-desktop';
import { Manager as BroadcastManager } from '../Broadcast';
import { Blocked } from '../FilesManager';
import { CreateLogger } from '../Logger';
import { Manager as RemoteDesktopManager } from '../RemoteDesktopManager';
import { Manager as FileTransferManager } from './index';

const Logger = CreateLogger('FileTransfer');

/** Files dropped on a client's screen: whoever could control it may send them. */
function AddRemoteDesktop(): void {
  FileTransferManager.AddPurpose('remote-desktop', {
    Label: 'With Remote Desktop',
    async Block(Client) {
      const Reason = GetRemoteDesktopBlockReason(Client, await RemoteDesktopManager.IsEnabled());
      if (Reason) return DescribeRemoteDesktopBlock(Reason);
      return Client.RemoteDesktop?.Control
        ? null
        : 'Files can only be sent to a client that allows control.';
    },
  });
  BroadcastManager.on('RemoteDesktopSettingChanged', () => {
    RemoteDesktopManager.IsEnabled()
      .then((Enabled) => {
        if (Enabled) return;
        FileTransferManager.StopPurpose('remote-desktop', 'Remote Desktop was switched off');
      })
      .catch((Err: unknown) => Logger.error('Failed to read the Remote Desktop setting:', Err));
  });
}

export function AddPurposes(): void {
  AddRemoteDesktop();
  // The Files tab, both ways.
  FileTransferManager.AddPurpose('files', { Label: 'With Files', Block: Blocked });
}
