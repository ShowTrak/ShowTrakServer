// What the audit log is told about the files of a client: what was changed or opened
// there. Looking changes nothing, and is not in it. Transfers have lines of their own
// (../FileTransferManager/audit).
import type { AuditSegment, FileJobView, FileRequest } from '@showtrak/protocol';
import { DescribeItems, NameOf } from '../../common/files';
import { RecordAction } from '../AuditLog/edits';
import { Entity, Line, Value } from '../AuditLog/message';
import { RunWithAuditSource } from '../AuditLog/source';
import { CreateLogger } from '../Logger';
import { AuditStep } from '../Shared/audit-names';

const Logger = CreateLogger('Files');

const MAX_PATHS = 10;

export interface FilesRecord {
  UUID: string;
  ClientName: string;
  /** The surface it was asked from: a job ends outside any request. */
  AuditSource: string | null;
}

function Record(
  { UUID, ClientName, AuditSource }: FilesRecord,
  Summary: AuditSegment[],
  Details: string[]
): Promise<void> {
  const Step = () =>
    AuditStep(() => {
      RecordAction({
        EntityType: 'client',
        EntityID: UUID,
        EntityName: ClientName,
        Summary,
        Details,
        Severity: 'warning',
      });
    }).catch((Err: unknown) => Logger.error('Failed to record what was done with files:', Err));
  return AuditSource ? RunWithAuditSource(AuditSource, Step) : Step();
}

/** Something small was done. `Path` is what came of it. */
export function RecordRequest(
  About: FilesRecord,
  Request: FileRequest,
  Path: string
): Promise<void> {
  const Name = Value(NameOf(Path));
  const On = [' on ', Entity(About.ClientName)] as const;
  switch (Request.Op) {
    case 'make':
      return Record(About, Line('Created the folder ', Name, ...On), [Path]);
    case 'rename':
      return Record(About, Line('Renamed ', Value(NameOf(Request.Path)), ' to ', Name, ...On), [
        Request.Path,
      ]);
    case 'open':
      return Record(About, Line('Opened ', Name, ...On), [Path]);
    default:
      return Promise.resolve();
  }
}

const DONE = { copy: 'Copied ', move: 'Moved ', delete: 'Deleted ' };
const NOT_DONE = { copy: 'copying ', move: 'moving ', delete: 'deleting ' };

/** A job is over. */
export function RecordJob(
  About: FilesRecord,
  View: FileJobView,
  { Paths, Folder }: { Paths: string[]; Folder?: string }
): Promise<void> {
  const Items = Value(DescribeItems(View.Name, View.Count));
  const Verb =
    View.State === 'done'
      ? DONE[View.Action]
      : `${View.Cancelled ? 'Cancelled' : 'Could not finish'} ${NOT_DONE[View.Action]}`;
  return Record(About, Line(Verb, Items, ' on ', Entity(About.ClientName)), [
    ...(View.Error && !View.Cancelled ? [View.Error] : []),
    ...(View.Failed ? [`Failed: ${View.Failed}`] : []),
    ...(View.NotBinned ? [`Not deleted: ${View.NotBinned.length}`] : []),
    ...(Folder ? [`To: ${Folder}`] : []),
    ...Paths.slice(0, MAX_PATHS),
    ...(Paths.length > MAX_PATHS ? [`and ${Paths.length - MAX_PATHS} more`] : []),
  ]);
}
