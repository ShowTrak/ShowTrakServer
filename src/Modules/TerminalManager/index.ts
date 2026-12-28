// TerminalManager
// The server half of the Live Terminal: an interactive shell on a client,
// driven from this server's desktop window (Client 3.32.0+).
//
// A session is relayed, not run, here: keystrokes go to the client's socket,
// output comes back and is handed to whoever opened the session. This module
// decides whether one may be opened, keeps track of the ones that are, and
// makes sure each ends when it should:
//
//   - only when the feature is on in Settings, the client said it can, and its
//     connection is encrypted (everything typed crosses that wire) and proven
//     to be the client's: the key it presented is the one on record for it;
//   - one session per client; opening another ends the first;
//   - a session ends with the client's connection, with the window that opened
//     it, and when the feature is switched off.
//
// Opening and closing are recorded in the audit log, with how long the session
// lasted. What was typed and what came back are not recorded anywhere.
import { randomUUID } from 'crypto';

import type {
  ClientTerminalView,
  Result,
  TerminalAvailability,
  TerminalExitInfo,
  TerminalExitPush,
  TerminalOpenRequest,
  TerminalOpenResult,
  TerminalSessionView,
  TerminalShell,
} from '@showtrak/protocol';
import {
  DescribeTerminalBlock,
  DescribeTerminalExit,
  GetTerminalBlockReason,
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_INPUT_CHARS,
  TERMINAL_MAX_ROWS,
  TERMINAL_SETTING_KEY,
} from '../../common/terminal';
import { RecordAction } from '../AuditLog/edits';
import { Entity, Line } from '../AuditLog/message';
import { CurrentAuditSource, RunWithAuditSource } from '../AuditLog/source';
import { ClientDisplayName } from '../AuditLog/status';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ClientManager } from '../ClientManager';
import { CreateLogger } from '../Logger';
import { Manager as SettingsManager } from '../SettingsManager';
import { AuditStep } from '../Shared/audit-names';
import { Fail, Ok } from '../Utils';

const Logger = CreateLogger('TerminalManager');

// How long a client gets to start the shell and say so.
const OPEN_TIMEOUT_MS = 10_000;
// The same for a shell with administrator rights: the client may have to start
// its helper first, and gives that up to 35 seconds, a second try included.
const OPEN_ELEVATED_TIMEOUT_MS = 40_000;

/** The part of a client's socket this module uses. */
export interface TerminalSocket {
  id: string;
  UUID: string;
  connected: boolean;
  /** Encrypted, with the key on record for this client (see Server/client-namespace-context). */
  Proven: boolean;
  Blocked: boolean;
  emit(event: 'TerminalInput', SessionID: string, Data: string): unknown;
  emit(event: 'TerminalResize', SessionID: string, Cols: number, Rows: number): unknown;
  emit(event: 'TerminalAck', SessionID: string, Chars: number): unknown;
  emit(event: 'TerminalClose', SessionID: string): unknown;
  timeout(ms: number): {
    emit(
      event: 'TerminalOpen',
      Request: TerminalOpenRequest,
      Callback: (Err: Error | null, Result: TerminalOpenResult) => void
    ): unknown;
  };
}

/** Where a session's output and its end are delivered. */
export interface TerminalSessionSink {
  Output(SessionID: string, Data: string): void;
  Exit(Exit: TerminalExitPush): void;
}

interface Session {
  ID: string;
  UUID: string;
  Socket: TerminalSocket;
  Shell: TerminalShell;
  /** Whoever opened it (one desktop window), so its sessions can be closed with it. */
  Owner: string;
  Sink: TerminalSessionSink;
  StartedAt: number;
  ClientName: string;
  AuditSource: string | null;
  /** Whether its opening is in the audit log: only then is its end. */
  Recorded: boolean;
}

interface Offer {
  Socket: TerminalSocket;
  Availability: TerminalAvailability;
}

