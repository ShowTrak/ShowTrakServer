// What the Terminal tab shows for a client, worked out from what is known
// about it. Pure, so the wording and the rules can be tested without a DOM.
import type { ClientTerminalView, TerminalShell } from '@showtrak/protocol';
import {
  DescribeTerminalBlock,
  GetTerminalBlockReason,
  type TerminalSubject,
} from '../../../../common/terminal';

export type TerminalSessionState = 'idle' | 'connecting' | 'open' | 'ended';

export interface TerminalTabModel {
  /** Set when a terminal cannot be opened: the pane explains instead. */
  Blocked: string | null;
  Status: string;
  /** The connect / disconnect button. */
  Button: { Label: string; Disabled: boolean; Action: 'connect' | 'disconnect' };
  Shells: TerminalShell[];
  /** The shell picker only changes what the next session starts. */
  ShellsDisabled: boolean;
}

export interface TerminalTabInput {
  Client: (TerminalSubject & { Terminal?: ClientTerminalView | null }) | null;
  FeatureEnabled: boolean;
  State: TerminalSessionState;
  /** The shell of the open session. */
  ShellLabel: string | null;
  /** Why the last session ended, or why one did not open. */
  Notice: string | null;
}

export function BuildTerminalTabModel(Input: TerminalTabInput): TerminalTabModel {
  const Reason = GetTerminalBlockReason(Input.Client, Input.FeatureEnabled);
  const Shells = Input.Client?.Terminal?.Shells ?? [];
  const Live = Input.State === 'open' || Input.State === 'connecting';
  // A session that is open stays on screen until it ends, whatever is reported
  // about the client in the meantime: the server ends it if it must.
  if (Reason && !Live) {
    return {
      Blocked: DescribeTerminalBlock(Reason),
      Status: Input.Notice || 'Not available',
      Button: { Label: 'Connect', Disabled: true, Action: 'connect' },
      Shells: [],
      ShellsDisabled: true,
    };
  }
  if (Input.State === 'open') {
    return {
      Blocked: null,
      Status: Input.ShellLabel ? `Connected - ${Input.ShellLabel}` : 'Connected',
      Button: { Label: 'Disconnect', Disabled: false, Action: 'disconnect' },
      Shells,
      ShellsDisabled: true,
    };
  }
  if (Input.State === 'connecting') {
    return {
      Blocked: null,
      Status: 'Connecting...',
      Button: { Label: 'Connecting...', Disabled: true, Action: 'connect' },
      Shells,
      ShellsDisabled: true,
    };
  }
  return {
    Blocked: null,
    Status: Input.Notice || (Input.State === 'ended' ? 'Session ended.' : 'Not connected'),
    Button: {
      Label: Input.State === 'ended' ? 'Reconnect' : 'Connect',
      Disabled: false,
      Action: 'connect',
    },
    Shells,
    ShellsDisabled: Shells.length < 2,
  };
}

/** How many characters of drawn output are worth reporting on their own. */
export const ACK_BATCH_CHARS = 16 * 1024;
