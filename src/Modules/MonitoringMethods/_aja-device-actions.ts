// The AJA device check's transport actions (see aja-device.ts for the command
// parameters): the action list and RunAction, which tells a Ki Pro from a HELO
// before it sets anything.
import type { MonitoringActionDef, MonitoringActionResult, MonitoringTargetLike } from './types';
import { AddressPortError } from './_target-checks';
import { ParseParamReply, type AjaDescriptors } from './_aja-device-protocol';
import {
  CreateAjaClient,
  DESC_CACHE,
  HostKey,
  MAX_PARAM_BODY_BYTES,
  ParseConfig,
} from './_aja-device-client';

const TRANSPORT_COMMAND = 'eParamID_TransportCommand';
const REPLICATOR_COMMAND = 'eParamID_ReplicatorCommand';

type AjaFamily = 'kipro' | 'helo';

// Per action: the command value for each family that has one.
const ACTION_COMMANDS: Record<string, Partial<Record<AjaFamily, number>> & { Detail: string }> = {
  'record.start': { kipro: 3, helo: 1, Detail: 'Record started' },
  'record.stop': { kipro: 4, helo: 2, Detail: 'Recording stopped' },
  play: { kipro: 1, Detail: 'Play started' },
  'stream.start': { helo: 3, Detail: 'Streaming started' },
  'stream.stop': { helo: 4, Detail: 'Streaming stopped' },
};

const FAMILY_PARAM: Record<AjaFamily, string> = {
  kipro: TRANSPORT_COMMAND,
  helo: REPLICATOR_COMMAND,
};

export const Actions: MonitoringActionDef[] = [
  {
    ID: 'record.start',
    Label: 'Record',
    Icon: 'record-circle',
    Group: 'Transport',
    Note: 'Starts recording on a Ki Pro or HELO.',
  },
  {
    ID: 'record.stop',
    Label: 'Stop',
    Icon: 'stop',
    Group: 'Transport',
    Destructive: true,
    Note: 'Stops recording on a HELO, or sends Stop to a Ki Pro, which ends a recording or playback.',
  },
  {
    ID: 'play',
    Label: 'Play',
    Icon: 'play',
    Group: 'Transport',
    Note: 'Plays the current clip. Ki Pro only.',
  },
  {
    ID: 'stream.start',
    Label: 'Start Streaming',
    Icon: 'broadcast',
    Group: 'Streaming',
    Note: 'Starts the stream with the selected streaming profile. HELO only.',
  },
  {
    ID: 'stream.stop',
    Label: 'Stop Streaming',
    Icon: 'stop-circle',
    Group: 'Streaming',
    Destructive: true,
    Note: 'Stops the stream. HELO only.',
  },
];

const FAMILY_NAMES: Record<AjaFamily, string> = { kipro: 'Ki Pro', helo: 'HELO' };

export async function RunAction(
  Target: MonitoringTargetLike,
  ActionID: string
): Promise<MonitoringActionResult> {
  const Config = ParseConfig(Target);
  const AddressError = AddressPortError(Config);
  if (AddressError) return { Success: false, Error: AddressError };
  const Spec = ACTION_COMMANDS[ActionID];
  if (!Spec) return { Success: false, Error: `Unknown AJA action "${ActionID}"` };

  const BudgetMs = Math.max(500, Config.TimeoutMs | 0);
  const Client = CreateAjaClient(
    Config.Address,
    Config.Port,
    Config.Password,
    Date.now() + BudgetMs
  );
  const Unreachable = (): MonitoringActionResult => {
    if (Client.State.AuthFailed)
      return { Success: false, Error: 'The device refused the password' };
    if (Client.State.Reachable)
      return { Success: false, Error: 'The device did not answer in time' };
    return {
      Success: false,
      Error: Client.State.LastError || `No reply from the AJA device after ${BudgetMs}ms`,
    };
  };
  if (!(await Client.Start())) return Unreachable();

  // Which command parameter does this device have? The cached descriptors say
  // for sure; without them, a plain get of each tells (read-only).
  const Desc = DESC_CACHE.Get(HostKey(Config.Address, Config.Port)) as
    AjaDescriptors | 'missing' | null;
  const Has = async (Param: string): Promise<boolean | null> => {
    if (Desc && Desc !== 'missing') return Desc.Params.has(Param);
    const Reply = await Client.Get(
      `/config?action=get&paramid=${encodeURIComponent(Param)}`,
      MAX_PARAM_BODY_BYTES
    );
    if (!Reply) return null;
    if (Reply.Status === 401 || Reply.Status === 403) {
      Client.State.AuthFailed = true;
      return null;
    }
    return Reply.Status === 200 && !!ParseParamReply(Reply.Body, Param);
  };
  let Family: AjaFamily | null = null;
  for (const Candidate of ['helo', 'kipro'] as AjaFamily[]) {
    const Present = await Has(FAMILY_PARAM[Candidate]);
    if (Present === null) {
      return Client.State.AuthFailed && !Config.Password
        ? { Success: false, Error: 'The device requires a password' }
        : Unreachable();
    }
    if (Present) {
      Family = Candidate;
      break;
    }
  }
  if (!Family) {
    // A HELO with authentication on answers 404 to everything (AJA chapter 03).
    return {
      Success: false,
      Error: Config.Password
        ? 'This device has no transport control (it is not a Ki Pro or HELO)'
        : 'This device has no transport control, or it needs a password (it is not a Ki Pro or HELO)',
    };
  }
  const Value = Spec[Family];
  if (Value === undefined) {
    const What = ActionID === 'play' ? 'play' : 'streaming';
    return { Success: false, Error: `This ${FAMILY_NAMES[Family]} has no ${What} control` };
  }

  const Param = FAMILY_PARAM[Family];
  const Reply = await Client.Get(
    `/config?action=set&paramid=${encodeURIComponent(Param)}&value=${Value}`,
    MAX_PARAM_BODY_BYTES
  );
  if (!Reply) return Unreachable();
  if (Reply.Status === 401 || Reply.Status === 403) {
    return {
      Success: false,
      Error: Config.Password ? 'The device refused the password' : 'The device requires a password',
    };
  }
  if (Reply.Status !== 200) {
    return {
      Success: false,
      Error: `The device did not accept the command (HTTP ${Reply.Status})`,
    };
  }
  // A set answers the same four-field object as a get (AJA chapter 01).
  if (!ParseParamReply(Reply.Body, Param)) {
    return { Success: false, Error: 'The device answered, but not with a command confirmation' };
  }
  // A Ki Pro's Stop pauses first (a second Stop idles it), so say what was sent.
  const Detail = Family === 'kipro' && ActionID === 'record.stop' ? 'Stop sent' : Spec.Detail;
  return { Success: true, Detail };
}
