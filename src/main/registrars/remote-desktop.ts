// IPC registrar: Remote Desktop, desktop side (see RemoteDesktopManager).
//
// Desktop only. A session streams to the one window that opened it, so every
// request needs a sender; the Web UI and ShowTrak Remote have none (the shared rpc
// bridge passes a null event) and are refused here, as well as by their
// allowlists, which do not include these channels.
//
// What the window sends many times a second (input, acknowledgements) comes one
// way, without an answer. A frame goes to the window as a message of its own: at 30
// a second the cost is in the bytes and not in the number of messages, and holding
// one back to send two together would only make the picture later.

import type {
  RemoteDesktopSessionView,
  RemoteDesktopTakenOver,
  ResultTuple,
} from '@showtrak/protocol';
import { BrowserWindow } from 'electron/main';
import { DescribeRemoteDesktopBlock } from '../../common/remote-desktop';
import { Manager as IPCValidation } from '../../Modules/IPCValidation';
import {
  Manager as RemoteDesktopManager,
  type RemoteDesktopSink,
} from '../../Modules/RemoteDesktopManager';
import { getMainWindow, getPopoutWindow, hasMainWindow } from '../app-window';
import { RPC } from '../rpc';
import {
  CreateStreamTracker,
  StreamKeyOf,
  StreamSenderOf,
  type StreamSender,
} from '../ipc/desktop-streams';

// A reload or a destroyed window never sends Close, and a client must not be left
// showing its screen to a window that is no longer there.
const Windows = CreateStreamTracker((Key) => RemoteDesktopManager.CloseOwnedBy(Key));

const DESKTOP_ONLY = 'Remote Desktop is only available in the ShowTrak Server window.';

function Message(Err: unknown, Fallback: string): string {
  return Err instanceof Error && Err.message ? Err.message : Fallback;
}

// To the window that asked. Throws once it has gone, which ends what it had open.
function Post(Sender: StreamSender, Channel: string, Payload: unknown): void {
  if (Sender.isDestroyed()) throw new Error('Sender destroyed');
  Sender.send(Channel, Payload);
}

/** Where a session's frames go: the window that asked for it. */
function SinkTo(Sender: StreamSender): RemoteDesktopSink {
  return {
    Frame: (Frame) => Post(Sender, 'RemoteDesktop:Frame', Frame),
    Event: (Event) => Post(Sender, 'RemoteDesktop:Event', Event),
    Exit: (Exit) => Post(Sender, 'RemoteDesktop:Exit', Exit),
  };
}

// Windows whose being hidden or minimised is already followed.
const Watched = new WeakSet<BrowserWindow>();

/** Whether the sender's window can be seen now, following it from here on. */
function WatchVisibility(Sender: StreamSender): boolean {
  const Window = BrowserWindow.fromWebContents(
    Sender as unknown as Parameters<typeof BrowserWindow.fromWebContents>[0]
  );
  if (!Window) return true;
  const Visible = () => !Window.isDestroyed() && Window.isVisible() && !Window.isMinimized();
  if (!Watched.has(Window)) {
    Watched.add(Window);
    const Key = StreamKeyOf(Sender);
    const Tell = () => RemoteDesktopManager.SetWallVisible(Key, Visible());
    Window.on('show', Tell);
    Window.on('hide', Tell);
    Window.on('minimize', Tell);
    Window.on('restore', Tell);
  }
  return Visible();
}

/** Not loaded before a client is popped out for the first time. */
const PopoutModule = () =>
  require('../remote-desktop-popout') as typeof import('../remote-desktop-popout');

