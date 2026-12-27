// Audio endpoints on a Client (./client): the reported endpoints, the
// rendered view and the changes announced between trusted samples. The
// Client's methods are thin wrappers over these.
import type { ValidatedAudioDevices } from '../SocketValidation';
import type { AudioEndpointView } from '@showtrak/protocol';
import { Manager as BroadcastManager } from '../Broadcast';
import { TRIGGERS } from '../AlertsManager/triggers';
import {
  buildAudioView,
  diffAudioEndpoints,
  normalizeAudioSnapshot,
  type ObservedAudio,
} from './audio';
import { LastGoodAudio, type AudioReading } from './client-working-state';
import type { Client } from './client';

/**
 * Store an audio report and derive what changed since the last one.
 *
 * Transitions (a device appearing, going, being muted, changing format, a new
 * default) are only derived between two TRUSTED samples of the same audio
 * system, for the reason the application diff gives: the first report of a
 * connection would otherwise announce every device as freshly connected, and a
 * failed sample (an empty list) every device as gone.
 */
export function ApplyAudioDevices(Target: Client, Snapshot: ValidatedAudioDevices): void {
  const Previous = Target.ObservedAudio;
  const Next = normalizeAudioSnapshot(Snapshot);
  const BaselineTrusted = Target.HasAudioTelemetry;
  const SampleTrusted = Next.Status.State === 'ok';
  if (Target._isRepeatReport('audio', Next) && BaselineTrusted === SampleTrusted) {
    Previous.SampledAt = Next.SampledAt;
    Target.AudioDevices.SampledAt = Next.SampledAt;
    return;
  }
  Target.ObservedAudio = Next;
  Target.HasAudioTelemetry = SampleTrusted;
  Target._rebuildAudioView();
  const Baseline = SampleTrusted ? TakeAudioBaseline(Target, Next) : null;
  if (Baseline) {
    for (const Change of diffAudioEndpoints(Baseline.Endpoints, Next.Endpoints)) {
      BroadcastManager.emit('AudioDeviceChanged', Target, {
        ...Change,
        IsCritical: Target.IsAudioDeviceCritical(Change.Endpoint.EndpointID),
      });
    }
    // A critical endpoint's level leaving (or returning to) its allowed range.
    const PreviousOutOfRange = Baseline.OutOfRange;
    const OutOfRange = Target._audioLevelsOutOfRange();
    for (const [EndpointID, Endpoint] of OutOfRange) {
      if (PreviousOutOfRange.has(EndpointID)) continue;
      Target._emitHealthEvent({
        TriggerTypes: [TRIGGERS.AUDIO_VOLUME_OUT_OF_RANGE],
        Severity: 'warning',
        Details: { AudioDevice: { ...Endpoint, IsCritical: true } },
        Condition: { Key: `audio-volume:${EndpointID}`, Active: true },
      });
    }
    for (const [EndpointID, Endpoint] of PreviousOutOfRange) {
      if (OutOfRange.has(EndpointID)) continue;
      Target._emitHealthEvent({
        TriggerTypes: [],
        Severity: 'success',
        Details: { AudioDevice: { ...Endpoint, IsCritical: true } },
        Condition: { Key: `audio-volume:${EndpointID}`, Active: false },
      });
    }
  }
  BroadcastManager.emit('ClientUpdated', Target);
}

// The last good reading of this audio system, replaced by this one.
function TakeAudioBaseline(Target: Client, Next: ObservedAudio): AudioReading | null {
  const Readings = LastGoodAudio.get(Target) || new Map<string, AudioReading>();
  LastGoodAudio.set(Target, Readings);
  const System = Next.Status.Backend || '';
  const Before = Readings.get(System) || null;
  Readings.set(System, {
    Endpoints: Next.Endpoints,
    OutOfRange: Target._audioLevelsOutOfRange(),
  });
  return Before;
}

// Critical endpoints whose level is outside the range they must keep.
export function AudioLevelsOutOfRange(Target: Client): Map<string, AudioEndpointView> {
  const Out = new Map<string, AudioEndpointView>();
  for (const Endpoint of Target.AudioDevices.Endpoints || []) {
    const Issues = Array.isArray(Endpoint.Issues) ? Endpoint.Issues : [];
    if (Endpoint.IsCritical && Issues.some((Issue) => Issue && Issue.Kind === 'volume')) {
      Out.set(Endpoint.EndpointID, Endpoint);
    }
  }
  return Out;
}

export function RebuildAudioView(Target: Client, Refresh: boolean): void {
  const Result = buildAudioView(
    Target.ObservedAudio,
    Target.CriticalAudioDevices,
    Target.HasAudioTelemetry
  );
  Target.AudioDevices = Result.View;
  Target.MissingCriticalAudioDevices = Result.Missing;
  Target.AudioWarnings = Result.Warnings;
  if (Refresh) Target._refreshClientHealthState();
}
