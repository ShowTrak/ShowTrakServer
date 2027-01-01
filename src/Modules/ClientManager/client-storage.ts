// Storage volumes on a Client (./client): the reported volumes, the view judged
// against the monitored ones, and the alert for one that runs out of space. The
// Client's methods are thin wrappers over these.
import type { CriticalStorageVolume, StorageVolumeView } from '@showtrak/protocol';
import type { ValidatedStorageVolumes } from '../SocketValidation';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { TRIGGERS } from '../AlertsManager/triggers';
import { BYTES_PER_GB, FreePercentOf, buildStorageView, normalizeStorageSnapshot } from './storage';
import type { Client } from './client';

const Logger = CreateLogger('ClientManager');

// How far past its limit the free space must be again before a volume counts as no
// longer low. A disk that fills slowly passes its limit many times, by a few
// megabytes either way, and would raise an alert each time.
const CLEAR_OF_LIMIT = 1.05;

interface HeldSpace {
  /** The limits it was judged by: changing them is an edit, not something that happened. */
  Limits: string;
  Low: boolean;
  /** What the alerts last heard, or were spared (see JudgeSpace). */
  Told: boolean;
}

// Only there once the volumes were judged on this connection.
const Spaces = new WeakMap<Client, Map<string, HeldSpace>>();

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
  if (Target.HasStorageTelemetry) JudgeSpace(Target);
  // A connection that ended. One bad sample says nothing either way.
  else if (!Target.Online) Spaces.delete(Target);
  if (Refresh) Target._refreshClientHealthState();
}

function LowSpaceIssue(Volume: StorageVolumeView): string | null {
  const Issue = Volume.Issues.find(({ Kind }) => Kind === 'free_percent' || Kind === 'free_space');
  return Issue ? Issue.Message : null;
}

function IsClearOfLimits(Volume: StorageVolumeView, Critical: CriticalStorageVolume): boolean {
  const Percent = FreePercentOf(Volume);
  const { MinFreePercent, MinFreeGB } = Critical;
  if (MinFreePercent !== null && Percent !== null && Percent < MinFreePercent * CLEAR_OF_LIMIT) {
    return false;
  }
  return MinFreeGB === null || Volume.FreeBytes >= MinFreeGB * CLEAR_OF_LIMIT * BYTES_PER_GB;
}

// Judge the free space of every monitored volume. As with services, one that was
// just monitored, or whose limit was just changed, starts from what it is now: that
// is the operator's doing. The first report of a connection is not, so a volume that
// is low then is raised.
function JudgeSpace(Target: Client): void {
  const Held = Spaces.get(Target);
  const Next = new Map<string, HeldSpace>();
  for (const Volume of Target.StorageStatus.Volumes) {
    const { Critical, MountPoint } = Volume;
    if (!Critical) continue;
    const Limits = `${Critical.MinFreePercent}/${Critical.MinFreeGB}`;
    const Kept = Held?.get(MountPoint);
    const Before = Kept && Kept.Limits === Limits ? Kept : null;
    let Low = LowSpaceIssue(Volume) !== null;
    // Unplugged, it says nothing about the space on it.
    if (Before?.Low && !Low) Low = !Volume.IsConnected || !IsClearOfLimits(Volume, Critical);
    Next.set(MountPoint, { Limits, Low, Told: Before ? Before.Told : !!Held && Low });
  }
  // No longer monitored, or by another limit: an alert still held for it is off.
  for (const [MountPoint, Entry] of Held ?? []) {
    if (Entry.Told && Next.get(MountPoint)?.Limits !== Entry.Limits) {
      EmitSpace(Target, MountPoint, false);
    }
  }
  Spaces.set(Target, Next);
}

/**
 * Raise the alert for every monitored volume that ran low. Called whenever the
 * client's health is published, so not while a machine that is still starting up
 * holds its faults back.
 */
export function AnnounceLowDiskSpace(Target: Client): void {
  if (!Target.HasStorageTelemetry) return;
  for (const [MountPoint, Entry] of Spaces.get(Target) ?? []) {
    if (Entry.Low === Entry.Told) continue;
    Entry.Told = Entry.Low;
    EmitSpace(Target, MountPoint, Entry.Low);
  }
}

// That it is over is no alert of its own; it only ends one that is still held back.
function EmitSpace(Target: Client, MountPoint: string, Active: boolean): void {
  const Volume = Target.StorageStatus.Volumes.find((View) => View.MountPoint === MountPoint);
  Target._emitHealthEvent({
    TriggerTypes: Active ? [TRIGGERS.DISK_SPACE_LOW] : [],
    Severity: Active ? 'warning' : 'success',
    Details: { Volume, Reason: Volume ? LowSpaceIssue(Volume) : null, IsCritical: true },
    Condition: { Key: `storage:${MountPoint}`, Active },
  });
}