// What each client's live connection last said it can offer: a proven one, which
// is the offer in force and the only connection a session is ever opened on.
const Offers = new Map<string, Offer>();
// And what a connection that is not proven said (a plain one, or one with a
// different key from the one on record). Kept apart, so that it can neither
// take a proven connection's offer over nor withdraw it; it is only shown, as
// no terminal, while no proven connection has spoken.
const UnprovenOffers = new Map<string, Offer>();
const Sessions = new Map<string, Session>();
// One session per client.
const SessionByClient = new Map<string, string>();
// Clients with an open request still waiting on the client's answer, and the
// session it is for.
const Opening = new Map<string, string>();

async function FeatureEnabled(): Promise<boolean> {
  // On unless switched off: a setting that cannot be read is not a "no".
  return (await SettingsManager.GetValue(TERMINAL_SETTING_KEY)) !== false;
}

function ToView(UUID: string): ClientTerminalView | null {
  const Offer = Offers.get(UUID) || UnprovenOffers.get(UUID);
  if (!Offer) return null;
  const { Availability } = Offer;
  // Whatever the client says, a connection that is not encrypted, or not proven
  // to be the client's, gets no terminal. Clients and the other apps know that
  // as 'unencrypted'; this server's own wording tells the two apart (see
  // common/key-change).
  const Proven = Offer.Socket.Proven && !Offer.Socket.Blocked;
  const Available = Availability.Available && Proven;
  return {
    Available,
    Reason: Available
      ? null
      : !Proven
        ? 'unencrypted'
        : Availability.Reason === 'disabled'
          ? 'client-disabled'
          : Availability.Reason === 'unencrypted'
            ? 'unencrypted'
            : 'unsupported',
    Shells: Available ? Availability.Shells : [],
    Active: SessionByClient.has(UUID),
  };
}

function PublishView(UUID: string): void {
  ClientManager.SetTerminal(UUID, ToView(UUID)).catch((Err: unknown) =>
    Logger.error('Failed to record terminal availability:', Err)
  );
}

function FormatDuration(Ms: number): string {
  const Seconds = Math.max(0, Math.round(Ms / 1000));
  const Minutes = Math.floor(Seconds / 60);
  const Hours = Math.floor(Minutes / 60);
  if (Hours > 0) return `${Hours}h ${Minutes % 60}m`;
  if (Minutes > 0) return `${Minutes}m ${Seconds % 60}s`;
  return `${Seconds}s`;
}

function RecordOpened(Entry: Session): Promise<void> {
  const Elevated = Entry.Shell.Elevated === true;
  return AuditStep(() => {
    RecordAction({
      EntityType: 'client',
      EntityID: Entry.UUID,
      EntityName: Entry.ClientName,
      Summary: Line(
        Elevated ? 'Opened an administrator terminal on ' : 'Opened a terminal on ',
        Entity(Entry.ClientName)
      ),
      Details: Elevated
        ? [`Shell: ${Entry.Shell.Label}`, 'Administrator rights: yes']
        : [`Shell: ${Entry.Shell.Label}`],
      Severity: 'warning',
    });
  });
}

function RecordClosed(Entry: Session, Exit: TerminalExitPush): Promise<void> {
  const Record = () =>
    AuditStep(() => {
      RecordAction({
        EntityType: 'client',
        EntityID: Entry.UUID,
        EntityName: Entry.ClientName,
        Summary: Line(
          Entry.Shell.Elevated === true
            ? 'Administrator terminal session on '
            : 'Terminal session on ',
          Entity(Entry.ClientName),
          ' ended'
        ),
        Details: [
          `Duration: ${FormatDuration(Date.now() - Entry.StartedAt)}`,
          DescribeTerminalExit(Exit),
        ],
      });
    });
  // The end usually arrives from the client, outside any request: attribute it
  // to the surface that opened the session.
  return Entry.AuditSource ? RunWithAuditSource(Entry.AuditSource, Record) : Record();
}

