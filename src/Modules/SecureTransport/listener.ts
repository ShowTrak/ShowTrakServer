// TLS and plain HTTP on one port.
//
// A TLS connection always opens with a handshake record, whose first byte is
// 0x16; no HTTP request can start with that byte. So the first byte of every
// new connection says which it is, and both can share the port the server has
// always listened on:
//
//   0x16      -> hand the socket to a TLS server, and give the decrypted stream
//                it produces to the HTTP server
//   otherwise -> give the socket to the HTTP server untouched
//
// Either way the SAME http.Server (and so the same Express app and Socket.IO
// server) answers, and a request can tell which it came by from
// `req.socket.encrypted`. Listening, closing and bind errors stay on the HTTP
// server exactly as before; only what happens to a freshly accepted socket
// changes.
//
// The certificate is asked for on the first TLS connection, not when this is
// attached, so a server nobody connects to over TLS never touches its key.
import tls from 'tls';
import type http from 'http';
import type net from 'net';

import { CreateLogger } from '../Logger';

const Logger = CreateLogger('SecureTransport');

const TLS_HANDSHAKE_RECORD = 0x16;
// A connection that never sends its first byte is dropped after this long. The
// HTTP server allows a minute for request headers; this is the same patience
// applied one step earlier.
const FIRST_BYTE_TIMEOUT_MS = 60_000;

type ConnectionListener = (Socket: net.Socket) => void;

export interface SecureListenerOptions {
  /** The certificate and key to serve. Called once, on the first TLS connection. */
  GetCredentials: () => { Certificate: string; PrivateKey: string };
  FirstByteTimeoutMs?: number;
}

/** True for a request or socket that arrived over TLS. */
export function IsEncryptedSocket(Socket: unknown): boolean {
  return !!(Socket && (Socket as { encrypted?: unknown }).encrypted);
}

/**
 * Make an HTTP server answer TLS on its own port as well. Call it once, before
 * the server starts listening.
 */
export function AttachSecureListener(Server: http.Server, Options: SecureListenerOptions): void {
  // The HTTP server's own handling of a new connection, taken off the event so
  // a socket only reaches it once we know what it is.
  const HttpListeners = Server.listeners('connection') as ConnectionListener[];
  Server.removeAllListeners('connection');
  const DeliverToHttp: ConnectionListener = (Socket) => {
    for (const Listener of HttpListeners) Listener.call(Server, Socket);
  };

  let TlsServer: tls.Server | null = null;
  let TlsUnavailable = false;
  const GetTlsServer = (): tls.Server | null => {
    if (TlsServer || TlsUnavailable) return TlsServer;
    try {
      const { Certificate, PrivateKey } = Options.GetCredentials();
      TlsServer = tls.createServer({ cert: Certificate, key: PrivateKey, minVersion: 'TLSv1.2' });
    } catch (Err) {
      // Plain connections keep working; encrypted ones are refused until restart.
      TlsUnavailable = true;
      Logger.error('Encrypted connections are unavailable: failed to set up TLS:', Err);
      return null;
    }
    TlsServer.on('secureConnection', DeliverToHttp);
    // A failed handshake (a port scan, a client with the wrong pin) is the
    // peer's problem. The socket is already being torn down.
    TlsServer.on('tlsClientError', (Err: Error & { code?: string }) => {
      Logger.debug('TLS handshake failed:', Err.code || Err.message);
    });
    return TlsServer;
  };

  Server.on('connection', (Socket: net.Socket) => {
    const Timeout = setTimeout(
      () => Socket.destroy(),
      Options.FirstByteTimeoutMs ?? FIRST_BYTE_TIMEOUT_MS
    );
    if (typeof Timeout.unref === 'function') Timeout.unref();
    const OnEarlyError = () => Socket.destroy();
    const Settle = () => {
      clearTimeout(Timeout);
      Socket.removeListener('error', OnEarlyError);
      Socket.removeListener('close', Settle);
    };
    Socket.once('error', OnEarlyError);
    Socket.once('close', Settle);
    Socket.once('readable', () => {
      Settle();
      const First = Socket.read(1) as Buffer | null;
      // 'readable' with nothing to read is the peer closing before it sent anything.
      if (!First || !First.length) {
        Socket.destroy();
        return;
      }
      Socket.unshift(First);
      if (First[0] !== TLS_HANDSHAKE_RECORD) {
        DeliverToHttp(Socket);
        return;
      }
      const Tls = GetTlsServer();
      if (!Tls) {
        Socket.destroy();
        return;
      }
      Tls.emit('connection', Socket);
    });
  });
}
