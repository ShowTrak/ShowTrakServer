// ClientManager against a real SQLite database: USB device lists and hotplug
// events, critical USB devices (by serial number, and by name and quantity),
// system info and network interfaces, and critical displays.
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadClientManager, markStarted } = require('../test-support/client-manager-harness');

// Hotplug events are the real-time USB signal: the client sends one per plug
// and the server applies it to the connected list incrementally. That only works
// if applying an event is correct on its own; it used to be papered over by a
// full device list arriving immediately afterwards, which no longer happens.
test('adding a serial-less USB device leaves the other serial-less devices connected', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('dev-1');

  const keyboard = { VendorID: 1, ProductID: 2, ManufacturerName: 'Generic', ProductName: 'Kbd' };
  const hub = { VendorID: 3, ProductID: 4, ManufacturerName: 'Generic', ProductName: 'Hub' };
  const mouse = { VendorID: 5, ProductID: 6, ManufacturerName: 'Logitech', ProductName: 'Mouse' };
  await Manager.SetUSBDeviceList('dev-1', [keyboard, hub]);

  await Manager.USBDeviceAdded('dev-1', mouse);
  const [, afterAdd] = await Manager.Get('dev-1');
  // Matching on a normalised serial number treated every absent serial as equal,
  // so plugging in one unserialised device filtered out every other one; the
  // keyboard and hub simply vanished from the server's view until the next full
  // list arrived.
  assert.equal(afterAdd.ConnectedUSBDeviceList.length, 3);
  assert.deepEqual(afterAdd.ConnectedUSBDeviceList.map((d) => d.ProductName).sort(), [
    'Hub',
    'Kbd',
    'Mouse',
  ]);

  await Manager.USBDeviceRemoved('dev-1', mouse);
  const [, afterRemove] = await Manager.Get('dev-1');
  assert.deepEqual(
    afterRemove.ConnectedUSBDeviceList.map((d) => d.ProductName).sort(),
    ['Hub', 'Kbd'],
    'unplugging one serial-less device must not remove the rest'
  );
});

test('removing one of two identical serial-less devices leaves the other', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('dev-1');

  const adapter = { VendorID: 9, ProductID: 9, ManufacturerName: 'Generic', ProductName: 'DAC' };
  await Manager.SetUSBDeviceList('dev-1', [{ ...adapter }, { ...adapter }]);

  await Manager.USBDeviceRemoved('dev-1', { ...adapter });
  const [, after] = await Manager.Get('dev-1');
  // Nothing distinguishes the two, so exactly one entry is dropped rather than
  // every matching entry.
  assert.equal(after.ConnectedUSBDeviceList.length, 1);
});

test('re-announcing a serialised USB device replaces it rather than duplicating it', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('dev-1');

  await Manager.USBDeviceAdded('dev-1', { SerialNumber: 'S1', ProductName: 'Drive' });
  await Manager.USBDeviceAdded('dev-1', { SerialNumber: 's1', ProductName: 'Drive' });
  const [, after] = await Manager.Get('dev-1');
  // A serial number identifies one physical device, and is matched
  // case-insensitively.
  assert.equal(after.ConnectedUSBDeviceList.length, 1);
});

