// The Biamp Tesira check's TTP session: Telnet negotiation, the login when the
// device asks for one, the banner, then the probe's reads or an action's one
// command, all inside one budget.
import { StringDecoder } from 'string_decoder';
import { ReplyQueue, RunTcpSession, type TcpSession } from './_tcp-session';
import { SessionEnded, SocketFailure, type SessionProbe } from './_dsp-console-shared';
import { AttributeCommand, type HealthOptions, type TesiraConfig } from './_biamp-tesira-settings';
import {
  AsString,
  ParseDeviceInfo,
  ParseFaultList,
  ParseNetworkStatus,
  ParsePortInfo,
  ParseReplyLine,
  ReplyValue,
  TelnetNegotiator,
  type AttributeReading,
  type DeviceInfo,
  type Fault,
  type InterfaceStatus,
  type PortStatus,
  type TtpReply,
} from './_biamp-tesira-protocol';

// A networkPortInfo or danteInfo answer runs to a few kilobytes; anything this
// large is not a TTP reply.
const MAX_BUFFERED_CHARS = 1_000_000;
const BANNER = 'Welcome to the Tesira Text Protocol Server';

// --- One-connection probe ----------------------------------------------------------

export type LoginState = 'not-asked' | 'ok' | 'rejected';

export interface TesiraSnapshot {
  // The TTP banner arrived: this is a Tesira.
  IsTesira: boolean;
  LoginState: LoginState;
  Device: DeviceInfo | null;
  DeviceError: string | null;
  Hostname: string | null;
  Interfaces: InterfaceStatus[];
  NetworkError: string | null;
  Faults: Fault[] | null;
  FaultError: string | null;
  Ports: PortStatus[] | null;
  PortError: string | null;
  Attributes: AttributeReading[] | null;
  // A stage that did not finish inside the budget, as a human reason.
  Incomplete: string | null;
}

export type TesiraProbe = SessionProbe<TesiraSnapshot>;

// The trailing, unterminated line of the pre-banner text, as a login prompt.
export function DetectLoginPrompt(Text: string): 'username' | 'password' | null {
  const Tail = (Text.split(/\r\n|\r|\n/).pop() || '').trim().toLowerCase();
  if (!Tail) return null;
  if (/(?:^|\s)(?:login|username|user name|user):$/.test(Tail)) return 'username';
  if (/(?:^|\s)password:$/.test(Tail)) return 'password';
  return null;
}

// How many leading characters of Buffered end with the first reply line
// (`+OK...` or `-...`) that answers Sent; anything before it (blank lines, a
// subscription push, the device's echo of Sent) is consumed with it. The echo
// is skipped by name so an instance tag that starts with "-" is not mistaken
// for an error. Null while no complete reply line has arrived.
export function TakeReply(Buffered: string, Sent = ''): number | null {
  const Echo = Sent.trim();
  const Re = /\r\n|\r|\n/g;
  let Start = 0;
  let Match: RegExpExecArray | null;
  while ((Match = Re.exec(Buffered))) {
    const Line = Buffered.slice(Start, Match.index).trim();
    Start = Match.index + Match[0].length;
    if (Echo && Line === Echo) continue;
    if (Line.startsWith('+OK') || Line.startsWith('-')) return Start;
  }
  return null;
}

// The reply line out of what TakeReply consumed.
function LastReplyLine(Consumed: string, Sent = ''): string {
  const Echo = Sent.trim();
  const Lines = Consumed.split(/\r\n|\r|\n/).map((L) => L.trim());
  for (let I = Lines.length - 1; I >= 0; I--) {
    const Line = Lines[I] ?? '';
    if (Echo && Line === Echo) continue;
    if (Line.startsWith('+OK') || Line.startsWith('-')) return Line;
  }
  return '';
}

// One command on an open session, answered by one reply line.
type TtpCall = (Command: string) => Promise<TtpReply>;

// What to do once the banner has arrived. SetStage names the step under way,
// for the "did not finish ... in time" reason if the budget runs out.
type TtpWork = (
  Call: TtpCall,
  Snapshot: TesiraSnapshot,
  SetStage: (Stage: string) => void
) => Promise<void>;

