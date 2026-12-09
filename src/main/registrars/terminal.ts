// IPC registrar: the Live Terminal, desktop side (see TerminalManager).
//
// Desktop only. A session streams to the one window that opened it, so every
// request needs a sender; the Web UI and ShowTrak Remote have none (the shared
// rpc bridge passes a null event) and are refused here, as well as by their
// allowlists, which do not include these channels.

import type { ResultTuple, TerminalSessionView } from '@showtrak/protocol';
import { Manager as IPCValidation } from '../../Modules/IPCValidation';
import { Manager as TerminalManager } from '../../Modules/TerminalManager';
import { RPC } from '../rpc';
import { CreateStreamTracker, StreamKeyOf, StreamSenderOf } from '../ipc/desktop-streams';

// A reload or a destroyed window never sends Close, and a shell must not be
// left running for a window that is no longer there.
const Windows = CreateStreamTracker((Key) => TerminalManager.CloseOwnedBy(Key));

const DESKTOP_ONLY = 'Live Terminal is only available in the ShowTrak Server window.';

function register(): void {
  RPC.handle(
    'Terminal:Open',
    async (
      event: unknown,
      UUID: unknown,
      Options: unknown
    ): Promise<ResultTuple<TerminalSessionView>> => {
      const Sender = StreamSenderOf(event);
      if (!Sender) return [DESKTOP_ONLY, null];
      let Target: string;
      try {
        Target = IPCValidation.UUID(UUID);
      } catch (Err) {
        return [Err instanceof Error ? Err.message : 'A client is required.', null];
      }
      const Wanted =
        Options && typeof Options === 'object' ? (Options as Record<string, unknown>) : {};
      const Shell = typeof Wanted.Shell === 'string' && Wanted.Shell ? Wanted.Shell : null;
      Windows.Track(Sender);
      return TerminalManager.Open(
        Target,
        { Shell, Cols: Number(Wanted.Cols), Rows: Number(Wanted.Rows) },
        StreamKeyOf(Sender),
        {
          Output: (SessionID, Data) => {
            if (Sender.isDestroyed()) throw new Error('Sender destroyed');
            Sender.send('Terminal:Output', { SessionID, Data });
          },
          Exit: (Exit) => {
            if (Sender.isDestroyed()) return;
            Sender.send('Terminal:Exit', Exit);
          },
        }
      );
    }
  );

  RPC.handle('Terminal:Write', async (event: unknown, SessionID: unknown, Data: unknown) => {
    const Sender = StreamSenderOf(event);
    if (Sender) TerminalManager.Input(SessionID, Data, StreamKeyOf(Sender));
    return null;
  });

  RPC.handle(
    'Terminal:Resize',
    async (event: unknown, SessionID: unknown, Cols: unknown, Rows: unknown) => {
      const Sender = StreamSenderOf(event);
      if (Sender) TerminalManager.Resize(SessionID, Cols, Rows, StreamKeyOf(Sender));
      return null;
    }
  );

  RPC.handle('Terminal:Ack', async (event: unknown, SessionID: unknown, Chars: unknown) => {
    const Sender = StreamSenderOf(event);
    if (Sender) TerminalManager.Ack(SessionID, Chars, StreamKeyOf(Sender));
    return null;
  });

  RPC.handle('Terminal:Close', async (event: unknown, SessionID: unknown) => {
    const Sender = StreamSenderOf(event);
    if (Sender) TerminalManager.Close(SessionID, StreamKeyOf(Sender));
    return null;
  });
}

export { register };