test('ClientManager updates system info, USB devices, and network interfaces', async () => {
  const { Manager, events } = await loadClientManager();
  await Manager.Create('dev-1');
  await Manager.Create('dev-2');

  const [siErr] = await Manager.SystemInfo(
    'dev-1',
    {
      Hostname: 'STAGE-PC',
      OperatingSystem: 'macOS',
      MacAddresses: { eth0: { ipv4: '10.0.0.7', mac: 'aa:bb' } },
    },
    '10.0.0.7'
  );
  assert.equal(siErr, null);
  const [, afterSI] = await Manager.Get('dev-1');
  assert.equal(afterSI.Hostname, 'STAGE-PC');
  assert.equal(afterSI.OperatingSystem, 'macOS');
  assert.equal(afterSI.MacAddress, 'aa:bb');

  await Manager.SetUSBDeviceList('dev-1', [{ SerialNumber: 'S1' }]);
  await Manager.USBDeviceAdded('dev-1', { SerialNumber: 'S2' });
  await Manager.SetUSBDeviceList('dev-2', [{ SerialNumber: 'S2' }]);
  let [, withUsb] = await Manager.Get('dev-1');
  assert.equal(withUsb.USBDeviceList.length, 2);

  const [markErr] = await Manager.MarkUSBDeviceCritical('dev-1', {
    SerialNumber: 's2',
    ManufacturerName: 'SanDisk',
    ProductName: 'Ultra',
  });
  assert.equal(markErr, null);

  [, withUsb] = await Manager.Get('dev-1');
  const criticalDevice = withUsb.USBDeviceList.find((d) => d.SerialNumber === 'S2');
  assert.equal(criticalDevice.IsCritical, true);

  const [, withUsbOther] = await Manager.Get('dev-2');
  const otherDevice = withUsbOther.USBDeviceList.find((d) => d.SerialNumber === 'S2');
  assert.equal(otherDevice.IsCritical, false);

  assert.deepEqual(await Manager.IsUSBDeviceCritical('dev-1', 'S2'), [null, true]);
  assert.deepEqual(await Manager.IsUSBDeviceCritical('dev-2', 'S2'), [null, false]);

  await Manager.USBDeviceRemoved('dev-1', { SerialNumber: 'S2' });
  [, withUsb] = await Manager.Get('dev-1');
  assert.equal(withUsb.USBDeviceList.length, 2);
  const missingCritical = withUsb.USBDeviceList.find((d) => d.SerialNumber === 'S2');
  assert.equal(!!missingCritical, true);
  assert.equal(missingCritical.IsConnected, false);
  assert.equal(missingCritical.IsCritical, true);

  const [removeErr] = await Manager.RemoveUSBDeviceCritical('dev-1', 'S2');
  assert.equal(removeErr, null);
  [, withUsb] = await Manager.Get('dev-1');
  assert.equal(withUsb.USBDeviceList.length, 1);
  assert.equal(
    withUsb.USBDeviceList.some((d) => d.SerialNumber === 'S2'),
    false
  );

  // Connect + disconnect each broadcast a device event (audio/alerts are handled
  // downstream by the alerts system, not by ClientManager directly).
  assert.ok(events.includes('USBDeviceAdded'));
  assert.ok(events.includes('USBDeviceRemoved'));

  await Manager.SetNetworkInterfaces('dev-1', [
    { name: 'eth0', addresses: [{ family: 'IPv4', address: '10.0.0.7', mac: 'aa:bb' }] },
  ]);
  const [, withNics] = await Manager.Get('dev-1');
  assert.equal(withNics.NetworkInterfaces[0].name, 'eth0');

  // Operations against a missing client return errors.
  assert.match(String((await Manager.SetUSBDeviceList('missing', []))[0]), /not found/i);
  assert.match(String((await Manager.SystemInfo('missing', {}, '0'))[0]), /not found/i);
});

test('ClientManager guards serial-less USB devices by name and quantity', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('kiosk-1');

  // Two identical serial-less dongles are connected.
  await Manager.SetUSBDeviceList('kiosk-1', [
    { ManufacturerName: 'Acme', ProductName: 'Dongle' },
    { ManufacturerName: 'Acme', ProductName: 'Dongle' },
  ]);

  // Marking one captures the current connected count (2) as the expected qty.
  const [markErr] = await Manager.MarkUSBNameCritical('kiosk-1', {
    ManufacturerName: 'Acme',
    ProductName: 'Dongle',
  });
  assert.equal(markErr, null);

  let [, client] = await Manager.Get('kiosk-1');
  assert.equal(client.CriticalUSBNames.length, 1);
  assert.equal(client.CriticalUSBNames[0].Quantity, 2);
  // Both connected cards are flagged critical-by-name, none in shortfall.
  const connectedCards = client.USBDeviceList.filter((d) => d.IsCriticalByName);
  assert.equal(connectedCards.length, 2);
  assert.equal(
    connectedCards.every((d) => d.Shortfall === false),
    true
  );
  assert.equal(client.MissingCriticalUSBNames.length, 0);
  assert.equal(client.Degraded === true, false);

  // Case-insensitive name lookup works.
  assert.deepEqual(await Manager.IsUSBNameCritical('kiosk-1', 'acme dongle'), [null, true]);

  // Unplug one → shortfall (1 of 2). Client is degraded; the surviving card is
  // flagged Shortfall, and no duplicate "missing" card is emitted.
  markStarted(client);
  await Manager.SetUSBDeviceList('kiosk-1', [{ ManufacturerName: 'Acme', ProductName: 'Dongle' }]);
  [, client] = await Manager.Get('kiosk-1');
  assert.equal(client.MissingCriticalUSBNames.length, 1);
  assert.equal(client.USBDeviceList.filter((d) => d.IsCriticalByName).length, 1);
  const short = client.USBDeviceList.find((d) => d.IsCriticalByName);
  assert.equal(short.Shortfall, true);
  assert.equal(short.ConnectedCount, 1);
  assert.equal(short.Quantity, 2);
  assert.equal(client.Degraded, true);
  assert.ok(client.DegradedWarnings.includes('Missing USB Device'));

  // Unplug the last one → a single fully-absent card (0 of 2).
  await Manager.SetUSBDeviceList('kiosk-1', []);
  [, client] = await Manager.Get('kiosk-1');
  const absent = client.USBDeviceList.filter((d) => d.IsCriticalByName);
  assert.equal(absent.length, 1);
  assert.equal(absent[0].IsConnected, false);
  assert.equal(absent[0].ConnectedCount, 0);

  // Removing critical status clears the guard entirely.
  const [removeErr] = await Manager.RemoveUSBNameCritical('kiosk-1', {
    ManufacturerName: 'Acme',
    ProductName: 'Dongle',
  });
  assert.equal(removeErr, null);
  [, client] = await Manager.Get('kiosk-1');
  assert.equal(client.CriticalUSBNames.length, 0);
  assert.equal(client.MissingCriticalUSBNames.length, 0);
  assert.deepEqual(await Manager.IsUSBNameCritical('kiosk-1', 'acme dongle'), [null, false]);
});

