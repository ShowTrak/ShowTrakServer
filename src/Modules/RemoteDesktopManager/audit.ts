// What the audit log is told about Remote Desktop: a session opened, control taken
// and let go, the session's end, and the wall being opened. Never what was on the
// screen or typed.
import type { RemoteDesktopExitPush } from '@showtrak/protocol';
import { DescribeRemoteDesktopExit } from '../../common/remote-desktop';
import { RecordAction, type EditInput } from '../AuditLog/edits';
import { Entity, Line } from '../AuditLog/message';
import { RunWithAuditSource } from '../AuditLog/source';
import { CreateLogger } from '../Logger';
import { AuditStep } from '../Shared/audit-names';

const Logger = CreateLogger('RemoteDesktop');

/** The part of a session its entries are made of. */
export interface SessionRecord {
  UUID: string;
  ClientName: string;
  ScreenNumber: number;
  StartedAt: number;
  AuditSource: string | null;
  /** Whether its opening is in the audit log: only then is the rest. */
  Recorded: boolean;
  /** Control was taken at some point. */
  ControlTaken: boolean;
}

export function FormatDuration(Ms: number): string {
  const Seconds = Math.max(0, Math.round(Ms / 1000));
  const Minutes = Math.floor(Seconds / 60);
  const Hours = Math.floor(Minutes / 60);
  if (Hours > 0) return `${Hours}h ${Minutes % 60}m`;
  if (Minutes > 0) return `${Minutes}m ${Seconds % 60}s`;
  return `${Seconds}s`;
}

function Record(Entry: SessionRecord, Input: Omit<EditInput, 'EntityType'>): Promise<void> {
  const Step = () =>
    AuditStep(() => {
      RecordAction({
        EntityType: 'client',
        EntityID: Entry.UUID,
        EntityName: Entry.ClientName,
        ...Input,
      });
    }).catch((Err: unknown) => Logger.error('Failed to record a Remote Desktop session:', Err));
  // Most of these are brought about by the client, outside any request: attribute
  // them to the surface that opened the session.
  return Entry.AuditSource ? RunWithAuditSource(Entry.AuditSource, Step) : Step();
}

export function RecordOpened(Entry: SessionRecord): Promise<void> {
  return Record(Entry, {
    Summary: Line('Opened Remote Desktop on ', Entity(Entry.ClientName)),
    Details: [`Screen: ${Entry.ScreenNumber}`],
    Severity: 'warning',
  });
}

export function RecordControl(Entry: SessionRecord, Taken: boolean): Promise<void> {
  if (!Entry.Recorded) return Promise.resolve();
  return Record(Entry, {
    Summary: Line(Taken ? 'Took control of ' : 'Let go of control of ', Entity(Entry.ClientName)),
    Details: ['With Remote Desktop'],
    ...(Taken ? { Severity: 'warning' as const } : {}),
  });
}

export function RecordClosed(Entry: SessionRecord, Exit: RemoteDesktopExitPush): Promise<void> {
  return Record(Entry, {
    Summary: Line('Remote Desktop session on ', Entity(Entry.ClientName), ' ended'),
    Details: [
      `Duration: ${FormatDuration(Date.now() - Entry.StartedAt)}`,
      `Control taken: ${Entry.ControlTaken ? 'yes' : 'no'}`,
      DescribeRemoteDesktopExit(Exit),
    ],
  });
}

/** One entry for the window, not one for every picture in it. */
export function RecordWallOpened(): Promise<void> {
  return AuditStep(() => {
    RecordAction({
      EntityType: 'system',
      Summary: Line('Opened the wall of client screens'),
      Severity: 'warning',
    });
  });
}
