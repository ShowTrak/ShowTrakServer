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
// A TLS connection that ends without one byte of a request having come through
// it is reported (OnAbandoned). That is what a client does that pinned a
// different certificate: it sees this server's, and hangs up. Depending on the
// TLS version the server sees that as a failed handshake or as a finished one
// followed by nothing, so both count. Something that merely probes the port
// looks the same, which is for whoever is told to weigh (see
// ./certificate-refusals).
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
// Clients that want TLS and cannot have it come back every few seconds; that they
// cannot is said once a minute.
const TLS_FAILURE_LOG_INTERVAL_MS = 60_000;

type ConnectionListener = (Socket: net.Socket) => void;

export interface SecureListenerOptions {
  /** The certificate and key to serve. Called once, on the first TLS connection. */
  GetCredentials: () => { Certificate: string; PrivateKey: string };
  FirstByteTimeoutMs?: number;
  /**
   * A TLS connection from this address ended before any request came through
   * it. The address is as the socket gave it (IPv4 may be `::ffff:`-mapped).
   */
  OnAbandoned?: (RemoteAddress: string) => void;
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

  // TLS connections that have not been seen to carry anything yet, by the
  // remote address and port they came from. The TLS server hands back its own
  // socket for a finished handshake, and this is how it is matched to the
  // connection it was made on.
  const Unproven = new Map<string, { Secured: tls.TLSSocket | null }>();
  const PeerKey = (Socket: net.Socket): string | null =>
    Socket.remoteAddress ? `${Socket.remoteAddress}|${Socket.remotePort}` : null;

  let TlsServer: tls.Server | null = null;
  let LastFailureLoggedAt = -Infinity;
  const GetTlsServer = (): tls.Server | null => {
    if (TlsServer) return TlsServer;
    try {
      const { Certificate, PrivateKey } = Options.GetCredentials();
      TlsServer = tls.createServer({ cert: Certificate, key: PrivateKey, minVersion: 'TLSv1.2' });
    } catch (Err) {
      // Plain connections keep working, and this encrypted one is refused. The
      // next one tries again: what stopped it may have been over in a moment.
      const Now = Date.now();
      if (Now - LastFailureLoggedAt >= TLS_FAILURE_LOG_INTERVAL_MS) {
        LastFailureLoggedAt = Now;
        Logger.error('Encrypted connections are unavailable: failed to set up TLS:', Err);
      }
      return null;
    }
    TlsServer.on('secureConnection', (Secured: tls.TLSSocket) => {
      const Key = PeerKey(Secured);
      const Entry = Key ? Unproven.get(Key) : undefined;
      if (Entry) Entry.Secured = Secured;
      DeliverToHttp(Secured);
    });
    // A failed handshake (a port scan, a client with the wrong pin) is the
    // peer's problem, and its closing is where it is counted. Closing it is up
    // to us: a bare TLS server only reports one that failed or ran out of time
    // (an HTTPS server closes it), and a peer that had stopped half way would
    // otherwise keep its socket open here for good.
    TlsServer.on('tlsClientError', (Err: Error & { code?: string }, Secured: tls.TLSSocket) => {
      Logger.debug('TLS handshake failed:', Err.code || Err.message);
      Secured.destroy();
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
      // An HTTP server takes its connections half-open (it finishes a
      // response after the peer has stopped sending), and the TLS socket made
      // on one inherits that. During a handshake nothing would ever finish:
      // a peer that hung up part way (which is what a client with another
      // pin does in TLS 1.3) left its socket open here until the handshake
      // timeout, two minutes later. A TLS connection cannot be half closed in
      // any useful way, so it is not taken that way, as with any HTTPS server.
      Socket.allowHalfOpen = false;
      const Key = Options.OnAbandoned ? PeerKey(Socket) : null;
      if (Key) {
        const Address = Socket.remoteAddress as string;
        const Entry: { Secured: tls.TLSSocket | null } = { Secured: null };
        Unproven.set(Key, Entry);
        Socket.once('close', () => {
          if (Unproven.get(Key) === Entry) Unproven.delete(Key);
          // Counted in what was decrypted, so the handshake itself is nothing.
          if (Entry.Secured && Entry.Secured.bytesRead > 0) return;
          try {
            Options.OnAbandoned?.(Address);
          } catch (Err) {
            Logger.error('Failed to note an abandoned TLS connection:', Err);
          }
        });
      }
      Tls.emit('connection', Socket);
    });
  });
}
