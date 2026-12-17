// The HyperDeck check's session (see hyperdeck.ts for the conversation): reply
// framing and parsing, and one short-lived TCP session per probe that reads
// the banner, device, transport and slot information into a snapshot.
import { ReplyQueue, RunTcpSession, type TcpSession } from './_tcp-session';
import {
  ParseBoolOrNull,
  ParseFields,
  ParseIntOrNull,
  StringOrNull,
  StripCarriageReturns,
  TakeBlock,
} from './_blackmagic-shared';

// HyperDeck Extreme reports its CFast slots, the external USB-C drive and the
// cache; nothing ships with more than a handful. The cap only bounds a deck that
// reports a nonsense slot count; the Timeout budget bounds the rest.
const MAX_SLOTS = 8;
// A status conversation is a few hundred bytes; anything far beyond that is not
// a HyperDeck talking to us.
const MAX_BUFFER_CHARS = 256 * 1024;

// --- Pure protocol helpers --------------------------------------------------

export interface HyperDeckMessage {
  Code: number;
  Text: string;
  Fields: Record<string, string>;
}

/** Parse one framed reply. Null when the header is not `NNN text`, i.e. not a HyperDeck. */
export function ParseMessage(Header: string, Lines: string[]): HyperDeckMessage | null {
  const Match = Header.match(/^(\d{3})\s+(.*?):?$/);
  if (!Match || !Match[1]) return null;
  return { Code: Number(Match[1]), Text: (Match[2] || '').trim(), Fields: ParseFields(Lines) };
}

/** ReplyQueue predicate: length of the first complete reply in the buffer. */
export function FrameReply(Buffered: string): number | null {
  const Taken = TakeBlock(Buffered, true);
  return Taken ? Taken.Consumed : null;
}

/** Turn the framed text the ReplyQueue hands back into a message. */
export function DecodeReply(Raw: string): HyperDeckMessage | null {
  const Taken = TakeBlock(Raw, true);
  return Taken ? ParseMessage(Taken.Block.Header, Taken.Block.Lines) : null;
}

const IsAsync = (Code: number): boolean => Code >= 500 && Code <= 599;

export interface HyperDeckTransport {
  Status: string | null;
  Speed: number | null;
  SlotId: number | null;
  ClipId: number | null;
  Timecode: string | null;
  DisplayTimecode: string | null;
  VideoFormat: string | null;
  InputVideoFormat: string | null;
}

export function ParseTransport(Fields: Record<string, string>): HyperDeckTransport {
  return {
    Status: StringOrNull(Fields['status'])?.toLowerCase() ?? null,
    Speed: ParseIntOrNull(Fields['speed']),
    SlotId: ParseIntOrNull(Fields['slot id']),
    ClipId: ParseIntOrNull(Fields['clip id']),
    Timecode: StringOrNull(Fields['timecode']),
    DisplayTimecode: StringOrNull(Fields['display timecode']),
    VideoFormat: StringOrNull(Fields['video format']),
    InputVideoFormat: StringOrNull(Fields['input video format']),
  };
}

export interface HyperDeckSlot {
  Id: number;
  /** empty / mounting / error / mounted, or null when the deck refused the query. */
  Status: string | null;
  VolumeName: string | null;
  RecordingTimeSec: number | null;
  VideoFormat: string | null;
  SlotName: string | null;
  Blocked: boolean | null;
  /** The deck's error reply to `slot info`, e.g. `102 invalid value`. */
  Error: string | null;
}

export function ParseSlot(Id: number, Fields: Record<string, string>): HyperDeckSlot {
  return {
    // Prefer the id the deck reports; fall back to the one we asked about.
    Id: ParseIntOrNull(Fields['slot id']) ?? Id,
    Status: StringOrNull(Fields['status'])?.toLowerCase() ?? null,
    VolumeName: StringOrNull(Fields['volume name']),
    RecordingTimeSec: ParseIntOrNull(Fields['recording time']),
    VideoFormat: StringOrNull(Fields['video format']),
    SlotName: StringOrNull(Fields['slot name']),
    Blocked: ParseBoolOrNull(Fields['blocked']),
    Error: null,
  };
}

// --- One-connection status snapshot -----------------------------------------

export interface HyperDeckSnapshot {
  Reachable: boolean;
  Error?: string;
  LatencyMs?: number;
  /** The banner (or a 120 rejection) proved this is a HyperDeck. */
  IsHyperDeck: boolean;
  /** The deck answered `120 connection failed`: too many clients connected. */
  Rejected: boolean;
  Model: string | null;
  ProtocolVersion: string | null;
  SoftwareVersion: string | null;
  DeviceName: string | null;
  SlotCount: number | null;
  Transport: HyperDeckTransport | null;
  Slots: HyperDeckSlot[];
  /** Which step the time budget ran out in, when it did; null when complete. */
  Incomplete: string | null;
  /** Error replies to queries other than slot info (e.g. `transport info: 103 unsupported`). */
  QueryErrors: string[];
}

function EmptySnapshot(): HyperDeckSnapshot {
  return {
    Reachable: false,
    IsHyperDeck: false,
    Rejected: false,
    Model: null,
    ProtocolVersion: null,
    SoftwareVersion: null,
    DeviceName: null,
    SlotCount: null,
    Transport: null,
    Slots: [],
    Incomplete: null,
    QueryErrors: [],
  };
}

