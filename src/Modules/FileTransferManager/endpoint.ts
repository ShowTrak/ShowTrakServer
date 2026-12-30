// Where a client connects for a file transfer, on the port everything else uses.
//
// Loaded on the first request for it. Anyone on the network can reach it, and all it
// takes from a stranger is one request header. Answered on the spot, or Socket.IO, which
// hears of every upgrade on this port, would close the connection.
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { AcceptFileStream, FileStreamToken } from '@showtrak/protocol/file-transfer';

import { CreateLogger } from '../Logger';
import { IsEncryptedSocket } from '../SecureTransport/listener';
import { RefuseUpgrade } from '../SecureTransport/refuse-upgrade';

const Logger = CreateLogger('FileTransfer');

// Whatever knocks here without a token may do so all day.
const REFUSAL_LOG_INTERVAL_MS = 10_000;
let LastLoggedAt = -Infinity;

function NoteRefusal(Request: IncomingMessage, Why: string): void {
  const Now = Date.now();
  if (Now - LastLoggedAt < REFUSAL_LOG_INTERVAL_MS) return;
  LastLoggedAt = Now;
  Logger.warn(`Refused a file transfer from ${Request.socket.remoteAddress ?? 'unknown'}: ${Why}`);
}

/** `Claim` spends a token, and says which transfer it was for. */
export function HandleFileUpgrade(
  Request: IncomingMessage,
  Socket: Duplex,
  Head: Buffer,
  Claim: (Token: string) => string | null
): { TransferID: string; Stream: Duplex } | null {
  if (!IsEncryptedSocket(Request.socket)) {
    NoteRefusal(Request, 'the connection is not encrypted');
    RefuseUpgrade(Socket, 400);
    return null;
  }
  const Token = FileStreamToken(Request);
  const TransferID = Token ? Claim(Token) : null;
  if (!TransferID) {
    NoteRefusal(Request, 'no transfer is waiting for it');
    RefuseUpgrade(Socket, 401);
    return null;
  }
  return { TransferID, Stream: AcceptFileStream(Socket, Head) };
}
