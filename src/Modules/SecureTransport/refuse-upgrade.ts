// The answer to somebody who asks for a connection beside the main one, and may not
// have it.
import type { Duplex } from 'stream';

const STATUS_TEXT = { 400: 'Bad Request', 401: 'Unauthorized' } as const;

export function RefuseUpgrade(Socket: Duplex, Status: keyof typeof STATUS_TEXT): void {
  const Text = STATUS_TEXT[Status];
  Socket.on('error', () => Socket.destroy());
  Socket.once('finish', () => Socket.destroy());
  Socket.end(
    `HTTP/1.1 ${Status} ${Text}\r\nConnection: close\r\nContent-Type: text/plain\r\n` +
      `Content-Length: ${Buffer.byteLength(Text)}\r\n\r\n${Text}`
  );
}
