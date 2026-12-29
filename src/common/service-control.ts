// Starting, stopping and restarting a client's services: what both processes
// need to agree on. The server decides whether a request may be sent; the
// renderer asks the same question to say, before anybody presses anything, why
// it would not be. Compiled into both programs: no Node and no DOM here.

import {
  DescribeElevationBlock,
  GetElevationBlockReason,
  type ElevationSubject,
} from './elevation';

/** The protocol's `ServiceAction`, which this folder cannot import. */
export type ServiceControlAction = 'start' | 'stop' | 'restart';

/** The part of a service this file reads. */
export interface ControllableService {
  Scope: 'system' | 'user';
  Startup?: string | null;
  BuiltIn?: boolean;
}

/**
 * Whether it takes administrator rights. Every service of Windows does, a
 * per-user one too; elsewhere what is the account's own needs nothing.
 * `Platform` is what the client reported its services with (Node's name for it).
 */
export function ServiceNeedsAdministrator(Platform: string, Service: ControllableService): boolean {
  return Service.Scope !== 'user' || (Platform !== 'linux' && Platform !== 'darwin');
}

/** Why a service on this client cannot be started, stopped or restarted, or null when it can. */
export function GetServiceControlBlock(
  Client: ElevationSubject,
  Platform: string,
  Service: ControllableService,
  Action: ServiceControlAction
): string | null {
  if (Service.BuiltIn) return 'This service belongs to the operating system.';
  if (Action !== 'stop' && Service.Startup === 'disabled') {
    return 'This service is disabled on that machine.';
  }
  if (!ServiceNeedsAdministrator(Platform, Service)) return null;
  const Reason = GetElevationBlockReason(Client);
  return Reason ? DescribeElevationBlock(Reason, 'service') : null;
}