// Forget a session and tell whoever opened it. `TellClient` when the client has
// not ended it itself and is still there to be told.
// Resolves once the end is in the audit log.
function End(Entry: Session, Info: TerminalExitInfo, TellClient: boolean): Promise<void> {
  if (Sessions.get(Entry.ID) !== Entry) return Promise.resolve();
  Sessions.delete(Entry.ID);
  if (SessionByClient.get(Entry.UUID) === Entry.ID) SessionByClient.delete(Entry.UUID);
  // Over before the client answered: another may be opened without waiting for that.
  if (Opening.get(Entry.UUID) === Entry.ID) Opening.delete(Entry.UUID);
  if (TellClient && Entry.Socket.connected) {
    try {
      Entry.Socket.emit('TerminalClose', Entry.ID);
    } catch (Err) {
      Logger.warn('Failed to tell a client to close its terminal:', Err);
    }
  }
  const Exit: TerminalExitPush = {
    SessionID: Entry.ID,
    ExitCode: Info.ExitCode ?? null,
    Signal: Info.Signal ?? null,
    Reason: Info.Reason ?? null,
  };
  Logger.log(
    `Terminal session on ${Entry.UUID} ended after ${FormatDuration(Date.now() - Entry.StartedAt)}` +
      (Exit.Reason ? ` (${Exit.Reason})` : '')
  );
  try {
    Entry.Sink.Exit(Exit);
  } catch {
    // The window that opened it has gone; there is nobody to tell.
  }
  PublishView(Entry.UUID);
  if (!Entry.Recorded) return Promise.resolve();
  return RecordClosed(Entry, Exit).catch((Err: unknown) => {
    Logger.error('Failed to record the end of a terminal session:', Err);
  });
}

function EndByReason(Entry: Session, Reason: string): Promise<void> {
  return End(Entry, { ExitCode: null, Signal: null, Reason }, true);
}

function Owned(SessionID: unknown, Owner: string): Session | null {
  const Entry = typeof SessionID === 'string' ? Sessions.get(SessionID) : undefined;
  return Entry && Entry.Owner === Owner ? Entry : null;
}

function ClampSize(Value: unknown, Min: number, Max: number, Fallback: number): number {
  const Parsed = Math.floor(Number(Value));
  if (!Number.isFinite(Parsed)) return Fallback;
  return Math.min(Max, Math.max(Min, Parsed));
}

// The setting changed: switching the feature off ends what is open.
BroadcastManager.on('TerminalSettingChanged', () => {
  FeatureEnabled()
    .then((Enabled) => {
      if (Enabled) return;
      for (const Entry of [...Sessions.values()]) void EndByReason(Entry, 'feature-disabled');
    })
    .catch((Err: unknown) => Logger.error('Failed to apply the Live Terminal setting:', Err));
});

// The client list was loaded again: its entries have not heard what the clients
// already connected offer. Sent once each client is shown as online again, or this would
// announce it as gone.
BroadcastManager.on('ClientConnectionsRestored', () => {
  for (const UUID of new Set([...Offers.keys(), ...UnprovenOffers.keys()])) PublishView(UUID);
});