function registerSession(): void {
  RPC.handle(
    'RemoteDesktop:Open',
    async (
      event: unknown,
      UUID: unknown,
      Options: unknown
    ): Promise<ResultTuple<RemoteDesktopSessionView>> => {
      const Sender = StreamSenderOf(event);
      if (!Sender) return [DESKTOP_ONLY, null];
      let Target: string;
      let Wanted: ReturnType<typeof IPCValidation.RemoteDesktopOpenOptions>;
      try {
        Target = IPCValidation.UUID(UUID);
        Wanted = IPCValidation.RemoteDesktopOpenOptions(Options);
      } catch (Err) {
        return [Message(Err, 'A client is required.'), null];
      }
      Windows.Track(Sender);
      const Opened = await RemoteDesktopManager.Open(
        Target,
        Wanted,
        StreamKeyOf(Sender),
        SinkTo(Sender)
      );
      // Another monitor in the client's own window, which has the shape of the one it shows.
      if (Opened[1] && getPopoutWindow(Target)?.webContents.id === Sender.id) {
        await PopoutModule().ShapePopoutWindow(Target, Opened[1].ScreenNumber);
      }
      return Opened;
    }
  );

  RPC.handle('RemoteDesktop:Close', async (event: unknown, SessionID: unknown) => {
    const Sender = StreamSenderOf(event);
    if (Sender) RemoteDesktopManager.Close(SessionID, StreamKeyOf(Sender));
    return null;
  });

  RPC.handle(
    'RemoteDesktop:SetControl',
    async (event: unknown, SessionID: unknown, On: unknown) => {
      const Sender = StreamSenderOf(event);
      // Only a plain true takes control.
      if (Sender) RemoteDesktopManager.SetControl(SessionID, On === true, StreamKeyOf(Sender));
      return null;
    }
  );

  RPC.handle(
    'RemoteDesktop:SetQuality',
    async (event: unknown, SessionID: unknown, Quality: unknown) => {
      const Sender = StreamSenderOf(event);
      if (!Sender) return null;
      const Wanted = IPCValidation.RemoteDesktopQuality(Quality);
      if (Wanted) RemoteDesktopManager.SetQuality(SessionID, Wanted, StreamKeyOf(Sender));
      return null;
    }
  );

  RPC.handle('RemoteDesktop:SecureAttention', async (event: unknown, SessionID: unknown) => {
    const Sender = StreamSenderOf(event);
    if (Sender) RemoteDesktopManager.SecureAttention(SessionID, StreamKeyOf(Sender));
    return null;
  });

  RPC.on('RemoteDesktop:Input', (event, SessionID, Events) => {
    const Sender = StreamSenderOf(event);
    if (!Sender) return;
    const Valid = IPCValidation.RemoteDesktopInput(Events);
    if (Valid.length) RemoteDesktopManager.Input(SessionID, Valid, StreamKeyOf(Sender));
  });

  RPC.on('RemoteDesktop:Attention', (event, SessionID, How) => {
    const Sender = StreamSenderOf(event);
    const Known = How === 'active' || How === 'background' || How === 'hidden';
    if (Sender && Known) RemoteDesktopManager.SetAttention(SessionID, How, StreamKeyOf(Sender));
  });

  RPC.on('RemoteDesktop:Ack', (event, SessionID, Seq, Dropped) => {
    const Sender = StreamSenderOf(event);
    if (Sender && typeof Seq === 'number') {
      const Undrawn = typeof Dropped === 'number' && Dropped > 0 ? Dropped : 0;
      RemoteDesktopManager.Ack(SessionID, Seq, Undrawn, StreamKeyOf(Sender));
    }
  });

  RPC.on('RemoteDesktop:Keyframe', (event, SessionID) => {
    const Sender = StreamSenderOf(event);
    if (Sender) RemoteDesktopManager.RequestKeyframe(SessionID, StreamKeyOf(Sender));
  });
}

// A client in a window of its own (../remote-desktop-popout).
function registerPopout(): void {
  RPC.handle(
    'RemoteDesktop:PopOut',
    async (event: unknown, UUID: unknown, ScreenNumber: unknown): Promise<ResultTuple<boolean>> => {
      if (!StreamSenderOf(event)) return [DESKTOP_ONLY, null];
      if (!(await RemoteDesktopManager.IsEnabled())) {
        return [DescribeRemoteDesktopBlock('feature-disabled'), null];
      }
      let Target: string;
      let Screen: number | null;
      try {
        Target = IPCValidation.UUID(UUID);
        Screen = IPCValidation.RemoteDesktopOpenOptions({ ScreenNumber }).ScreenNumber;
      } catch (Err) {
        return [Message(Err, 'A client is required.'), null];
      }
      return PopoutModule().OpenPopoutWindow(Target, Screen);
    }
  );

  RPC.handle(
    'RemoteDesktop:TakeOver',
    async (event: unknown, UUID: unknown): Promise<ResultTuple<RemoteDesktopTakenOver>> => {
      const Sender = StreamSenderOf(event);
      if (!Sender) return [DESKTOP_ONLY, null];
      let Target: string;
      try {
        Target = IPCValidation.UUID(UUID);
      } catch (Err) {
        return [Message(Err, 'A client is required.'), null];
      }
      Windows.Track(Sender);
      return [null, RemoteDesktopManager.TakeOver(Target, StreamKeyOf(Sender), SinkTo(Sender))];
    }
  );
}

function registerWall(): void {
  // Something was opened in it from the wall's menu.
  RPC.handle(
    'RemoteDesktop:ShowMainWindow',
    async (event: unknown): Promise<ResultTuple<boolean>> => {
      if (!StreamSenderOf(event)) return [DESKTOP_ONLY, null];
      if (!hasMainWindow()) return [null, false];
      const Side = require('../side-window') as typeof import('../side-window');
      Side.BringToFront(getMainWindow()!);
      return [null, true];
    }
  );

  RPC.handle('RemoteDesktop:OpenWall', async (event: unknown): Promise<ResultTuple<boolean>> => {
    if (!StreamSenderOf(event)) return [DESKTOP_ONLY, null];
    if (!(await RemoteDesktopManager.IsEnabled())) {
      return [DescribeRemoteDesktopBlock('feature-disabled'), null];
    }
    const Wall = require('../remote-desktop-wall') as typeof import('../remote-desktop-wall');
    await Wall.OpenWallWindow();
    return [null, true];
  });

  RPC.handle(
    'RemoteDesktop:SetWall',
    async (event: unknown, Wall: unknown): Promise<ResultTuple<boolean>> => {
      const Sender = StreamSenderOf(event);
      if (!Sender) return [DESKTOP_ONLY, null];
      let Wanted: ReturnType<typeof IPCValidation.RemoteDesktopWall>;
      try {
        Wanted = IPCValidation.RemoteDesktopWall(Wall);
      } catch (Err) {
        return [Message(Err, 'That is not something the wall can show.'), null];
      }
      Windows.Track(Sender);
      RemoteDesktopManager.SetWall(
        StreamKeyOf(Sender),
        Wanted,
        (Still) => Post(Sender, 'RemoteDesktop:Still', Still),
        WatchVisibility(Sender)
      );
      return [null, true];
    }
  );
}

function register(): void {
  registerSession();
  registerPopout();
  registerWall();
}

export { register };
