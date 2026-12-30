// A Remote Desktop session as this server keeps it (./index), and the two ends it has:
// a client's connection, and one desktop window.
import type { WebSocket } from 'ws';

import type {
  RemoteDesktopAttention,
  RemoteDesktopAvailability,
  RemoteDesktopEventPush,
  RemoteDesktopExitPush,
  RemoteDesktopFramePush,
  RemoteDesktopOpenRequest,
  RemoteDesktopOpenResult,
  RemoteDesktopPreset,
  RemoteDesktopQuality,
  RemoteDesktopStillRequest,
  RemoteDesktopStillResult,
} from '@showtrak/protocol';
import type { SessionRecord } from './audit';
import type { SessionReport } from './session-report';
import type { RemoteDesktopStream, StreamEvent } from './stream';

/** The part of a client's socket this module uses. */
export interface RemoteDesktopSocket {
  id: string;
  UUID: string;
  connected: boolean;
  /** Encrypted, with the key on record for this client (see Server/client-namespace-context). */
  Proven: boolean;
  Blocked: boolean;
  emit(event: 'RemoteDesktopClose', SessionID: string): unknown;
  timeout(ms: number): {
    emit(
      event: 'RemoteDesktopOpen',
      Request: RemoteDesktopOpenRequest,
      Callback: (Err: Error | null, Result: RemoteDesktopOpenResult) => void
    ): unknown;
    emit(
      event: 'RemoteDesktopStill',
      Request: RemoteDesktopStillRequest,
      Callback: (Err: Error | null, Result: RemoteDesktopStillResult) => void
    ): unknown;
  };
}

/** Where a session's frames, events and end are delivered: one desktop window. */
export interface RemoteDesktopSink {
  Frame(Frame: RemoteDesktopFramePush): void;
  Event(Event: RemoteDesktopEventPush): void;
  Exit(Exit: RemoteDesktopExitPush): void;
}

export interface Session extends SessionRecord {
  ID: string;
  Socket: RemoteDesktopSocket;
  /** Whoever opened it (one desktop window), so its sessions can be closed with it. */
  Owner: string;
  Sink: RemoteDesktopSink;
  Quality: RemoteDesktopQuality;
  /** How closely its window is being watched. */
  Attention: RemoteDesktopAttention;
  /** What the client was asked to start with. */
  StartPreset: RemoteDesktopPreset;
  /** The picture source's connection, held until the window knows of the session. */
  Connection: WebSocket | null;
  Stream: RemoteDesktopStream | null;
  /**
   * The last of each thing the stream says about itself, for a window that the session
   * moves to: it was told to another one.
   */
  Said: Map<StreamEvent['Type'], StreamEvent>;
  /** Its window is new to the stream, and can use nothing before the next key frame. */
  NeedsKeyFrame: boolean;
  /** The window has been told of the session: what comes now, it understands. */
  Ready: boolean;
  /** The operator asked for control and has not let go of it. */
  WantsControl: boolean;
  /** The client said it is replaying input. Nothing is sent before it does. */
  InControl: boolean;
  /** Taking control was recorded for the operator's last request for it. */
  ControlRecorded: boolean;
  Deadline: NodeJS.Timeout | null;
  /** What it was like, for the log. */
  Report: SessionReport;
}

export interface Offer {
  Socket: RemoteDesktopSocket;
  Availability: RemoteDesktopAvailability;
}
