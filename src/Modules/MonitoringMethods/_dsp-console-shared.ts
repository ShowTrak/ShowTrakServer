// Shared plumbing for the mixing console and DSP checks (Yamaha consoles,
// Q-SYS Core, Biamp Tesira, Symetrix DSP, TASCAM MX-8A). Each opens one short
// TCP session per probe, reads a snapshot of the device and reports it the same
// way: the address, port and budget come from the same settings, a probe that
// cannot connect is offline (Degraded when the host turned it away), a reached
// device's result opens with the same fields, and its debug panel with the same
// rows.
import { FormatLatency, HealthPill, Note, Row, Rows, TextRow } from './debug';
import type { TcpSession } from './_tcp-session';
import type { MonitoringResult, MonitoringTargetLike } from './types';

export interface TcpConfig {
  Address: string;
  Port: number;
  TimeoutMs: number;
}

// The address, port and session budget from a check's target and settings.
export function ParseTcpConfig(
  Target: MonitoringTargetLike,
  DefaultPort: number,
  DefaultTimeoutMs: number
): TcpConfig {
  const Cfg = (Target && Target.Settings) || {};
  const Port = Number(Cfg.Port);
  const Timeout = Number(Cfg.Timeout);
  return {
    Address: Target && Target.Address ? String(Target.Address).trim() : '',
    Port: Number.isFinite(Port) && Port > 0 ? Port | 0 : DefaultPort,
    TimeoutMs: Number.isFinite(Timeout) && Timeout > 0 ? Timeout : DefaultTimeoutMs,
  };
}

// A reply that will never come: the session settled (timeout, close or error)
// while a request was waiting, so the result is already decided.
export class SessionEnded extends Error {}

export type ProbeFailure = { Reachable: false; Error: string; Refused: boolean };

// What one probe session found: no answer at all, or the snapshot it read.
export type SessionProbe<S> = ProbeFailure | { Reachable: true; LatencyMs: number; Snapshot: S };

// A socket error as a probe result. A refused or reset connection means the
// host answered but nothing is listening.
export function SocketFailure(Message: string): ProbeFailure {
  return {
    Reachable: false,
    Error: Message,
    Refused: Message.includes('ECONNREFUSED') || Message.includes('ECONNRESET'),
  };
}

// The probe's reads threw: the device counts as unreachable, with the error,
// unless the session had already settled and the result is decided.
export function FinishWithReadError<S>(Session: TcpSession<SessionProbe<S>>, Err: unknown): void {
  if (Err instanceof SessionEnded) return; // already settled by timeout/close
  Session.Finish({
    Reachable: false,
    Error: Err instanceof Error ? Err.message : String(Err),
    Refused: false,
  });
}

// The check's result for a probe that reached nothing: Degraded rather than
// plain offline when the host refused the connection.
export function UnreachableResult(Probe: ProbeFailure): MonitoringResult {
  return { Success: false, ...(Probe.Refused ? { Degraded: true } : {}), Error: Probe.Error };
}

// How the result for a reached device opens: Success, then Degraded with every
// reason when there are any, then the latency. The method's own fields follow.
export function ReachedResult(Reasons: string[], LatencyMs: number): MonitoringResult {
  return {
    Success: true,
    ...(Reasons.length ? { Degraded: true, DegradedReason: Reasons.join('; ') } : {}),
    LatencyMs,
  };
}

// The rows a debug panel opens with: the host, the health pill and the reply
// time, or the error when the device was not reached.
export function DebugHead(
  Result: MonitoringResult,
  Config: { Address: string; Port: number },
  Unreached: string
): string[] {
  const Reachable = !!(Result && Result.Success === true);
  return [
    TextRow('Host', `${Config.Address || '-'}:${Config.Port}`),
    Row('Status', HealthPill(Result, 'Healthy')),
    Reachable
      ? Row('Reply time', `<span class="font-monospace">${FormatLatency(Result.LatencyMs)}</span>`)
      : TextRow('Error', (Result && Result.Error) || Unreached),
  ];
}

// The head rows with one note under them, for a panel with nothing else to show.
export function HeadAndNote(Head: string[], Text: string): string {
  return Rows(Head) + '<div class="mt-2">' + Note(Text) + '</div>';
}
