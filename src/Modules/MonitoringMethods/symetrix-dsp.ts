// Symetrix Composer DSP health (Radius NX, Edge, Prism, Solus NX, xControl and
// other Composer units) over the Composer Control Protocol: plain text on TCP
// 48631, every command and reply ending in a carriage return. One short-lived
// session per probe, one command in flight at a time:
//
//   1. `$q NOP`      → `ACK`. Documented as "a simple check of whether a system
//                      is up and running and responding to commands"; it is
//                      also what proves the port is a Symetrix control port.
//   2. `$v V`        → the multi-line version report ("Firmware Version: V2.000",
//                      "Build Date: ...", etc.), followed by a second `$q NOP` whose
//                      ACK marks the end of that report. The report has no
//                      documented terminator, so bracketing it with a NOP is
//                      this probe's own device (inferred from "one response per
//                      command, in order"), not a documented framing rule. The
//                      report's last line ends in a `>` prompt with no line end,
//                      so that ACK may arrive as "...>ACK" on the same line.
//   3. `$q GPR`      → the last preset loaded, four digits (0000 = none).
//   4. `$q GS2 <n>`  → `<n> <value>` for each listed control number, only when
//                      control assertions are enabled. NAK means the control
//                      number does not exist in the running site file.
//
// The `$q` / `$v` prefixes force quiet / verbose output for that one command,
// whatever the port's saved Quiet Mode, so replies have a known shape. Echo
// Mode (off by default) is tolerated by skipping a line identical to the
// command just sent. Pushed data (`#00007=12321`, sent to every open TCP
// session for push-enabled controls) is ignored wherever it lands.
//
// The protocol has no fault, alarm or status command. What a unit can report
// about its own health it reports through control numbers: Composer's
// diagnostics panels (power supply and thermal Status LEDs, 0 = OK, 65535 =
// Failed; Connected LEDs, 65535 = connected) can be given control numbers and
// asserted here like any other control.
//
// Everything the check sends is a read (NOP, V, GPR, GS2); nothing in Run()
// changes the unit. The operator actions (load preset, set control) are
// separate presses, each on its own session; see Controllable actions below.
// The unit allows six TCP sessions and closes the least recently used one when
// a seventh connects, so this probe's short session can displace an idle
// control system's connection on a unit that already has six. Every session
// here is closed the moment it settles, by any path (see RunTcpSession).
import { ReplyQueue, RunTcpSession, type TcpSession } from './_tcp-session';
import { Card, Esc, Note, Pill, Row, Rows, TextRow } from './debug';
import { DEFAULT_MONITORING_INTERVAL_MS } from '../Config/constants';
import type { MonitoringResult, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import {
  DebugHead,
  HeadAndNote,
  ReachedResult,
  SessionEnded,
  SocketFailure,
  UnreachableResult,
  type SessionProbe,
  type TcpConfig,
} from './_dsp-console-shared';
import {
  ParseConfig,
  ParseControlAssertions,
  ParseHealthOptions,
  Settings,
  type HealthOptions,
} from './_symetrix-dsp-settings';
import {
  ControlMatches,
  DescribeExpected,
  MAX_BUFFERED_CHARS,
  ParseGs2,
  ParsePreset,
  ParseVersionReport,
  ReplyLines,
  ReplyTo,
  UpToAck,
  VersionReportLines,
  type ControlReading,
  type VersionLine,
} from './_symetrix-dsp-protocol';
import { Actions, BuildActionCommand, DescribeAction, RunAction } from './_symetrix-dsp-actions';

export type { Comparison, ControlAssertion } from './_symetrix-dsp-settings';
export type { ControlReading, VersionLine } from './_symetrix-dsp-protocol';

const ID = 'symetrix-dsp';

// --- One-connection probe --------------------------------------------------------

export interface SymetrixSnapshot {
  // The unit answered NOP with ACK (or NAK): a Symetrix control port.
  IsSymetrix: boolean;
  // What came back instead, when IsSymetrix is false.
  UnexpectedReply: string | null;
  Version: VersionLine[];
  Firmware: string | null;
  // Last preset loaded; 0 = none since start-up; null = not read.
  LastPreset: number | null;
  PresetError: string | null;
  Controls: ControlReading[] | null;
  // A stage that did not finish inside the budget, as a human reason.
  Incomplete: string | null;
}

export type SymetrixProbe = SessionProbe<SymetrixSnapshot>;

function QueryUnit(Config: TcpConfig, Numbers: number[]): Promise<SymetrixProbe> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Snapshot: SymetrixSnapshot = {
    IsSymetrix: false,
    UnexpectedReply: null,
    Version: [],
    Firmware: null,
    LastPreset: null,
    PresetError: null,
    Controls: null,
    Incomplete: null,
  };
  const Queue = new ReplyQueue(MAX_BUFFERED_CHARS);
  let BytesSeen = 0;
  let Stage = 'the NOP check';

  const Reached = (Session: TcpSession<SymetrixProbe>): SymetrixProbe => ({
    Reachable: true,
    LatencyMs: Date.now() - Session.StartedAt,
    Snapshot,
  });

  // Ending early (timeout / close): reachable if the unit said anything at all.
  const Unfinished = (Session: TcpSession<SymetrixProbe>, NoReplyError: string): SymetrixProbe => {
    if (!BytesSeen) return { Reachable: false, Error: NoReplyError, Refused: false };
    if (Snapshot.IsSymetrix) Snapshot.Incomplete = `The unit did not finish ${Stage} in time`;
    return Reached(Session);
  };

  const Send = (Session: TcpSession<SymetrixProbe>, Command: string): void => {
    Session.Socket.write(`${Command}\r`);
  };

  // One command, one reply line.
  const Call = async (Session: TcpSession<SymetrixProbe>, Command: string): Promise<string> => {
    Send(Session, Command);
    const Consumed = await Queue.Next(ReplyTo(Command));
    const Lines = ReplyLines(Consumed, Command);
    return Lines[Lines.length - 1] || '';
  };

  return RunTcpSession<SymetrixProbe>({
    Address: Config.Address,
    Port: Config.Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnSettle: () => Queue.FailPending(new SessionEnded('session ended')),
    OnData: (Chunk, Session) => {
      BytesSeen += Chunk.length;
      // Replies are ASCII; latin1 keeps one character per byte whatever arrives.
      if (!Queue.Feed(Chunk.toString('latin1').replace(/\0/g, ''))) {
        Session.Finish(Reached(Session));
      }
    },
    OnTimeout: (Session) =>
      Unfinished(Session, `No reply from the Symetrix unit after ${BudgetMs}ms`),
    OnError: SocketFailure,
    OnClose: (Session) => Unfinished(Session, 'Connection closed before any reply'),
    OnConnect: (Session) => {
      void (async () => {
        try {
          const Nop = await Call(Session, '$q NOP');
          const Upper = Nop.toUpperCase();
          if (Upper !== 'ACK' && Upper !== 'NAK') {
            Snapshot.UnexpectedReply = Nop.slice(0, 120);
            Session.Finish(Reached(Session));
            return;
          }
          Snapshot.IsSymetrix = true;

          Stage = 'the version report';
          Send(Session, '$v V');
          Send(Session, '$q NOP');
          const Report = await Queue.Next(UpToAck);
          Snapshot.Version = ParseVersionReport(VersionReportLines(Report));
          const Firmware = Snapshot.Version.find((V) => /^firmware version$/i.test(V.Key));
          Snapshot.Firmware = Firmware ? Firmware.Value : null;

          Stage = 'the preset read';
          const Preset = await Call(Session, '$q GPR');
          Snapshot.LastPreset = ParsePreset(Preset);
          if (Snapshot.LastPreset == null) Snapshot.PresetError = Preset || 'No answer';

          if (Numbers.length) {
            Stage = 'the control reads';
            const Readings: ControlReading[] = [];
            for (const Number_ of Numbers) {
              const Reply = await Call(Session, `$q GS2 ${Number_}`);
              const Parsed = ParseGs2(Reply);
              if (Parsed && Parsed.Number === Number_ && Parsed.Value >= 0) {
                Readings.push({ Number: Number_, Found: true, Value: Parsed.Value });
              } else {
                Readings.push({
                  Number: Number_,
                  Found: false,
                  Error:
                    Reply.toUpperCase() === 'NAK'
                      ? 'Not in the site file'
                      : `Unexpected reply "${Reply.slice(0, 60)}"`,
                });
              }
            }
            Snapshot.Controls = Readings;
          }
          Session.Finish(Reached(Session));
        } catch (Err) {
          if (Err instanceof SessionEnded) return; // already settled by timeout/close
          Session.Finish({
            Reachable: false,
            Error: Err instanceof Error ? Err.message : String(Err),
            Refused: false,
          });
        }
      })();
    },
  });
}

