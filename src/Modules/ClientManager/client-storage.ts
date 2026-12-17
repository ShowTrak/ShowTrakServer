// Storage volumes on a Client (./client): the reported volumes and the view
// judged against the monitored ones. The Client's methods are thin wrappers
// over these.
import type { ValidatedStorageVolumes } from '../SocketValidation';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { buildStorageView, normalizeStorageSnapshot } from './storage';
import type { Client } from './client';

const Logger = CreateLogger('ClientManager');

/** Store a storage report and judge the monitored volumes against it. */
export function ApplyStorageVolumes(Target: Client, Snapshot: ValidatedStorageVolumes): void {
  const Next = normalizeStorageSnapshot(Snapshot);
  const SampleTrusted = !!Next.Status && Next.Status.State === 'ok';
  if (Target._isRepeatReport('storage', Next) && Target.HasStorageTelemetry === SampleTrusted) {
    Target.ObservedStorage.SampledAt = Next.SampledAt;
    Target.StorageStatus.SampledAt = Next.SampledAt;
    return;
  }
  Target.ObservedStorage = Next;
  Target.HasStorageTelemetry = SampleTrusted;
  Target._rebuildStorageView();
  Logger.debug(`Client ${Target.UUID} Storage volumes updated (${Next.Volumes.length})`);
  BroadcastManager.emit('ClientUpdated', Target);
}

export function RebuildStorageView(Target: Client, Refresh: boolean): void {
  const Result = buildStorageView(
    Target.ObservedStorage,
    Target.CriticalStorageVolumes,
    Target.HasStorageTelemetry
  );
  Target.StorageStatus = Result.View;
  Target.MissingCriticalStorageVolumes = Result.Missing;
  Target.StorageWarnings = Result.Warnings;
  if (Refresh) Target._refreshClientHealthState();
}
