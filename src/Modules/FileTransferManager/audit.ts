// What the audit log is told about file transfers: that one was started, and what came
// of it. Never what is in the files.
import type { FileTransferView } from '@showtrak/protocol';
import { DescribeTransfer, FormatFileSize } from '../../common/file-transfer';
import { RecordAction } from '../AuditLog/edits';
import { Entity, Line } from '../AuditLog/message';
import { RunWithAuditSource } from '../AuditLog/source';
import { CreateLogger } from '../Logger';
import { AuditStep } from '../Shared/audit-names';

const Logger = CreateLogger('FileTransfer');

export interface TransferRecord {
  ClientName: string;
  /** The surface it was started from: most of it happens outside any request. */
  AuditSource: string | null;
  /** What it was done with. */
  Label: string;
}

function Record(
  { ClientName, AuditSource }: TransferRecord,
  View: FileTransferView,
  Before: string,
  Details: string[]
): Promise<void> {
  const What = `${Before} ${DescribeTransfer(View)}`;
  const Client = Entity(ClientName);
  const Summary = View.Between
    ? Line(`${What} from `, Entity(View.Between.From.Name), ' to ', Client)
    : Line(`${What}${View.Direction === 'to-client' ? ' to ' : ' from '}`, Client);
  const Step = () =>
    AuditStep(() => {
      RecordAction({
        EntityType: 'client',
        EntityID: View.UUID,
        EntityName: ClientName,
        Summary,
        Details,
        Severity: 'warning',
      });
    }).catch((Err: unknown) => Logger.error('Failed to record a file transfer:', Err));
  return AuditSource ? RunWithAuditSource(AuditSource, Step) : Step();
}

/** `Sending`, `sending` and `Sent`, for which way it goes. */
function VerbsOf({ Direction, Between, Failed }: FileTransferView): [string, string] {
  if (Between) {
    // What was not all there is still where it was as well.
    return [Between.Move ? 'Moving' : 'Copying', Between.Move && !Failed ? 'Moved' : 'Copied'];
  }
  return Direction === 'to-client' ? ['Sending', 'Sent'] : ['Fetching', 'Fetched'];
}

export function RecordStarted(Entry: TransferRecord, View: FileTransferView): Promise<void> {
  const { Files, Bytes } = View.Total;
  return Record(Entry, View, VerbsOf(View)[0], [
    // How much there is to fetch is not known yet.
    ...(View.Direction === 'to-client' && !View.Between
      ? [`Files: ${Files}`, `Size: ${FormatFileSize(Bytes)}`]
      : []),
    Entry.Label,
  ]);
}

export function RecordEnded(Entry: TransferRecord, View: FileTransferView): Promise<void> {
  const [Doing, Done] = VerbsOf(View);
  if (View.State !== 'done') {
    const Verb = View.Code === 'cancelled' ? 'Cancelled' : 'Could not finish';
    return Record(Entry, View, `${Verb} ${Doing.toLowerCase()}`, [View.Error ?? '']);
  }
  return Record(Entry, View, Done, [
    `Files: ${View.DoneFiles}`,
    `Size: ${FormatFileSize(View.DoneBytes)}`,
    ...(View.Failed ? [`Not transferred: ${View.Failed}`] : []),
  ]);
}