function EmptySnapshot(): TesiraSnapshot {
  return {
    IsTesira: false,
    LoginState: 'not-asked',
    Device: null,
    DeviceError: null,
    Hostname: null,
    Interfaces: [],
    NetworkError: null,
    Faults: null,
    FaultError: null,
    Ports: null,
    PortError: null,
    Attributes: null,
    Incomplete: null,
  };
}

// The probe's reads, in order. Every command is a `get`.
async function RunReads(
  Call: TtpCall,
  Snapshot: TesiraSnapshot,
  SetStage: (Stage: string) => void,
  Options: HealthOptions
): Promise<void> {
  SetStage('reading the device info');
  const Info = await Call('DEVICE get deviceInfo');
  Snapshot.Device = Info.Ok ? ParseDeviceInfo(ReplyValue(Info.Body)) : null;
  if (!Snapshot.Device || (!Snapshot.Device.SerialNumber && !Snapshot.Device.Firmware)) {
    // Older firmware: the two single-value reads documented since TTP began.
    const Serial = await Call('DEVICE get serialNumber');
    const Version = await Call('DEVICE get version');
    const Device = Snapshot.Device || {
      Model: null,
      Revision: null,
      SerialNumber: null,
      Firmware: null,
      IpAddress: null,
    };
    if (Serial.Ok) Device.SerialNumber = AsString(ReplyValue(Serial.Body));
    if (Version.Ok) Device.Firmware = AsString(ReplyValue(Version.Body));
    Snapshot.Device = Device;
    if (!Serial.Ok && !Version.Ok) Snapshot.DeviceError = Serial.Error;
  }

  SetStage('reading the network status');
  const Net = await Call('DEVICE get networkStatus');
  if (Net.Ok) {
    const Parsed = ParseNetworkStatus(ReplyValue(Net.Body));
    if (Parsed) {
      Snapshot.Hostname = Parsed.Hostname;
      Snapshot.Interfaces = Parsed.Interfaces;
    }
  } else {
    Snapshot.NetworkError = Net.Error;
  }

  SetStage('reading the fault list');
  const FaultReply = await Call('DEVICE get activeFaultList');
  if (FaultReply.Ok) {
    Snapshot.Faults = ParseFaultList(ReplyValue(FaultReply.Body));
    if (!Snapshot.Faults) Snapshot.FaultError = 'Unrecognised fault list';
  } else {
    Snapshot.FaultError = FaultReply.Error;
  }

  if (Options.CheckPorts && Options.RequiredPorts.length) {
    SetStage('reading the network ports');
    const Ports = await Call('DEVICE get networkPortInfo');
    if (Ports.Ok) {
      Snapshot.Ports = ParsePortInfo(ReplyValue(Ports.Body, 'networkPortInfo'));
      if (!Snapshot.Ports) Snapshot.PortError = 'Unrecognised port list';
    } else {
      Snapshot.PortError = Ports.Error;
    }
  }

  if (Options.CheckAttributes && Options.Assertions.length) {
    SetStage('reading the block attributes');
    const Readings: AttributeReading[] = [];
    for (const Assertion of Options.Assertions) {
      const Reply = await Call(AttributeCommand(Assertion));
      Readings.push(
        Reply.Ok
          ? { Label: Assertion.Label, Found: true, Value: ReplyValue(Reply.Body) }
          : { Label: Assertion.Label, Found: false, Error: Reply.Error }
      );
    }
    Snapshot.Attributes = Readings;
  }
}

/**
 * One short TTP session: Telnet negotiation, login if asked, the banner, then
 * Work. Shared by the probe (RunReads) and the actions (one command each), so
 * both obey the same credentials, port and whole-session budget.
 */
