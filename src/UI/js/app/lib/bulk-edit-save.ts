// Carries out a bulk edit's jobs over the ordinary update calls.
//
// A few things at a time, and one step after another within a thing. A step that
// fails is noted and the rest goes on: one switched-off machine must not keep
// nineteen others from being saved.
import type { TagView } from '@showtrak/protocol';
import type { ItemRequest } from './bulk-edit-monitoring';
import { PatchChecks, type BulkJob, type BulkStep } from './bulk-edit-plan';
import { NextTagScope } from './bulk-edit-tags';
import type { TagBadgeEntity } from './tag-badges';

/** Jobs under way at once: enough to be quick, few enough to leave the server room. */
const CONCURRENT_JOBS = 4;

type Api = typeof window.API;

export interface BulkSaveContext {
  API: Api;
  /** As they are at the moment of asking, not when the window was opened. */
  Tags: () => TagView[];
  Entities: () => TagBadgeEntity[];
  KioskSettings: (UUID: string) => Record<string, unknown>;
  OnProgress?: (Done: number, Total: number) => void;
}

export interface BulkFailure {
  Name: string;
  Error: string;
}

type Answer = readonly [unknown, unknown?];

function SendItem(API: Api, { UUID, Kind, Action, Payload }: ItemRequest): Promise<Answer> {
  // Each payload was put together for its kind in ./bulk-edit-items.
  const P = Payload as never;
  const Ref = Payload as Record<string, string>;
  const Mark = Action === 'mark';
  switch (Kind) {
    case 'system':
      return Mark
        ? API.MarkClientSystemCheck(UUID, P)
        : API.RemoveClientSystemCheck(UUID, Ref.Key as never);
    case 'apps':
      return Mark
        ? API.MarkClientApplicationCritical(UUID, P)
        : API.RemoveClientApplicationCritical(UUID, Ref.Name!);
    case 'services':
      return Mark
        ? API.MarkClientServiceCritical(UUID, P)
        : API.RemoveClientServiceCritical(UUID, `${Ref.Scope}:${Ref.Name!.toLowerCase()}`);
    case 'usb':
      if ('SerialNumber' in Payload) {
        return Mark
          ? API.MarkClientUSBDeviceCritical(UUID, P)
          : API.RemoveClientUSBDeviceCritical(UUID, Ref.SerialNumber!);
      }
      return Mark
        ? API.MarkClientUSBNameCritical(UUID, P)
        : API.RemoveClientUSBNameCritical(UUID, P);
    case 'displays':
      return Mark
        ? API.MarkClientDisplayCritical(UUID, P)
        : API.RemoveClientDisplayCritical(UUID, Ref.DisplayID!);
    case 'audio':
      return Mark
        ? API.MarkClientAudioDeviceCritical(UUID, P)
        : API.RemoveClientAudioDeviceCritical(UUID, Ref.EndpointID!);
    case 'network':
      return Mark
        ? API.MarkClientNetworkInterfaceCritical(UUID, P)
        : API.RemoveClientNetworkInterfaceCritical(UUID, Ref.Name!);
    case 'storage':
      return Mark
        ? API.MarkClientStorageVolumeCritical(UUID, P)
        : API.RemoveClientStorageVolumeCritical(UUID, Ref.MountPoint!);
  }
}

const NOTHING_TO_DO: Answer = [null];

async function RunStep(Step: BulkStep, Context: BulkSaveContext): Promise<Answer> {
  const { API } = Context;
  switch (Step.Call) {
    case 'client':
      return API.UpdateClient(Step.UUID, Step.Payload);
    case 'dummy':
      return API.UpdateDummyClient(Step.UUID, Step.Payload);
    case 'item':
      return SendItem(API, Step.Request);
    case 'monitor': {
      const Payload = { ...Step.Payload };
      if (Step.Checks.size) {
        const Fresh = await API.GetMonitoringTarget(String(Step.TargetID));
        if (!Fresh) return ['This monitor no longer exists'];
        const Checks = PatchChecks(Fresh.Checks, Step.Checks);
        if (Checks) Payload.Checks = Checks;
      }
      if (!Object.keys(Payload).length) return NOTHING_TO_DO;
      return API.UpdateMonitoringTarget(Step.TargetID as never, Payload as never);
    }
    case 'kiosk': {
      const Payload = { ...Step.Payload };
      // The server takes the settings whole, so the rest of them go along.
      if (Object.keys(Step.Settings).length) {
        Payload.Settings = { ...Context.KioskSettings(Step.UUID), ...Step.Settings };
      }
      return API.UpdateFreeKioskTerminal(Step.UUID, Payload);
    }
    case 'tag': {
      const AllTags = Context.Tags();
      const Tag = AllTags.find((Candidate) => Candidate.TagID === Step.TagID);
      const Scope = Tag && NextTagScope(Tag, Context.Entities(), AllTags, Step.On);
      return Scope ? API.SetTagScope(Step.TagID, Scope) : NOTHING_TO_DO;
    }
  }
}

/** An item's error says which item it was; the rest speak for themselves. */
function Describe(Step: BulkStep, Error: unknown): string {
  const Text = String(Error);
  return Step.Call === 'item' ? `${Step.Request.Title}: ${Text}` : Text;
}

async function RunJob(Job: BulkJob, Context: BulkSaveContext, Failures: BulkFailure[]) {
  for (const Step of Job.Steps) {
    let Problem: unknown;
    try {
      [Problem] = await RunStep(Step, Context);
    } catch (err) {
      Problem = err instanceof Error ? err.message : String(err);
    }
    if (Problem) Failures.push({ Name: Job.Name, Error: Describe(Step, Problem) });
  }
}

/** Run every job. Resolves with what went wrong, which is nothing when all is saved. */
export async function SaveBulkJobs(
  Jobs: readonly BulkJob[],
  Context: BulkSaveContext
): Promise<BulkFailure[]> {
  const Failures: BulkFailure[] = [];
  let Next = 0;
  let Done = 0;
  Context.OnProgress?.(0, Jobs.length);
  const Worker = async () => {
    while (Next < Jobs.length) {
      const Job = Jobs[Next++]!;
      await RunJob(Job, Context, Failures);
      Done += 1;
      Context.OnProgress?.(Done, Jobs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENT_JOBS, Jobs.length) }, Worker));
  return Failures;
}
