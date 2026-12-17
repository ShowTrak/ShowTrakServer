// Q-SYS Core actions, each pressed by an operator and sent in its own session:
// Snapshot.Load and Control.Set, only once StatusGet shows the Core is Active.
import { RunTcpSession } from './_tcp-session';
import { SessionEnded } from './_dsp-console-shared';
import { AddressPortError } from './_target-checks';
import { ParseConfig, type QsysConfig } from './_qsys-core-settings';
import {
  DescribeError,
  ERR_LOGON_REQUIRED,
  ERR_STANDBY,
  ERR_UNKNOWN_CONTROL,
  NUMBER_RE,
  ParseCoreStatus,
  PrimNumber,
  QrcChannel,
  type QrcError,
} from './_qsys-core-protocol';
import type {
  MonitoringActionDef,
  MonitoringActionOptions,
  MonitoringActionResult,
  MonitoringResult,
  MonitoringTargetLike,
} from './types';

// --- Actions -----------------------------------------------------------------

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'snapshot.load',
    Label: 'Load Snapshot',
    Icon: 'collection-play',
    Group: 'Snapshots',
    Destructive: true,
    Params: [
      {
        Key: 'Bank',
        Label: 'Snapshot bank',
        Type: 'string',
        Default: '',
        Required: true,
        Note: 'The name of the snapshot bank, as given to it in Q-SYS Designer.',
      },
      {
        Key: 'Snapshot',
        Label: 'Snapshot',
        Type: 'number',
        Required: true,
        Note: 'The snapshot number within the bank, starting at 1.',
      },
      {
        Key: 'Ramp',
        Label: 'Ramp (seconds)',
        Type: 'number',
        Default: 0,
        Note: 'How long the Core takes to move the controls to the snapshot. 0 loads it at once.',
      },
    ],
    Note: 'Recalls a saved snapshot, changing every control it holds. Sent only to the Active Core.',
  },
  {
    ID: 'control.set',
    Label: 'Set Named Control',
    Icon: 'sliders',
    Group: 'Named Controls',
    Destructive: true,
    Params: [
      {
        Key: 'Name',
        Label: 'Named Control',
        Type: 'string',
        Default: '',
        Required: true,
        Note: 'The control’s name in the Named Controls list in Q-SYS Designer.',
      },
      {
        Key: 'Value',
        Label: 'Value',
        Type: 'string',
        Default: '',
        Required: true,
        Note: 'A number (e.g. -6 for a gain), true or false (e.g. for a mute), or text. Sent only to the Active Core.',
      },
    ],
    Note: 'Sets one Named Control to a value, e.g. a mute or a gain.',
  },
];

// The Value a Control.Set carries. QRC takes a number, string or boolean: the
// words true / false become booleans (a mute or toggle), a number becomes a
// number (a gain), and anything else is sent as text (a combo box choice).
export function ParseControlValue(Raw: unknown): string | number | boolean | null {
  if (Raw == null || typeof Raw === 'object') return null;
  if (typeof Raw === 'boolean') return Raw;
  if (typeof Raw === 'number') return Number.isFinite(Raw) ? Raw : null;
  const Text = String(Raw).trim();
  if (!Text) return null;
  const Lower = Text.toLowerCase();
  if (Lower === 'true') return true;
  if (Lower === 'false') return false;
  if (NUMBER_RE.test(Text)) return Number(Text);
  return Text;
}

function ParamText(Value: unknown): string {
  return Value == null || typeof Value === 'object' ? '' : String(Value).trim();
}

type CommandOutcome = { Ok: true; Result: unknown } | { Ok: false; Error: string };

// Words for a refusal every command can get.
function SessionRefusal(Err: QrcError): string | null {
  if (Err.Code === ERR_LOGON_REQUIRED) {
    return 'The Core needs a logon. Set the user and PIN on this check.';
  }
  if (Err.Code === ERR_STANDBY) {
    return 'The Core is on Standby. Commands are only sent to the Active Core.';
  }
  return null;
}

// One short session: Logon (when a user is set), StatusGet to confirm the Core
// is Active, then the one command. The configured Timeout covers all of it.
function SendCoreCommand(
  Config: QsysConfig,
  Method: string,
  Params: unknown,
  DescribeRefusal: (Err: QrcError) => string
): Promise<CommandOutcome> {
  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  // A Core announces itself with EngineStatus on connect, so a silent Core and
  // a device that is not a Core at all can be told apart.
  let SawCore = false;
  const Channel = new QrcChannel((Obj) => {
    if (Obj.method === 'EngineStatus') SawCore = true;
  });
  let Answered = false;
  const Ended = (NoReply: string): CommandOutcome => ({
    Ok: false,
    Error: Answered
      ? `The Core did not confirm the command within ${BudgetMs}ms`
      : SawCore
        ? `The Core did not answer within ${BudgetMs}ms`
        : Channel.BytesSeen
          ? 'The device did not answer as a Q-SYS Core'
          : NoReply,
  });
  return RunTcpSession<CommandOutcome>({
    Address: Config.Address,
    Port: Config.Port,
    IdleMs: BudgetMs,
    DeadlineMs: BudgetMs,
    NoDelay: true,
    OnSettle: () => Channel.Close(),
    OnData: (Chunk, Session) => {
      if (!Channel.Feed(Chunk)) {
        Session.Finish({ Ok: false, Error: 'The device did not answer as a Q-SYS Core' });
      }
    },
    OnTimeout: () => Ended(`No reply from the Q-SYS Core after ${BudgetMs}ms`),
    OnError: (Message) => ({ Ok: false, Error: Message }),
    OnClose: () => Ended('Connection closed before any reply'),
    OnConnect: (Session) => {
      const Call = (M: string, P: unknown) => Channel.Call(Session.Socket, M, P);
      void (async () => {
        try {
          if (Config.User) {
            const Logon = await Call('Logon', { User: Config.User, Password: Config.Password });
            if ('Error' in Logon) {
              Session.Finish({
                Ok: false,
                Error: 'The Core refused the logon. Check the user and PIN on this check.',
              });
              return;
            }
          }
          const StatusReply = await Call('StatusGet', 0);
          if ('Error' in StatusReply) {
            Session.Finish({
              Ok: false,
              Error:
                SessionRefusal(StatusReply.Error) ||
                `The Core did not report its state: ${DescribeError(StatusReply.Error)}`,
            });
            return;
          }
          const Status = ParseCoreStatus(StatusReply.Result);
          if (!Status) {
            Session.Finish({ Ok: false, Error: 'The device did not answer as a Q-SYS Core' });
            return;
          }
          if (Status.State !== 'Active') {
            Session.Finish({
              Ok: false,
              Error: `The Core is ${Status.State || 'not Active'}, not Active. Commands are only sent to the Active Core.`,
            });
            return;
          }
          Answered = true;
          const Reply = await Call(Method, Params);
          if ('Error' in Reply) {
            Session.Finish({
              Ok: false,
              Error: SessionRefusal(Reply.Error) || DescribeRefusal(Reply.Error),
            });
            return;
          }
          Session.Finish({ Ok: true, Result: Reply.Result });
        } catch (Err) {
          if (Err instanceof SessionEnded) return;
          Session.Finish({ Ok: false, Error: Err instanceof Error ? Err.message : String(Err) });
        }
      })();
    },
  });
}