// --- Evaluation ----------------------------------------------------------------------

// The reasons a reachable unit is unhealthy, per the enabled options. Pure;
// exported via _internal for unit tests.
function EvaluateHealth(Snapshot: SymetrixSnapshot, Options: HealthOptions): string[] {
  if (!Snapshot.IsSymetrix) return ['Responded, but not as a Symetrix control port'];

  const Reasons: string[] = [];
  if (Snapshot.Incomplete) Reasons.push(Snapshot.Incomplete);

  if (Options.CheckPreset) {
    if (Snapshot.LastPreset == null) {
      // A session cut short before GPR already says so through Incomplete.
      if (!Snapshot.Incomplete)
        Reasons.push(
          `Last preset unavailable${Snapshot.PresetError ? ` (${Snapshot.PresetError})` : ''}`
        );
    } else if (Snapshot.LastPreset === 0) {
      Reasons.push(`No preset loaded (expected preset ${Options.ExpectedPreset})`);
    } else if (Snapshot.LastPreset !== Options.ExpectedPreset) {
      Reasons.push(`Preset ${Snapshot.LastPreset} loaded (expected ${Options.ExpectedPreset})`);
    }
  }

  if (Options.CheckControls) {
    for (const Entry of Options.InvalidAssertions) {
      Reasons.push(`Invalid control assertion "${Entry}" (use e.g. 101=0 or 205>=30000)`);
    }
    for (const Assertion of Options.Assertions) {
      const Reading = (Snapshot.Controls || []).find((R) => R.Number === Assertion.Number);
      if (!Reading) continue;
      if (!Reading.Found) {
        Reasons.push(
          `Control ${Assertion.Number} not read${Reading.Error ? ` (${Reading.Error})` : ''}`
        );
      } else if (!ControlMatches(Assertion, Reading.Value)) {
        Reasons.push(
          `Control ${Assertion.Number} is ${Reading.Value} (expected ${DescribeExpected(Assertion)})`
        );
      }
    }
  }
  return Reasons;
}

