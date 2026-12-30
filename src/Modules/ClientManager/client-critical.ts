// The Client's (./client) own list for each monitored kind, kept the same way
// whatever the kind: replaced on load, looked up, and marked or unmarked one
// entry at a time, with that kind's view rebuilt after every change. A
// ClientCriticalList names which list and which view; ./critical-kind does the
// bookkeeping.
import type {
  CriticalAudioDevice,
  CriticalDisplay,
  CriticalNetworkInterface,
  CriticalService,
  CriticalStorageVolume,
  CriticalUSBDevice,
  CriticalUSBName,
} from '@showtrak/protocol';
import { AUDIO_KIND } from './audio';
import { DISPLAY_KIND } from './display';
import { APPLICATION_KIND, type CriticalApplicationEntry } from './applications';
import {
  CriticalListFrom,
  HasCriticalEntry,
  WithCriticalEntry,
  WithoutCriticalEntry,
  type CriticalKind,
} from './critical-kind';
import { USB_NAME_KIND, USB_SERIAL_KIND } from './usb';
import { NETWORK_KIND } from './network';
import { STORAGE_KIND } from './storage';
import { SERVICE_KIND } from './services';
import { RebuildServiceView } from './client-services';
import type { Client } from './client';

export interface ClientCriticalList<Entry> {
  Kind: CriticalKind<Entry>;
  Get(Target: Client): Entry[];
  Set(Target: Client, List: Entry[]): void;
  Rebuild(Target: Client): void;
}

export const USB_SERIALS: ClientCriticalList<CriticalUSBDevice> = {
  Kind: USB_SERIAL_KIND,
  Get: (Target) => Target.CriticalUSBDevices,
  Set: (Target, List) => {
    Target.CriticalUSBDevices = List;
  },
  Rebuild: (Target) => Target._rebuildUSBDeviceView(),
};

export const USB_NAMES: ClientCriticalList<CriticalUSBName> = {
  Kind: USB_NAME_KIND,
  Get: (Target) => Target.CriticalUSBNames,
  Set: (Target, List) => {
    Target.CriticalUSBNames = List;
  },
  Rebuild: (Target) => Target._rebuildUSBDeviceView(),
};

export const DISPLAYS: ClientCriticalList<CriticalDisplay> = {
  Kind: DISPLAY_KIND,
  Get: (Target) => Target.CriticalDisplays,
  Set: (Target, List) => {
    Target.CriticalDisplays = List;
  },
  Rebuild: (Target) => Target._rebuildDisplayView(),
};

export const APPLICATIONS: ClientCriticalList<CriticalApplicationEntry> = {
  Kind: APPLICATION_KIND,
  Get: (Target) => Target.CriticalApplications,
  Set: (Target, List) => {
    Target.CriticalApplications = List;
  },
  Rebuild: (Target) => Target._rebuildRunningApplicationsView(),
};

export const AUDIO_DEVICES: ClientCriticalList<CriticalAudioDevice> = {
  Kind: AUDIO_KIND,
  Get: (Target) => Target.CriticalAudioDevices,
  Set: (Target, List) => {
    Target.CriticalAudioDevices = List;
  },
  Rebuild: (Target) => Target._rebuildAudioView(),
};

export const NETWORK_INTERFACES: ClientCriticalList<CriticalNetworkInterface> = {
  Kind: NETWORK_KIND,
  Get: (Target) => Target.CriticalNetworkInterfaces,
  Set: (Target, List) => {
    Target.CriticalNetworkInterfaces = List;
  },
  Rebuild: (Target) => Target._rebuildNetworkView(),
};

export const STORAGE_VOLUMES: ClientCriticalList<CriticalStorageVolume> = {
  Kind: STORAGE_KIND,
  Get: (Target) => Target.CriticalStorageVolumes,
  Set: (Target, List) => {
    Target.CriticalStorageVolumes = List;
  },
  Rebuild: (Target) => Target._rebuildStorageView(),
};

export const SERVICES: ClientCriticalList<CriticalService> = {
  Kind: SERVICE_KIND,
  Get: (Target) => Target.CriticalServices,
  Set: (Target, List) => {
    Target.CriticalServices = List;
  },
  Rebuild: (Target) => void RebuildServiceView(Target),
};

/** Replace the whole list (on load). */
export function ReplaceList<Entry>(
  Target: Client,
  List: ClientCriticalList<Entry>,
  Raw: unknown
): void {
  List.Set(Target, CriticalListFrom(List.Kind, Raw));
  List.Rebuild(Target);
}

export function HasEntry<Entry>(
  Target: Client,
  List: ClientCriticalList<Entry>,
  RawKey: unknown
): boolean {
  return HasCriticalEntry(List.Kind, List.Get(Target), RawKey);
}

/** Add or replace one entry. Returns whether it was new. */
export function MarkEntry<Entry>(
  Target: Client,
  List: ClientCriticalList<Entry>,
  Raw: unknown
): boolean {
  const Next = WithCriticalEntry(List.Kind, List.Get(Target), Raw);
  if (!Next) return false;
  List.Set(Target, Next.List);
  List.Rebuild(Target);
  return Next.Added;
}

/** Remove the entry under a key. Returns whether there was one. */
export function UnmarkEntry<Entry>(
  Target: Client,
  List: ClientCriticalList<Entry>,
  RawKey: unknown
): boolean {
  const Next = WithoutCriticalEntry(List.Kind, List.Get(Target), RawKey);
  if (!Next) return false;
  List.Set(Target, Next);
  List.Rebuild(Target);
  return true;
}