function FormatRamp(Ramp: number): string {
  return Ramp > 0 ? ` over ${Ramp} s` : '';
}

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string,
  Params: Record<string, unknown>
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const P = Params || {};

  if (ActionID === 'snapshot.load') {
    const Bank = ParamText(P.Bank);
    if (!Bank) return { Success: false, Error: 'Enter the snapshot bank name' };
    const SnapshotNo = PrimNumber(P.Snapshot);
    if (SnapshotNo == null || !Number.isInteger(SnapshotNo) || SnapshotNo < 1) {
      return { Success: false, Error: 'The snapshot number must be a whole number from 1 up' };
    }
    const RampRaw = P.Ramp == null || P.Ramp === '' ? 0 : PrimNumber(P.Ramp);
    if (RampRaw == null || RampRaw < 0 || RampRaw > 600) {
      return { Success: false, Error: 'The ramp must be between 0 and 600 seconds' };
    }
    // QRC_Commands: Name is the bank, Bank is the snapshot number within it,
    // Ramp is optional (seconds).
    const Wire: Record<string, unknown> = { Name: Bank, Bank: SnapshotNo };
    if (RampRaw > 0) Wire.Ramp = RampRaw;
    const Outcome = await SendCoreCommand(
      Config,
      'Snapshot.Load',
      Wire,
      (Err) => `The Core did not load snapshot ${SnapshotNo} from "${Bank}": ${DescribeError(Err)}`
    );
    if (!Outcome.Ok) return { Success: false, Error: Outcome.Error };
    return {
      Success: true,
      Detail: `Snapshot ${SnapshotNo} loaded from "${Bank}"${FormatRamp(RampRaw)}`,
    };
  }

  if (ActionID === 'control.set') {
    const Name = ParamText(P.Name);
    if (!Name) return { Success: false, Error: 'Enter the Named Control to set' };
    const Value = ParseControlValue(P.Value);
    if (Value == null) return { Success: false, Error: `Enter a value for "${Name}"` };
    const Outcome = await SendCoreCommand(Config, 'Control.Set', { Name, Value }, (Err) =>
      Err.Code === ERR_UNKNOWN_CONTROL
        ? `The Core has no Named Control called "${Name}"`
        : `The Core did not set "${Name}": ${DescribeError(Err)}`
    );
    if (!Outcome.Ok) return { Success: false, Error: Outcome.Error };
    return { Success: true, Detail: `${Name} set to ${String(Value)}` };
  }

  return { Success: false, Error: `Unknown Q-SYS action "${ActionID}"` };
}

// Offer the Named Controls this check already reads (its control assertions)
// as the choices for Set Named Control.
export function GetActionOptions(Result: MonitoringResult): MonitoringActionOptions {
  const Readings = Result && Array.isArray(Result.Controls) ? Result.Controls : null;
  if (!Readings) return {};
  const Names: string[] = [];
  for (const Reading of Readings) {
    const Name =
      Reading && typeof Reading === 'object' ? (Reading as { Name?: unknown }).Name : null;
    if (typeof Name === 'string' && Name && !Names.includes(Name)) Names.push(Name);
  }
  if (!Names.length) return {};
  return { Name: Names.map((Name) => ({ value: Name, label: Name })) };
}

// Bind the parameters into a favourite's label.
export function DescribeAction(ActionID: string, Params: Record<string, unknown>): string | null {
  const P = Params || {};
  if (ActionID === 'snapshot.load') {
    const Bank = ParamText(P.Bank);
    const SnapshotNo = PrimNumber(P.Snapshot);
    if (!Bank || SnapshotNo == null) return null;
    const Ramp = PrimNumber(P.Ramp) || 0;
    return `Load Snapshot - ${Bank} ${SnapshotNo}${FormatRamp(Ramp)}`;
  }
  if (ActionID === 'control.set') {
    const Name = ParamText(P.Name);
    const Value = ParseControlValue(P.Value);
    if (!Name || Value == null) return null;
    return `Set ${Name} - ${String(Value)}`;
  }
  return null;
}