test('ClientManager tracks critical displays and flags resolution/refresh changes', async () => {
  const { Manager } = await loadClientManager();
  await Manager.Create('disp-1');

  // Report two connected displays.
  await Manager.SetDisplayList('disp-1', [
    {
      DisplayID: '100',
      Label: 'Primary',
      Width: 1920,
      Height: 1080,
      RefreshRate: 60,
      Primary: true,
    },
    { DisplayID: '200', Label: 'Secondary', Width: 2560, Height: 1440, RefreshRate: 144 },
  ]);
  let [, client] = await Manager.Get('disp-1');
  assert.equal(client.DisplayList.length, 2);

  // Mark the primary display critical; baseline captured from the live report.
  const [markErr] = await Manager.MarkDisplayCritical('disp-1', { DisplayID: '100' });
  assert.equal(markErr, null);
  assert.deepEqual(await Manager.IsDisplayCritical('disp-1', '100'), [null, true]);
  assert.deepEqual(await Manager.IsDisplayCritical('disp-1', '200'), [null, false]);

  [, client] = await Manager.Get('disp-1');
  let primary = client.DisplayList.find((d) => d.DisplayID === '100');
  assert.equal(primary.IsCritical, true);
  assert.equal(primary.Mismatch, false);
  assert.equal(client.MismatchedCriticalDisplays.length, 0);
  assert.equal(client.Degraded, false);

  // Same display, changed resolution/refresh -> mismatch + degraded.
  markStarted(client);
  await Manager.SetDisplayList('disp-1', [
    { DisplayID: '100', Label: 'Primary', Width: 1280, Height: 720, RefreshRate: 30 },
    { DisplayID: '200', Label: 'Secondary', Width: 2560, Height: 1440, RefreshRate: 144 },
  ]);
  [, client] = await Manager.Get('disp-1');
  primary = client.DisplayList.find((d) => d.DisplayID === '100');
  assert.equal(primary.Mismatch, true);
  assert.equal(client.MismatchedCriticalDisplays.length, 1);
  assert.equal(client.Degraded, true);
  assert.ok(client.DegradedWarnings.includes('Display Configuration Changed'));

  // Restoring the original configuration clears the mismatch.
  await Manager.SetDisplayList('disp-1', [
    { DisplayID: '100', Label: 'Primary', Width: 1920, Height: 1080, RefreshRate: 60 },
  ]);
  [, client] = await Manager.Get('disp-1');
  primary = client.DisplayList.find((d) => d.DisplayID === '100');
  assert.equal(primary.Mismatch, false);
  assert.equal(client.MismatchedCriticalDisplays.length, 0);

  // Disconnecting the critical display surfaces it as missing + degraded.
  await Manager.SetDisplayList('disp-1', [
    { DisplayID: '200', Label: 'Secondary', Width: 2560, Height: 1440, RefreshRate: 144 },
  ]);
  [, client] = await Manager.Get('disp-1');
  const missing = client.DisplayList.find((d) => d.DisplayID === '100');
  assert.equal(missing.Missing, true);
  assert.equal(missing.IsConnected, false);
  assert.equal(client.MissingCriticalDisplays.length, 1);
  assert.ok(client.DegradedWarnings.includes('Missing Display'));

  // Removing the critical flag clears everything.
  const [removeErr] = await Manager.RemoveDisplayCritical('disp-1', '100');
  assert.equal(removeErr, null);
  assert.deepEqual(await Manager.IsDisplayCritical('disp-1', '100'), [null, false]);
  [, client] = await Manager.Get('disp-1');
  assert.equal(client.MissingCriticalDisplays.length, 0);
  assert.equal(
    client.DisplayList.some((d) => d.DisplayID === '100'),
    false
  );

  // Operations against a missing client return errors.
  assert.match(String((await Manager.SetDisplayList('nope', []))[0]), /not found/i);
  assert.match(
    String((await Manager.MarkDisplayCritical('nope', { DisplayID: '1' }))[0]),
    /not found/i
  );
});
