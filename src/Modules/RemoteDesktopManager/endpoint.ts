// The stream endpoint: where a client's picture source connects, on the port
// everything else uses (docs/remote-desktop.md in the shared protocol).
//
// Loaded on the first request for it (see ./index), so that a server nobody uses
// Remote Desktop on never does. Anyone on the network can reach it, and all it
// takes from a stranger is one request header.
//
// Socket.IO listens for upgrades on the same HTTP server. It closes one it does
// not know after a second, unless something was answered by then, which is why
// everything here is answered on the spot.
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer, type WebSocket } from 'ws';

import { CreateLogger } from '../Logger';
import { IsEncryptedSocket } from '../SecureTransport/listener';
import { REMOTE_DESKTOP_MAX_FRAME_BYTES } from '../SocketValidation/remote-desktop-payloads';

const Logger = CreateLogger('RemoteDesktop');

// Whatever knocks here without a token may do so all day.
const REFUSAL_LOG_INTERVAL_MS = 10_000;

const STATUS_TEXT: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized' };

function Refuse(Socket: Duplex, Status: number): void {
  const Text = STATUS_TEXT[Status];
  Socket.on('error', () => Socket.destroy());
  Socket.once('finish', () => Socket.destroy());
  Socket.end(
    `HTTP/1.1 ${Status} ${Text}\r\nConnection: close\r\nContent-Type: text/plain\r\n` +
      `Content-Length: ${Buffer.byteLength(Text ?? '')}\r\n\r\n${Text}`
  );
}

export interface StreamEndpoint {
  Handle(Request: IncomingMessage, Socket: Duplex, Head: Buffer): void;
}

/**
 * `Claim` spends a token, and says which session it was for; `Attach` is given the
 * connection for it.
 */
export function CreateStreamEndpoint(Options: {
  Claim(Token: string): string | null;
  Attach(SessionID: string, Connection: WebSocket): void;
}): StreamEndpoint {
  let LastLoggedAt = -Infinity;
  const NoteRefusal = (Request: IncomingMessage, Why: string) => {
    const Now = Date.now();
    if (Now - LastLoggedAt < REFUSAL_LOG_INTERVAL_MS) return;
    LastLoggedAt = Now;
    Logger.warn(
      `Refused a Remote Desktop stream from ${Request.socket.remoteAddress ?? 'unknown'}: ${Why}`
    );
  };

  // The session each accepted request was for.
  const Claimed = new WeakMap<IncomingMessage, string>();
  const Server = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: REMOTE_DESKTOP_MAX_FRAME_BYTES,
    // Asked last, once everything else about the request was found to be in order,
    // so a request that could never have worked does not spend the token. False is
    // answered with 401.
    verifyClient: ({ req }: { req: IncomingMessage }) => {
      const Token = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      const SessionID = Token ? Options.Claim(Token) : null;
      if (!SessionID) {
        NoteRefusal(req, 'no session is waiting for it');
        return false;
      }
      Claimed.set(req, SessionID);
      return true;
    },
  });

  return {
    Handle(Request, Socket, Head) {
      if (!IsEncryptedSocket(Request.socket)) {
        NoteRefusal(Request, 'the connection is not encrypted');
        Refuse(Socket, 400);
        return;
      }
      // A small message (a pointer move, an acknowledgement) must not wait to be
      // sent with the next one.
      Request.socket.setNoDelay(true);
      Server.handleUpgrade(Request, Socket, Head, (Connection) => {
        const SessionID = Claimed.get(Request);
        if (SessionID) Options.Attach(SessionID, Connection);
        else Connection.terminate();
      });
    },
  };
}