export function OpenTtpSession(Config: TesiraConfig, Work: TtpWork): Promise<TesiraProbe> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Snapshot = EmptySnapshot();
  const Negotiator = new TelnetNegotiator();
  const Decoder = new StringDecoder('utf8');
  const Queue = new ReplyQueue(MAX_BUFFERED_CHARS);
  let PreBanner = '';
  let BytesSeen = 0;
  let Stage = 'the Telnet login';
  let Prompts = { username: 0, password: 0 };

  const Reached = (Session: TcpSession<TesiraProbe>): TesiraProbe => ({
    Reachable: true,
    LatencyMs: Date.now() - Session.StartedAt,
    Snapshot,
  });

  // Ending early (timeout / close): reachable if the device said anything at all.
  const Unfinished = (Session: TcpSession<TesiraProbe>, NoReplyError: string): TesiraProbe => {
    if (!BytesSeen) return { Reachable: false, Error: NoReplyError, Refused: false };
    if (Snapshot.IsTesira) Snapshot.Incomplete = `The device did not finish ${Stage} in time`;
    else if (Prompts.username || Prompts.password) {
      Snapshot.Incomplete = 'The device did not finish the login in time';
    }
    return Reached(Session);
  };

  const OnText = (Text: string, Session: TcpSession<TesiraProbe>): void => {
    if (Snapshot.IsTesira) {
      if (!Queue.Feed(Text)) Session.Finish(Reached(Session));
      return;
    }
    PreBanner += Text;
    if (PreBanner.length > MAX_BUFFERED_CHARS) {
      Session.Finish(Reached(Session));
      return;
    }
    const At = PreBanner.indexOf(BANNER);
    if (At >= 0) {
      Snapshot.IsTesira = true;
      if (Prompts.username || Prompts.password) Snapshot.LoginState = 'ok';
      // Whatever followed the banner line belongs to the command phase.
      const AfterBanner = PreBanner.slice(At + BANNER.length).replace(/^[^\r\n]*/, '');
      PreBanner = '';
      Queue.Feed(AfterBanner);
      const Call: TtpCall = async (Command) => {
        Session.Socket.write(`${Command}\n`);
        const Consumed = await Queue.Next((Buffered) => TakeReply(Buffered, Command));
        return ParseReplyLine(LastReplyLine(Consumed, Command));
      };
      void Work(Call, Snapshot, (Next) => {
        Stage = Next;
      })
        .then(() => Session.Finish(Reached(Session)))
        .catch((Err) => {
          if (Err instanceof SessionEnded) return; // already settled by timeout/close
          Session.Finish({
            Reachable: false,
            Error: Err instanceof Error ? Err.message : String(Err),
            Refused: false,
          });
        });
      return;
    }
    const Prompt = DetectLoginPrompt(PreBanner);
    if (!Prompt) return;
    Prompts = { ...Prompts, [Prompt]: Prompts[Prompt] + 1 };
    if (Prompts[Prompt] > 1) {
      // Asked again: the device refused what was sent.
      Snapshot.LoginState = 'rejected';
      Session.Finish(Reached(Session));
      return;
    }
    PreBanner = '';
    Session.Socket.write(`${Prompt === 'username' ? Config.Username : Config.Password}\n`);
  };

  return RunTcpSession<TesiraProbe>({
    Address: Config.Address,
    Port: Config.Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnSettle: () => Queue.FailPending(new SessionEnded('session ended')),
    OnData: (Chunk, Session) => {
      BytesSeen += Chunk.length;
      const { Data, Reply } = Negotiator.Feed(Chunk);
      if (Reply) Session.Socket.write(Reply);
      // Telnet ends lines with CR LF or CR NUL; NUL is never data in TTP.
      const Text = Decoder.write(Data).replace(/\0/g, '');
      if (Text) OnText(Text, Session);
    },
    OnTimeout: (Session) => Unfinished(Session, `No reply from the Tesira after ${BudgetMs}ms`),
    OnError: SocketFailure,
    OnClose: (Session) => Unfinished(Session, 'Connection closed before any reply'),
  });
}

export function QueryTesira(Config: TesiraConfig, Options: HealthOptions): Promise<TesiraProbe> {
  return OpenTtpSession(Config, (Call, Snapshot, SetStage) =>
    RunReads(Call, Snapshot, SetStage, Options)
  );
}
