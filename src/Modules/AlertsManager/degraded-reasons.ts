// Why a client is degraded, for its alert: the warnings its tile shows, each with
// the monitored items it is about ("Low Disk Space: Media"). A warning that is
// about no item (high CPU usage), and the reason of a dummy client, a FreeKiosk
// terminal or an SDK client, says enough by itself.
import { Rows, Text, Unique, type Row } from '../AuditLog/status-items';
import { AUDIO_WARNINGS } from '../ClientManager/audio';
import { DISPLAY_WARNINGS } from '../ClientManager/display';
import {
  APPLICATION_ISSUE_WARNING,
  APPLICATION_NOT_FOREGROUND_WARNING,
  APPLICATION_NOT_RESPONDING_WARNING,
} from '../ClientManager/health';
import { NETWORK_WARNINGS } from '../ClientManager/network';
import { STORAGE_WARNINGS } from '../ClientManager/storage';
import { USB_WARNINGS } from '../ClientManager/usb';
import type { AlertEntityLike } from './types';

// A rack that loses its dock must not turn an alert into a page.
const MAX_NAMES = 3;
const MAX_REASONS = 4;

type Warnings = Readonly<Record<string, string>>;

function listsOf(Client: AlertEntityLike): Array<[List: unknown, Warnings: Warnings]> {
  const Inside = (Value: unknown, Key: string) =>
    Value && typeof Value === 'object' ? (Value as Row)[Key] : null;
  return [
    [Client.USBDeviceList, USB_WARNINGS],
    [Client.DisplayList, DISPLAY_WARNINGS],
    [Inside(Client.AudioDevices, 'Endpoints'), AUDIO_WARNINGS],
    [Inside(Client.NetworkStatus, 'Interfaces'), NETWORK_WARNINGS],
    [Inside(Client.StorageStatus, 'Volumes'), STORAGE_WARNINGS],
  ];
}

function nameOf(Item: Row): string {
  return (
    Text(Item.ProductName) ||
    Text(Item.Label) ||
    Text(Item.Name) ||
    Text(Item.ManufacturerName) ||
    Text(Item.MountPoint) ||
    Text(Item.SerialNumber) ||
    (Number(Item.ScreenNumber) > 0 ? `Display ${Number(Item.ScreenNumber)}` : '')
  );
}

// What a monitored application's entry is at fault for, in the order it is judged.
function applicationWarning(Item: Row): string[] {
  if (!Item.IsRunning) return [APPLICATION_ISSUE_WARNING];
  const Found: string[] = [];
  if (Item.RequireResponding && Item.Responding === false) {
    Found.push(APPLICATION_NOT_RESPONDING_WARNING);
  }
  if (Item.RequireForeground && !Item.IsForeground) Found.push(APPLICATION_NOT_FOREGROUND_WARNING);
  return Found;
}

function namesByWarning(Client: AlertEntityLike): Map<string, string[]> {
  const Names = new Map<string, string[]>();
  const Add = (Warning: string | undefined, Item: Row) => {
    const Name = nameOf(Item);
    if (!Warning || !Name) return;
    const Known = Names.get(Warning) ?? [];
    if (!Known.includes(Name)) Names.set(Warning, [...Known, Name]);
  };
  for (const [List, Warnings] of listsOf(Client)) {
    for (const Item of Rows(List)) {
      for (const Issue of Rows(Item.Issues)) Add(Warnings[Text(Issue.Kind)], Item);
    }
  }
  const Applications = Client.RunningApplications as { Items?: unknown } | null | undefined;
  for (const Item of Rows(Applications?.Items)) {
    if (!Item.IsCritical) continue;
    for (const Warning of applicationWarning(Item)) Add(Warning, Item);
  }
  return Names;
}

/** "A, B, C and 2 more", or with semicolons between the parts: "A; B; and 2 more" */
function shortened(Values: readonly string[], Max: number, Separator: ', ' | '; '): string {
  const Rest = Values.length - Max;
  if (Rest <= 0) return Values.join(Separator);
  const Shown = Values.slice(0, Max).join(Separator);
  return `${Shown}${Separator === '; ' ? Separator : ' '}and ${Rest} more`;
}

/** One line per warning the client shows. Empty when it gives none. */
export function DegradedReasons(Client: AlertEntityLike): string[] {
  const Shown = Array.isArray(Client.DegradedWarnings) ? Client.DegradedWarnings : [];
  const Warnings = Unique(Shown.map(Text));
  if (!Warnings.length) return [];
  const Names = namesByWarning(Client);
  return Warnings.map((Warning) => {
    const About = Names.get(Warning);
    return About ? `${Warning}: ${shortened(About, MAX_NAMES, ', ')}` : Warning;
  });
}

/** Those reasons in one sentence; null when there are none. */
export function DescribeReasons(Reasons: unknown): string | null {
  const List = Array.isArray(Reasons) ? Reasons.map(Text).filter(Boolean) : [];
  return List.length ? shortened(List, MAX_REASONS, '; ') : null;
}
