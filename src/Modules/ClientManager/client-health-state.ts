// The health verdict of a Client (./client): Degraded, its warnings and the
// start-up window inside which inferred faults are held rather than published.
// The Client's methods are thin wrappers over these.
import { OUTDATED_CLIENT_WARNING } from '../../common/client-support';
import { Manager as BroadcastManager } from '../Broadcast';
import { CLIENT_STARTUP_GRACE_MS } from '../Config/constants';
import {
  APPLICATION_ISSUE_WARNING,
  APPLICATION_NOT_FOREGROUND_WARNING,
  APPLICATION_NOT_RESPONDING_WARNING,
} from './health';
import { SYSTEM_CHECK_WARNINGS } from './system-checks';
import { StartupGraceTimers } from './client-working-state';
import { AnnounceServiceFaults } from './client-services';
import { AnnounceLowDiskSpace } from './client-storage';
import type { Client } from './client';

function SameStrings(A: readonly string[], B: readonly string[]): boolean {
  if (A === B) return true;
  if (!Array.isArray(A) || !Array.isArray(B) || A.length !== B.length) return false;
  for (let Index = 0; Index < A.length; Index++) if (A[Index] !== B[Index]) return false;
  return true;
}

export function RefreshClientHealthState(Target: Client): void {
  // Nothing an outdated client reports is used, so that is all there is to say
  // about it. Amber, on every surface that knows what degraded is.
  if (Target.Outdated) {
    Target.Initialising = false;
    Target.Degraded = !!Target.Online;
    const Said = Target.Degraded ? [OUTDATED_CLIENT_WARNING] : [];
    if (!SameStrings(Target.DegradedWarnings, Said)) Target.DegradedWarnings = Said;
    Target._clearStartupGraceTimer();
    return;
  }

  // Each domain is only judged once the client has reported it on this
  // connection. Until then its "missing" list is an artefact of having no
  // data rather than a fault; see HasUSBTelemetry in ./client.
  const ProcessStatusState = String(
    Target.RunningApplications &&
      Target.RunningApplications.Status &&
      Target.RunningApplications.Status.State
      ? Target.RunningApplications.Status.State
      : 'unknown'
  ).toLowerCase();
  const CanEvaluateCriticalApplications =
    Target.HasApplicationTelemetry && ProcessStatusState === 'ok';
  const MissingApplicationCount =
    CanEvaluateCriticalApplications && Array.isArray(Target.MissingCriticalApplications)
      ? Target.MissingCriticalApplications.length
      : 0;
  const Warnings: string[] = [];
  if (MissingApplicationCount > 0) Warnings.push(APPLICATION_ISSUE_WARNING);
  if (CanEvaluateCriticalApplications) {
    const CriticalRunning = (Target.RunningApplications.Items || []).filter(
      (Entry) => Entry.IsCritical && Entry.IsRunning
    );
    if (CriticalRunning.some((Entry) => Entry.RequireResponding && Entry.Responding === false)) {
      Warnings.push(APPLICATION_NOT_RESPONDING_WARNING);
    }
    if (CriticalRunning.some((Entry) => Target._isOutOfForeground(Entry))) {
      Warnings.push(APPLICATION_NOT_FOREGROUND_WARNING);
    }
  }
  // Threshold alarms already waited out their sustain window, and are only
  // ever raised while online, so they are published like any other fault.
  for (const Alarm of Target.ResourceAlarms) Warnings.push(SYSTEM_CHECK_WARNINGS[Alarm.Key]);
  if (Target.HasUSBTelemetry && Array.isArray(Target.USBWarnings)) {
    Warnings.push(...Target.USBWarnings);
  }
  if (Target.HasDisplayTelemetry && Array.isArray(Target.DisplayWarnings)) {
    Warnings.push(...Target.DisplayWarnings);
  }
  if (Target.HasAudioTelemetry && Array.isArray(Target.AudioWarnings)) {
    Warnings.push(...Target.AudioWarnings);
  }
  if (Target.HasNetworkTelemetry && Array.isArray(Target.NetworkWarnings)) {
    Warnings.push(...Target.NetworkWarnings);
  }
  if (Target.HasStorageTelemetry && Array.isArray(Target.StorageWarnings)) {
    Warnings.push(...Target.StorageWarnings);
  }
  if (Target.HasServiceTelemetry) Warnings.push(...Target.ServiceWarnings);

  // Everything above is INFERRED: the client reported what it has, and we
  // concluded something expected is absent. That conclusion is sound but
  // premature on a machine that is still booting, so inside the start-up
  // window it is held rather than published (see CLIENT_STARTUP_GRACE_MS).
  //
  // The integrated reason below is not inferred: an SDK client saying "I am
  // degraded, here is why" is a statement of fact from the thing itself, so
  // it is never held and a self-reporting client stays instantly alertable.
  const HoldingStartupWarnings = Warnings.length > 0 && Target._isWithinStartupGrace();
  const Published = HoldingStartupWarnings ? [] : [...Warnings];
  if (Target.IntegratedDegradedReason) Published.push(Target.IntegratedDegradedReason);

  Target.Initialising = !!Target.Online && HoldingStartupWarnings;
  Target.Degraded = !!Target.Online && Published.length > 0;
  // Kept by reference when the list reads the same, so the push pipeline sees
  // an unchanged field rather than a fresh array on every re-judgement.
  const NextWarnings = Target.Degraded ? Published : [];
  if (!SameStrings(Target.DegradedWarnings, NextWarnings)) Target.DegradedWarnings = NextWarnings;
  // Arm (or stand down) the timer that publishes whatever is still missing
  // when the window closes.
  Target._syncStartupGraceTimer();
  if (!HoldingStartupWarnings) {
    AnnounceServiceFaults(Target);
    AnnounceLowDiskSpace(Target);
  }
}

