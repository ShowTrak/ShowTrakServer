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
  const Between = View.Direction === 'to-client' ? ' to ' : ' from ';
  const Step = () =>
    AuditStep(() => {
      RecordAction({
        EntityType: 'client',
        EntityID: View.UUID,
        EntityName: ClientName,
        Summary: Line(`${Before} ${DescribeTransfer(View)}${Between}`, Entity(ClientName)),
        Details,
        Severity: 'warning',
      });
    }).catch((Err: unknown) => Logger.error('Failed to record a file transfer:', Err));
  return AuditSource ? RunWithAuditSource(AuditSource, Step) : Step();
}

export function RecordStarted(Entry: TransferRecord, View: FileTransferView): Promise<void> {
  const Verb = View.Direction === 'to-client' ? 'Sending' : 'Fetching';
  const { Files, Bytes } = View.Total;
  return Record(Entry, View, Verb, [
    // How much there is to fetch is not known yet.
    ...(View.Direction === 'to-client'
      ? [`Files: ${Files}`, `Size: ${FormatFileSize(Bytes)}`]
      : []),
    Entry.Label,
  ]);
}

export function RecordEnded(Entry: TransferRecord, View: FileTransferView): Promise<void> {
  const Sends = View.Direction === 'to-client';
  if (View.State !== 'done') {
    const Verb = View.Code === 'cancelled' ? 'Cancelled' : 'Could not finish';
    return Record(Entry, View, `${Verb} ${Sends ? 'sending' : 'fetching'}`, [View.Error ?? '']);
  }
  return Record(Entry, View, Sends ? 'Sent' : 'Fetched', [
    `Files: ${Math.max(0, View.Total.Files - View.Failed)}`,
    `Size: ${FormatFileSize(View.Total.Bytes)}`,
    ...(View.Failed ? [`Not transferred: ${View.Failed}`] : []),
  ]);
}
