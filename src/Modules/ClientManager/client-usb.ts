// USB devices on a Client (./client): the connected list, hot-plug events,
// the rendered view and the per-device transitions announced between reports.
// The Client's methods are thin wrappers over these.
import type { ValidatedUSBDevice } from '../SocketValidation';
import type { USBDevice } from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { TRIGGERS } from '../AlertsManager/triggers';
import { normalizeSerialNumber, usbDeviceModelKey } from './normalizers';
import { buildUSBView } from './usb';
import { trackUSBDevices } from './health';
import { USBMemories } from './client-working-state';
import type { Client } from './client';

const Logger = CreateLogger('ClientManager');

export function ApplyUSBDeviceList(Target: Client, USBDeviceList: ValidatedUSBDevice[]): void {
  const BaselineTrusted = Target.HasUSBTelemetry;
  const List = Array.isArray(USBDeviceList) ? USBDeviceList : [];
  // The periodic resync repeating what is stored: nothing moved, nothing to
  // judge or announce.
  if (Target._isRepeatReport('usb', List) && BaselineTrusted) return;
  Target.ConnectedUSBDeviceList = List;
  Target.HasUSBTelemetry = true;
  Target._rebuildUSBDeviceView();
  Target._trackUSBDevices(BaselineTrusted);
  Logger.debug(`Client ${Target.UUID} USB Device List updated`);
  BroadcastManager.emit('ClientUpdated', Target);
  return;
}

// Moved, re-flashed or failing devices, judged against what was last seen of
// each (see trackUSBDevices). An untrusted pass only records the baseline.
export function EmitUSBTransitions(Target: Client, Trusted: boolean): void {
  let Memory = USBMemories.get(Target);
  if (!Memory) {
    Memory = new Map();
    USBMemories.set(Target, Memory);
  }
  const Transitions = trackUSBDevices(Memory, Target.ConnectedUSBDeviceList, Trusted);
  for (const Transition of Transitions) {
    const Device = Transition.Device;
    const IsCritical =
      Target.IsUSBDeviceCritical(Device.SerialNumber) ||
      Target.USBDeviceList.some(
        (Entry) =>
          Entry.IsCritical &&
          Entry.IsConnected &&
          !Entry.SerialNumber &&
          Entry.Location === Device.Location &&
          Entry.ProductName === (Device.ProductName ?? null)
      );
    const Base = { Device, IsCritical };
    if (Transition.Kind === 'moved') {
      Target._emitHealthEvent({
        TriggerTypes: [TRIGGERS.USB_DEVICE_MOVED],
        Severity: 'warning',
        Details: { ...Base, PreviousLocation: Transition.Previous?.Location ?? null },
      });
    } else if (Transition.Kind === 'firmware') {
      Target._emitHealthEvent({
        TriggerTypes: [TRIGGERS.USB_FIRMWARE_CHANGED],
        Severity: 'warning',
        Details: {
          ...Base,
          PreviousFirmwareVersion: Transition.Previous?.FirmwareVersion ?? null,
        },
      });
    } else {
      Target._emitHealthEvent({
        TriggerTypes: [TRIGGERS.USB_DEVICE_ERROR],
        Severity: 'error',
        Details: Base,
      });
    }
  }
}

export function RebuildUSBDeviceView(Target: Client, Refresh: boolean): void {
  const Result = buildUSBView(
    Array.isArray(Target.ConnectedUSBDeviceList) ? Target.ConnectedUSBDeviceList : [],
    Array.isArray(Target.CriticalUSBDevices) ? Target.CriticalUSBDevices : [],
    Array.isArray(Target.CriticalUSBNames) ? Target.CriticalUSBNames : [],
    Target.HasUSBTelemetry
  );
  Target.CriticalUSBSerials = Target.CriticalUSBDevices.map((Entry) => Entry.SerialNumber);
  Target.USBDeviceList = Result.List;
  Target.MissingCriticalUSBDevices = Result.MissingDevices;
  Target.MissingCriticalUSBNames = Result.MissingNames;
  Target.USBWarnings = Result.Warnings;
  Target.USBCapabilities = Result.Capabilities;
  if (Refresh) Target._refreshClientHealthState();
}

export function AddUSBDevice(Target: Client, Device: USBDevice): void {
  const AddedSerial = normalizeSerialNumber(Device && Device.SerialNumber);
  const Current = Array.isArray(Target.ConnectedUSBDeviceList) ? Target.ConnectedUSBDeviceList : [];
  // A serial number identifies one physical device, so re-announcing it
  // replaces the existing entry rather than duplicating it. Without one there
  // is nothing to match on: matching by serial anyway meant every OTHER
  // serial-less device (null === null) was filtered out, so plugging in one
  // unserialised device erased the rest from the list. Nothing distinguishes
  // two identical serial-less devices, so an add is simply an add.
  Target.ConnectedUSBDeviceList = AddedSerial
    ? Current.filter((Entry) => normalizeSerialNumber(Entry && Entry.SerialNumber) !== AddedSerial)
    : Current.slice();
  Target.ConnectedUSBDeviceList.push(Device || {});
  Target._forgetReport('usb');
  Target._rebuildUSBDeviceView();
  Target._trackUSBDevices(Target.HasUSBTelemetry);
  BroadcastManager.emit('ClientUpdated', Target);
  BroadcastManager.emit('USBDeviceAdded', Target, Device);
  return;
}

export function RemoveUSBDevice(Target: Client, Device: USBDevice): void {
  const RemovedSerial = normalizeSerialNumber(Device && Device.SerialNumber);
  const Current = Array.isArray(Target.ConnectedUSBDeviceList) ? Target.ConnectedUSBDeviceList : [];
  if (RemovedSerial) {
    Target.ConnectedUSBDeviceList = Current.filter(
      (Entry) => normalizeSerialNumber(Entry && Entry.SerialNumber) !== RemovedSerial
    );
  } else {
    // Unplugging one serial-less device used to remove every serial-less
    // device. Drop a single entry matching this device's make/model instead,
    // leaving any identical siblings connected.
    const Index = Current.findIndex(
      (Entry) =>
        !normalizeSerialNumber(Entry && Entry.SerialNumber) &&
        usbDeviceModelKey(Entry) === usbDeviceModelKey(Device)
    );
    Target.ConnectedUSBDeviceList =
      Index === -1 ? Current.slice() : Current.slice(0, Index).concat(Current.slice(Index + 1));
  }
  Target._forgetReport('usb');
  Target._rebuildUSBDeviceView();
  Target._trackUSBDevices(Target.HasUSBTelemetry);
  BroadcastManager.emit('ClientUpdated', Target);
  BroadcastManager.emit('USBDeviceRemoved', Target, Device);
  return;
}