// Whether this connection is still inside its start-up allowance.
export function IsWithinStartupGrace(Target: Client): boolean {
  if (!Target.Online || Target.OnlineSince == null) return false;
  // Negative when the system clock was set back meanwhile. Held on that basis, a
  // real fault would stay hidden for as long as the step.
  const Elapsed = Date.now() - Target.OnlineSince;
  return Elapsed >= 0 && Elapsed < CLIENT_STARTUP_GRACE_MS;
}

export function ClearStartupGraceTimer(Target: Client): void {
  const Timer = StartupGraceTimers.get(Target);
  if (!Timer) return;
  clearTimeout(Timer);
  StartupGraceTimers.delete(Target);
}

// Keep exactly one timer alive while warnings are being held, firing when the
// window closes. Re-running the health state then either publishes the fault
// (and broadcasts it, so the tile and the alert rules both see it) or finds it
// resolved itself, which is the whole point of waiting.
export function SyncStartupGraceTimer(Target: Client): void {
  if (!Target.Initialising) {
    Target._clearStartupGraceTimer();
    return;
  }
  if (StartupGraceTimers.has(Target)) return;
  const Remaining = Math.max(
    0,
    CLIENT_STARTUP_GRACE_MS - (Date.now() - (Target.OnlineSince ?? Date.now()))
  );
  const Timer = setTimeout(() => {
    StartupGraceTimers.delete(Target);
    const WasDegraded = Target.Degraded;
    const WasInitialising = Target.Initialising;
    Target._refreshClientHealthState();
    // Only speak up if the verdict actually moved: this timer can outlive a
    // client dropped from the cache, and a redundant broadcast would re-render
    // every tile for nothing.
    if (Target.Degraded !== WasDegraded || Target.Initialising !== WasInitialising) {
      BroadcastManager.emit('ClientUpdated', Target);
    }
  }, Remaining);
  if (typeof Timer.unref === 'function') Timer.unref();
  StartupGraceTimers.set(Target, Timer);
}