export async function QueryHyperDeck(
  Address: string,
  Port: number,
  TimeoutMs: number
): Promise<HyperDeckSnapshot> {
  const BudgetMs = Math.max(500, TimeoutMs | 0);
  const Snap = EmptySnapshot();
  const Queue = new ReplyQueue(MAX_BUFFER_CHARS);
  let ReceivedAny = false;
  let BannerAt: number | null = null;
  let Step = 'connection banner';

  const Failed = (Message: string): HyperDeckSnapshot => ({
    ...Snap,
    Reachable: false,
    Error: Message,
  });
  const Reached = (Session: TcpSession<HyperDeckSnapshot>): HyperDeckSnapshot => ({
    ...Snap,
    Reachable: true,
    LatencyMs: (BannerAt ?? Date.now()) - Session.StartedAt,
  });
  // The budget ran out (or the deck hung up) part-way. After a banner it is a
  // HyperDeck that did not finish answering; bytes without a banner are some
  // other service; silence is offline.
  const Unfinished = (
    Session: TcpSession<HyperDeckSnapshot>,
    SilentError: string
  ): HyperDeckSnapshot => {
    if (Snap.IsHyperDeck) return { ...Reached(Session), Incomplete: Step };
    if (ReceivedAny) return { ...Reached(Session), IsHyperDeck: false };
    return Failed(SilentError);
  };

  // Await the next synchronous reply, skipping asynchronous 5xx notifications.
  const NextReply = async (): Promise<HyperDeckMessage | null> => {
    for (;;) {
      const Message = DecodeReply(await Queue.Next(FrameReply));
      if (!Message) return null;
      if (!IsAsync(Message.Code)) return Message;
    }
  };

  const Converse = async (Session: TcpSession<HyperDeckSnapshot>): Promise<void> => {
    const Banner = DecodeReply(await Queue.Next(FrameReply));
    BannerAt = Date.now();
    if (Banner && Banner.Code === 120) {
      Snap.IsHyperDeck = true;
      Snap.Rejected = true;
      Session.Finish(Reached(Session));
      return;
    }
    if (!Banner || Banner.Code !== 500) {
      Session.Finish({ ...Reached(Session), IsHyperDeck: false });
      return;
    }
    Snap.IsHyperDeck = true;
    Snap.ProtocolVersion = StringOrNull(Banner.Fields['protocol version']);
    Snap.Model = StringOrNull(Banner.Fields['model']);

    // One query, one reply. A null reply (a line that is not a HyperDeck
    // message) leaves that part of the snapshot empty rather than guessing.
    const Ask = async (Name: string, Command: string): Promise<HyperDeckMessage | null> => {
      Step = Name;
      Session.Socket.write(Command);
      return NextReply();
    };

    const Device = await Ask('device info', 'device info\r\n');
    if (Device && Device.Code === 204) {
      Snap.ProtocolVersion =
        StringOrNull(Device.Fields['protocol version']) ?? Snap.ProtocolVersion;
      Snap.Model = StringOrNull(Device.Fields['model']) ?? Snap.Model;
      Snap.SoftwareVersion = StringOrNull(Device.Fields['software version']);
      Snap.DeviceName = StringOrNull(Device.Fields['name']);
      Snap.SlotCount = ParseIntOrNull(Device.Fields['slot count']);
    } else if (Device) {
      Snap.QueryErrors.push(`device info: ${Device.Code} ${Device.Text}`);
    }

    const Transport = await Ask('transport info', 'transport info\r\n');
    if (Transport && Transport.Code === 208) {
      Snap.Transport = ParseTransport(Transport.Fields);
    } else if (Transport) {
      Snap.QueryErrors.push(`transport info: ${Transport.Code} ${Transport.Text}`);
    }

    // Without a slot count (an older deck that refused `device info`), the
    // bare `slot info` still describes the active slot.
    const Count = Snap.SlotCount != null ? Math.max(0, Math.min(MAX_SLOTS, Snap.SlotCount)) : 0;
    const Ids = Count > 0 ? Array.from({ length: Count }, (_, I) => I + 1) : [null];
    for (const Id of Ids) {
      const Reply = await Ask(
        Id == null ? 'slot info' : `slot ${Id} info`,
        Id == null ? 'slot info\r\n' : `slot info:\r\nslot id: ${Id}\r\n\r\n`
      );
      if (!Reply) break;
      if (Reply.Code === 202) {
        Snap.Slots.push(ParseSlot(Id ?? 0, Reply.Fields));
      } else if (Id != null) {
        // 105 `no disk` is the deck's way of saying the slot is empty.
        const Empty = Reply.Code === 105;
        Snap.Slots.push({
          ...ParseSlot(Id, {}),
          Status: Empty ? 'empty' : null,
          Error: Empty ? null : `${Reply.Code} ${Reply.Text}`,
        });
      }
    }

    Step = 'quit';
    try {
      Session.Socket.write('quit\r\n');
    } catch {
      // Closing anyway.
    }
    Session.Finish(Reached(Session));
  };

  return RunTcpSession<HyperDeckSnapshot>({
    Address,
    Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnConnect: (Session) => {
      Converse(Session).catch(() => {
        // The queue was failed because the session settled (timeout, close,
        // error): that path already produced the result.
      });
    },
    OnData: (Chunk, Session) => {
      ReceivedAny = true;
      if (!Queue.Feed(StripCarriageReturns(Chunk.toString('utf8')))) {
        Session.Finish(
          Snap.IsHyperDeck
            ? { ...Reached(Session), Incomplete: Step }
            : { ...Reached(Session), IsHyperDeck: false }
        );
      }
    },
    OnSettle: () => Queue.FailPending(new Error('Session settled')),
    OnTimeout: (Session) => Unfinished(Session, `No reply from HyperDeck after ${BudgetMs}ms`),
    OnError: (Message) => Failed(Message),
    OnClose: (Session) => Unfinished(Session, 'Connection closed before the HyperDeck banner'),
  });
}
