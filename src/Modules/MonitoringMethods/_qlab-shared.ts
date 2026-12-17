// Shared pieces of the QLab checks (qlab4, qlab5): the default OSC port, the
// playback and mode actions both offer and the message each one sends.
//
// QLab's reply envelope and workspace matching are in ./_qlab-protocol, and
// QLab 5's persistent connection (QLabConnectionManager) in ./_qlab-connection;
// both are re-exported from here.
import type { MonitoringActionDef, MonitoringResult, MonitoringSettingField } from './types';
import type { OscArg } from './_osc-shared';
import {
  DescribeRefusal,
  NormalizeCueList,
  NormalizeWorkspace,
  OVERRIDE_KEYS,
  ParseQLabReply,
  ReplyKey,
  WorkspaceMatches,
  type OverrideKey,
  type QLabCueRef,
  type QLabReply,
} from './_qlab-protocol';
import { BuildKey, QLabConnectionManager, type QLabSnapshot } from './_qlab-connection';

export const DEFAULT_OSC_PORT = 53000;

const MIN_PORT = 1;
const MAX_PORT = 65535;

// Re-exported from the modules they moved to, so importers of this module keep
// working.
export {
  OVERRIDE_KEYS,
  NormalizeWorkspace,
  WorkspaceMatches,
  ParseQLabReply,
  ReplyKey,
  DescribeRefusal,
  NormalizeCueList,
  QLabConnectionManager,
};
export type { OverrideKey, QLabReply, QLabCueRef, QLabSnapshot };

// --- Actions shared by QLab 4 and QLab 5 ------------------------------------
//
// Every message here is workspace-scoped (`/workspace/<id>/...`): unscoped,
// QLab 5 delivers a workspace message to EVERY open workspace and QLab 4 to the
// frontmost one, and neither is necessarily the workspace this check watches.
//
// GO is not marked Destructive: firing the next cue is what the button is for,
// and a confirmation in front of it defeats a quick GO from a favourite. The
// ones that cut a running show short (stop, hard stop, panic, reset) are.

const CUE_PARAM: MonitoringSettingField = {
  Key: 'Cue',
  Label: 'Cue number',
  Type: 'string',
  Default: '',
  Required: true,
  Note: 'The cue number as shown in QLab. A cue list number GOs that list.',
};

export const TRANSPORT_ACTIONS: MonitoringActionDef[] = [
  {
    ID: 'go',
    Label: 'GO',
    Icon: 'play',
    Group: 'Playback',
    Note: 'GOs the current cue list from the playhead.',
  },
  {
    ID: 'go.cue',
    Label: 'GO Cue',
    Icon: 'skip-forward',
    Group: 'Playback',
    Params: [CUE_PARAM],
    Note: 'Moves the playhead to a cue and GOs it.',
  },
  { ID: 'pause', Label: 'Pause All', Icon: 'pause', Group: 'Playback' },
  { ID: 'resume', Label: 'Resume All', Icon: 'play', Group: 'Playback' },
  {
    ID: 'stop',
    Label: 'Stop All',
    Icon: 'stop',
    Group: 'Stop',
    Destructive: true,
    Note: 'Stops every cue, letting audio effects such as reverb tails ring out.',
  },
  {
    ID: 'panic',
    Label: 'Panic',
    Icon: 'exclamation-octagon',
    Group: 'Stop',
    Destructive: true,
    Note: 'Fades everything out over the workspace panic time, then stops.',
  },
  {
    ID: 'stop.hard',
    Label: 'Hard Stop',
    Icon: 'stop-circle',
    Group: 'Stop',
    Destructive: true,
    Note: 'Stops every cue and cuts audio effects immediately.',
  },
  {
    ID: 'reset',
    Label: 'Reset Workspace',
    Icon: 'arrow-counterclockwise',
    Group: 'Stop',
    Destructive: true,
    Note: 'Stops everything, returns the playhead to the top and undoes live changes.',
  },
];

export const MODE_ACTIONS: MonitoringActionDef[] = [
  { ID: 'mode.show', Label: 'Show Mode', Icon: 'display', Group: 'Mode' },
  {
    ID: 'mode.edit',
    Label: 'Edit Mode',
    Icon: 'pencil-square',
    Group: 'Mode',
    Note: 'Leaves show mode, so the workspace can be edited.',
  },
];

export interface QLabCommand {
  /** Relative to the workspace: `/go` is sent as `/workspace/<id>/go`. */
  Address: string;
  Args: OscArg[];
  Detail: string;
}

// The longest cue number accepted. QLab's own limit is far higher; this only
// stops a pasted paragraph reaching the wire.
const MAX_CUE_LENGTH = 64;

/**
 * The OSC message for one shared action, or the reason it cannot be sent.
 * QLab 5 takes a boolean for show mode, QLab 4 a number read as one.
 */
export function BuildQLabCommand(
  ActionID: string,
  Params: Record<string, unknown>,
  Version: 4 | 5
): QLabCommand | { Error: string } {
  switch (ActionID) {
    case 'go':
      return { Address: '/go', Args: [], Detail: 'GO sent' };
    case 'go.cue': {
      const Cue = String(Params.Cue == null ? '' : Params.Cue).trim();
      if (!Cue) return { Error: 'Enter the cue number to GO' };
      if (Cue.length > MAX_CUE_LENGTH) return { Error: 'Cue number is too long' };
      // Always a string argument: QLab ignores `/go 53` but honours `/go "53"`.
      return { Address: '/go', Args: [Cue], Detail: `GO sent to cue ${Cue}` };
    }
    case 'pause':
      return { Address: '/pause', Args: [], Detail: 'Paused all cues' };
    case 'resume':
      return { Address: '/resume', Args: [], Detail: 'Resumed paused cues' };
    case 'stop':
      return { Address: '/stop', Args: [], Detail: 'Stopped all cues' };
    case 'panic':
      return { Address: '/panic', Args: [], Detail: 'Panic sent' };
    case 'stop.hard':
      return { Address: '/hardStop', Args: [], Detail: 'Hard stop sent' };
    case 'reset':
      return { Address: '/reset', Args: [], Detail: 'Workspace reset' };
    case 'mode.show':
    case 'mode.edit': {
      const On = ActionID === 'mode.show';
      return {
        Address: '/showMode',
        Args: [Version === 5 ? On : { Int: On ? 1 : 0 }],
        Detail: On ? 'Switched to show mode' : 'Switched to edit mode',
      };
    }
    default:
      return { Error: `Unknown QLab action "${ActionID}"` };
  }
}

// Bind a GO Cue favourite's cue number into its label.
export function DescribeQLabAction(
  ActionID: string,
  Params: Record<string, unknown>
): string | null {
  if (ActionID !== 'go.cue') return null;
  const Cue = String(Params.Cue == null ? '' : Params.Cue).trim();
  return Cue ? `GO Cue - ${Cue}` : null;
}

export function IsValidPort(Port: number): boolean {
  return Number.isInteger(Port) && Port >= MIN_PORT && Port <= MAX_PORT;
}

export const _internal = {
  ParseQLabReply,
  WorkspaceMatches,
  NormalizeWorkspace,
  NormalizeCueList,
  BuildKey,
  QLabConnectionManager,
  ReplyKey,
  BuildQLabCommand,
};

// Re-export for the method module's convenience.
export type { MonitoringResult };
