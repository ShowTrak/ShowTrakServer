// State shared by the MonitoringTargetManager modules: the two table
// repositories and the live target list. It lives in this one module so every
// reader sees the list Init last published, never a copy taken before an await.
import { Manager as DB } from '../DB';
import { CreateMonitoringTargetsRepository } from '../DB/repositories/monitoring-targets';
import { CreateMonitoringChecksRepository } from '../DB/repositories/monitoring-checks';
import type { MonitoringTarget } from './target';

export const TargetsRepo = CreateMonitoringTargetsRepository(DB);
export const ChecksRepo = CreateMonitoringChecksRepository(DB);

export let TargetList: MonitoringTarget[] = [];

// Init and Reload replace the list wholesale; everything else reads it or
// changes it in place.
export function SetTargetList(Next: MonitoringTarget[]): void {
  TargetList = Next;
}