async function Run(Target: MonitoringTargetLike): Promise<MonitoringResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Options = ParseHealthOptions(Target);
  const Numbers = Array.from(new Set(Options.Assertions.map((A) => A.Number)));

  const Probe = await QueryUnit(Config, Numbers);
  if (!Probe.Reachable) return UnreachableResult(Probe);

  const { Snapshot } = Probe;
  const Reasons = EvaluateHealth(Snapshot, Options);
  return {
    ...ReachedResult(Reasons, Probe.LatencyMs),
    IsSymetrix: Snapshot.IsSymetrix,
    UnexpectedReply: Snapshot.UnexpectedReply,
    Firmware: Snapshot.Firmware,
    Version: Snapshot.Version,
    LastPreset: Snapshot.LastPreset,
    PresetError: Snapshot.PresetError,
    Controls: Snapshot.Controls,
  };
}

// --- Debug panel -----------------------------------------------------------------------

function Debug(Result: MonitoringResult, Target: MonitoringTargetLike): string {
  const Config = ParseConfig(Target);
  const Options = ParseHealthOptions(Target);
  const Reachable = !!(Result && Result.Success === true);
  const Head = DebugHead(Result, Config, 'Failed to reach the unit');
  if (!Reachable) {
    return HeadAndNote(Head, `Failed to reach the Symetrix control port on TCP ${Config.Port}`);
  }
  if (Result.IsSymetrix === false) {
    return HeadAndNote(
      Head,
      Result.UnexpectedReply
        ? `The device answered "${String(Result.UnexpectedReply)}", not as a Symetrix control port`
        : 'The device answered, but not as a Symetrix control port'
    );
  }

  const Version = Array.isArray(Result.Version) ? (Result.Version as VersionLine[]) : [];
  const Preset = Result.LastPreset == null ? null : Number(Result.LastPreset);
  const PresetText =
    Preset == null
      ? Result.PresetError
        ? `Not read (${String(Result.PresetError)})`
        : 'Not read'
      : Preset === 0
        ? 'None loaded'
        : String(Preset);
  const PresetOk = !Options.CheckPreset || Preset === Options.ExpectedPreset;
  const Body = [
    ...Head,
    Result.Firmware ? TextRow('Firmware', String(Result.Firmware)) : null,
    ...Version.filter((V) => !/^firmware version$/i.test(V.Key))
      .slice(0, 12)
      .map((V) => TextRow(V.Key, V.Value)),
    Options.CheckPreset
      ? Row(
          'Last preset',
          Pill(
            PresetOk ? 'success' : 'warning',
            `${PresetText} (expected ${Options.ExpectedPreset})`
          )
        )
      : TextRow('Last preset', PresetText),
  ];

  let ControlsHtml = '';
  if (Options.CheckControls && Options.Assertions.length) {
    const Readings = Array.isArray(Result.Controls) ? (Result.Controls as ControlReading[]) : null;
    if (!Readings) {
      ControlsHtml = Note('Control numbers not read');
    } else {
      ControlsHtml = Options.Assertions.map((Assertion) => {
        const Reading = Readings.find((R) => R.Number === Assertion.Number);
        const Ok = !!Reading && Reading.Found && ControlMatches(Assertion, Reading.Value);
        const Badge =
          !Reading || !Reading.Found
            ? Pill('danger', 'Not read')
            : Pill(Ok ? 'success' : 'warning', String(Reading.Value));
        const Detail =
          Reading && !Reading.Found
            ? Reading.Error || 'Not read'
            : `Expected ${DescribeExpected(Assertion)}`;
        return Card({
          Title: `Control ${Assertion.Number}`,
          TitleClass: 'font-monospace',
          Badge,
          Highlight: Ok,
          BodyHtml: `<div class="text-muted small text-break">${Esc(Detail)}</div>`,
        });
      }).join('');
    }
    ControlsHtml = `<div class="mt-2 d-grid gap-1">${ControlsHtml}</div>`;
  }

  return Rows(Body) + ControlsHtml;
}

export const Name = 'Symetrix DSP';
export const Description =
  'Connects to a Symetrix Composer DSP (Radius NX, Edge, Prism, Solus NX) on the Composer Control Protocol (TCP 48631) and confirms it answers commands, reading its firmware version and last loaded preset (read-only). Optionally reports Degraded when the wrong preset is loaded or a listed control number does not hold its expected value, such as a diagnostics status LED.';
export const DefaultInterval = DEFAULT_MONITORING_INTERVAL_MS;
export const _internal = {
  ParseConfig,
  ParseHealthOptions,
  ParseControlAssertions,
  ReplyTo,
  UpToAck,
  ParseVersionReport,
  ParsePreset,
  ParseGs2,
  ControlMatches,
  EvaluateHealth,
  QueryUnit,
  BuildActionCommand,
};
export { ID, Settings, Actions, Run, RunAction, DescribeAction, Debug };