export const Manager = {
  // --- From a client's socket ------------------------------------------------

  /** A client said what it can offer on this connection. */
  SetAvailability(Socket: TerminalSocket, Availability: TerminalAvailability): void {
    (Socket.Proven ? Offers : UnprovenOffers).set(Socket.UUID, { Socket, Availability });
    // A client that withdraws the offer has already ended the shell; this is
    // for the one that could not say so.
    if (!Availability.Available) {
      const Entry = Sessions.get(SessionByClient.get(Socket.UUID) || '');
      if (Entry && Entry.Socket === Socket) {
        void EndByReason(
          Entry,
          Availability.Reason === 'disabled' ? 'disabled' : 'client-disconnected'
        );
      }
    }
    PublishView(Socket.UUID);
  },

  /** Output from a client. Dropped unless it is for a session on that very connection. */
  HandleOutput(Socket: TerminalSocket, SessionID: string, Data: string): void {
    const Entry = Sessions.get(SessionID);
    if (!Entry || Entry.Socket !== Socket) return;
    try {
      Entry.Sink.Output(SessionID, Data);
    } catch {
      // Nobody is watching any more: the window closed without saying so.
      void EndByReason(Entry, 'window-closed');
    }
  },

  /** A client said a session is over. */
  HandleExit(Socket: TerminalSocket, SessionID: string, Info: TerminalExitInfo): void {
    const Entry = Sessions.get(SessionID);
    if (!Entry || Entry.Socket !== Socket) return;
    void End(Entry, Info, false);
  },

  /** A client's connection closed. Its sessions go with it. */
  HandleDisconnect(Socket: TerminalSocket): void {
    for (const Entry of [...Sessions.values()]) {
      if (Entry.Socket === Socket) {
        void End(Entry, { ExitCode: null, Signal: null, Reason: 'client-disconnected' }, false);
      }
    }
    let Said = false;
    for (const Held of [Offers, UnprovenOffers]) {
      if (Held.get(Socket.UUID)?.Socket !== Socket) continue;
      Held.delete(Socket.UUID);
      Said = true;
    }
    if (Said) PublishView(Socket.UUID);
  },

  // --- From the operator -----------------------------------------------------

  async Open(
    UUID: string,
    Options: { Shell?: string | null; Cols: number; Rows: number },
    Owner: string,
    Sink: TerminalSessionSink
  ): Promise<Result<TerminalSessionView>> {
    const [Err, Client] = await ClientManager.Get(UUID);
    if (Err) return Fail(Err);
    if (!Client) return Fail('Client not found.');
    const Blocked = GetTerminalBlockReason(
      {
        Online: Client.Online,
        Integrated: Client.Integrated,
        Terminal: ToView(UUID),
        EncryptionKeyChange: Client.EncryptionKeyChange,
      },
      await FeatureEnabled()
    );
    if (Blocked) return Fail(DescribeTerminalBlock(Blocked));
    const Offer = Offers.get(UUID);
    if (!Offer || !Offer.Socket.connected) return Fail(DescribeTerminalBlock('offline'));
    const { Socket } = Offer;

    const Shell =
      Options.Shell === undefined || Options.Shell === null || Options.Shell === ''
        ? null
        : Options.Shell;
    // The shell asked for by name, or the client's default (its first).
    const Offered =
      Shell === null
        ? Offer.Availability.Shells[0]
        : Offer.Availability.Shells.find((Known) => Known.ID === Shell);
    if (Shell !== null && !Offered) {
      return Fail('That shell is not available on this client.');
    }
    if (Opening.has(UUID)) return Fail('A terminal is already being opened on this client.');

    const Existing = Sessions.get(SessionByClient.get(UUID) || '');
    if (Existing) void EndByReason(Existing, 'replaced');

    const SessionID = `t${randomUUID().replace(/-/g, '')}`;
    const Request: TerminalOpenRequest = {
      SessionID,
      Shell,
      Cols: ClampSize(Options.Cols, 2, TERMINAL_MAX_COLS, 80),
      Rows: ClampSize(Options.Rows, 1, TERMINAL_MAX_ROWS, 24),
    };

    // Registered before the client answers: its first output can arrive in the
    // same breath as the answer, and must find the session.
    const Entry: Session = {
      ID: SessionID,
      UUID,
      Socket,
      Shell: Offered ? { ...Offered } : { ID: Shell || 'default', Label: 'Shell' },
      Owner,
      Sink,
      StartedAt: Date.now(),
      ClientName: ClientDisplayName(Client),
      AuditSource: CurrentAuditSource(),
      Recorded: false,
    };
    Sessions.set(SessionID, Entry);
    SessionByClient.set(UUID, SessionID);
    Opening.set(UUID, SessionID);

    const Forget = () => {
      if (Sessions.get(SessionID) === Entry) Sessions.delete(SessionID);
      if (SessionByClient.get(UUID) === SessionID) SessionByClient.delete(UUID);
    };

    const OpenTimeoutMs = Offered?.Elevated === true ? OPEN_ELEVATED_TIMEOUT_MS : OPEN_TIMEOUT_MS;
    let Answer: TerminalOpenResult;
    try {
      Answer = await new Promise<TerminalOpenResult>((Resolve) => {
        Socket.timeout(OpenTimeoutMs).emit('TerminalOpen', Request, (TimeoutErr, Reply) => {
          if (TimeoutErr) {
            Resolve({ Ok: false, Error: 'The client did not answer in time.' });
            return;
          }
          Resolve(
            Reply && typeof Reply === 'object'
              ? Reply
              : { Ok: false, Error: 'The client gave no usable answer.' }
          );
        });
      });
    } catch (EmitErr) {
      Answer = { Ok: false, Error: EmitErr instanceof Error ? EmitErr.message : String(EmitErr) };
    } finally {
      if (Opening.get(UUID) === SessionID) Opening.delete(UUID);
    }

    if (!Answer.Ok) {
      // A client that answered late may have started the shell anyway.
      const StillOurs = Sessions.get(SessionID) === Entry;
      Forget();
      if (StillOurs && Socket.connected) Socket.emit('TerminalClose', SessionID);
      const Reason = typeof Answer.Error === 'string' && Answer.Error ? Answer.Error : 'Unknown';
      Logger.warn(`Terminal on ${UUID} did not open: ${Reason}`);
      return Fail(Reason.slice(0, 300));
    }
    // Ended while it was opening (the client dropped, the feature went off).
    if (Sessions.get(SessionID) !== Entry) {
      return Fail('The session ended before it could be used.');
    }
    const Reported = Answer.Shell;
    if (Reported && typeof Reported.ID === 'string' && typeof Reported.Label === 'string') {
      // Administrator rights are recorded if either the offer or the answer
      // says so: neither can talk a session out of being one.
      const Elevated = Entry.Shell.Elevated === true || Reported.Elevated === true;
      Entry.Shell = { ID: Reported.ID.slice(0, 64), Label: Reported.Label.slice(0, 64) };
      if (Elevated) Entry.Shell.Elevated = true;
    }
    Entry.StartedAt = Date.now();
    Logger.log(`Terminal session opened on ${UUID} (${Entry.Shell.Label})`);
    PublishView(UUID);
    Entry.Recorded = true;
    await RecordOpened(Entry);
    return Ok({ SessionID, UUID, Shell: Entry.Shell });
  },

  Input(SessionID: unknown, Data: unknown, Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (!Entry || !Entry.Socket.connected) return;
    if (typeof Data !== 'string' || Data.length === 0) return;
    // A large paste goes over in pieces the client accepts.
    for (let Offset = 0; Offset < Data.length; Offset += TERMINAL_MAX_INPUT_CHARS) {
      Entry.Socket.emit(
        'TerminalInput',
        Entry.ID,
        Data.slice(Offset, Offset + TERMINAL_MAX_INPUT_CHARS)
      );
    }
  },

  Resize(SessionID: unknown, Cols: unknown, Rows: unknown, Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (!Entry || !Entry.Socket.connected) return;
    Entry.Socket.emit(
      'TerminalResize',
      Entry.ID,
      ClampSize(Cols, 2, TERMINAL_MAX_COLS, 80),
      ClampSize(Rows, 1, TERMINAL_MAX_ROWS, 24)
    );
  },

  Ack(SessionID: unknown, Chars: unknown, Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (!Entry || !Entry.Socket.connected) return;
    const Drawn = Math.floor(Number(Chars));
    if (!Number.isFinite(Drawn) || Drawn <= 0) return;
    Entry.Socket.emit('TerminalAck', Entry.ID, Drawn);
  },

  Close(SessionID: unknown, Owner: string): void {
    const Entry = Owned(SessionID, Owner);
    if (Entry) void EndByReason(Entry, 'closed');
  },

  /** Whoever opened these has gone (a window closed or reloaded). */
  CloseOwnedBy(Owner: string): void {
    for (const Entry of [...Sessions.values()]) {
      if (Entry.Owner === Owner) void EndByReason(Entry, 'window-closed');
    }
  },

  /** The server is shutting down. Resolves once every end is in the audit log. */
  async CloseAll(): Promise<void> {
    await Promise.all([...Sessions.values()].map((Entry) => EndByReason(Entry, 'server-closed')));
  },

  // For tests.
  _reset(): void {
    Offers.clear();
    UnprovenOffers.clear();
    Sessions.clear();
    SessionByClient.clear();
    Opening.clear();
  },
  _sessionCount(): number {
    return Sessions.size;
  },
};
