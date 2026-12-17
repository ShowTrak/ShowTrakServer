// qsys-core's design device checks (CheckDevices): discovery and the cached
// design list, listed devices, amplifier channel faults, categories, Not
// Present, large designs, the time budget and the Debug device table.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  load,
  STATUS_OK,
  startRaw,
  withCore,
  run,
  statusControl,
  DESIGN,
  withDesign,
} = require('../test-support/qsys-core-harness');

test('qsys-core device settings default off and keep the existing session unchanged', async () => {
  const qsys = load();
  const byKey = Object.fromEntries(qsys.Settings.map((s) => [s.Key, s]));
  assert.equal(byKey.CheckDevices.Default, false);
  assert.equal(byKey.DeviceSource.Default, 'discover');
  assert.deepEqual(byKey.DeviceNames.VisibleWhen, [
    { Key: 'CheckDevices', Equals: true },
    { Key: 'DeviceSource', Equals: 'list' },
  ]);
  for (const key of [
    'DeviceAmps',
    'DeviceIo',
    'DeviceCameras',
    'DeviceBridges',
    'DeviceTouchPanels',
  ]) {
    assert.equal(byKey[key].Default, true, key);
  }
  assert.equal(byKey.DeviceOther.Default, false);
  assert.equal(byKey.CheckAmpFaults.Default, true);
  assert.equal(byKey.FlagNotPresent.Default, false);
  assert.equal(byKey.StatusControlName.Default, 'status');
  assert.match(byKey.CheckDevices.Note, /Script Access/);

  const plan = qsys._internal.ParseDevicePlan({});
  assert.deepEqual(plan, {
    Source: 'discover',
    Names: [],
    Categories: ['amp', 'io', 'camera', 'bridge', 'touch'],
    AmpFaults: true,
    FlagNotPresent: false,
    StatusControl: 'status',
  });

  // Off: no component methods are sent and no device fields appear.
  const components = withDesign({ 'Amp-Stage-L': { Controls: [statusControl(2, 'Fault')] } });
  await withCore({ components }, async (core) => {
    const result = await run(qsys, core);
    assert.ok(!result.Degraded, result.DegradedReason);
    assert.equal('Devices' in result, false);
    assert.deepEqual(
      core.received.map((m) => m.method),
      ['StatusGet']
    );
  });
});

test('qsys-core CategorizeType sorts the inventory component types', () => {
  const { CategorizeType } = load()._internal;
  // Types from QSC's developer-community component reference list.
  assert.equal(CategorizeType('amplifier_cxq_status'), 'amp');
  assert.equal(CategorizeType('amplifier_dpa_status'), 'amp');
  assert.equal(CategorizeType('cxq_amplifier'), 'amp');
  assert.equal(CategorizeType('spaq_status'), 'amp');
  assert.equal(CategorizeType('lcqln_status'), 'io');
  assert.equal(CategorizeType('io_status'), 'io');
  assert.equal(CategorizeType('io_dcio_status'), 'io');
  assert.equal(CategorizeType('io_core_nano_status'), 'io');
  assert.equal(CategorizeType('onvif_camera_operative'), 'camera');
  assert.equal(CategorizeType('io_usb_bridge'), 'bridge');
  assert.equal(CategorizeType('usb_uvc'), 'bridge');
  assert.equal(CategorizeType('touch_screen_status'), 'touch');
  assert.equal(CategorizeType('vstreamer_status'), 'other');
  assert.equal(CategorizeType('%PLUGIN%_abc_%FP%_def'), 'other');
  // An unlisted status Type (newer hardware) is placed by keyword; an unlisted
  // Amp Output by its suffix.
  assert.equal(CategorizeType('mpaq_status'), 'amp');
  assert.equal(CategorizeType('ptz_ip_status'), 'bridge');
  assert.equal(CategorizeType('nc_110_status'), 'camera');
  assert.equal(CategorizeType('mpaq_amplifier'), 'amp');
  assert.equal(CategorizeType('widget_status'), 'other');
  // Not devices: DSP blocks, I/O cards, the Core itself, logic, phone lines.
  for (const type of [
    'gain',
    'ramp',
    'audio_file_player',
    'io_card_flex_in_core_8flex',
    'lcqln_line_in',
    'serial_port_usbbr',
    'usb_input',
    'amplifier_cxq_gpio',
    'core_status',
    'status_combiner',
    'pots_control_status_lcqln',
    null,
  ]) {
    assert.equal(CategorizeType(type), null, String(type));
  }
});

test('qsys-core lists the design once per DesignCode, not on every probe', async () => {
  // Component.GetComponents returns every Named Component with its Properties,
  // megabytes on a big design; it only changes when another design is pushed.
  const qsys = load();
  const status = { ...STATUS_OK };
  const components = DESIGN.map((c) => ({ ...c }));
  await withCore({ status, components }, async (core) => {
    const listings = () =>
      core.received.filter((m) => m.method === 'Component.GetComponents').length;
    const first = await run(qsys, core, { CheckDevices: true });
    const second = await run(qsys, core, { CheckDevices: true });
    assert.equal(listings(), 1, 'the second probe used the cached list');
    assert.deepEqual(
      second.Devices.map((d) => d.Name),
      first.Devices.map((d) => d.Name)
    );

    // A new design (new DesignCode) is listed afresh.
    status.DesignCode = 'newDesign01';
    await run(qsys, core, { CheckDevices: true });
    assert.equal(listings(), 2);

    // A listed component the Core no longer knows (error 7) drops the list.
    components.splice(
      components.findIndex((c) => c.Name === 'QIO-FOH'),
      1
    );
    const stale = await run(qsys, core, { CheckDevices: true });
    assert.equal(listings(), 2, 'still served from the cache this time');
    assert.equal(stale.Devices.find((d) => d.Name === 'QIO-FOH').Found, false);
    const fresh = await run(qsys, core, { CheckDevices: true });
    assert.equal(listings(), 3, 'and listed again on the next probe');
    assert.ok(!fresh.Devices.some((d) => d.Name === 'QIO-FOH'));

    // An action (or the registry's invalidation) drops it too.
    qsys.InvalidateCaches({ Address: '127.0.0.1', Settings: { Port: core.port } });
    await run(qsys, core, { CheckDevices: true });
    assert.equal(listings(), 4);
  });
});

test('qsys-core discovers healthy design devices with one round trip for all of them', async () => {
  const qsys = load();
  await withCore({ components: DESIGN }, async (core) => {
    const result = await run(qsys, core, { CheckDevices: true });
    assert.equal(result.Success, true);
    assert.ok(!result.Degraded, result.DegradedReason);
    const names = result.Devices.map((d) => d.Name);
    // Only status components and Amp Outputs: the gain block and the I/O card
    // are not devices and are never read.
    assert.deepEqual(names, [
      'Amp-Stage-L',
      'AmpOut-Stage-L',
      'QIO-FOH',
      'Cam-Rear',
      'USB-Lectern',
      'TSC-Booth',
    ]);
    assert.deepEqual(result.DevicesUnmatched, []);

    // GetComponents with the documented example param, then the Amp Output by
    // GetControls and the rest by Component.Get of the status control only.
    const methods = core.received.map((m) => m.method);
    assert.deepEqual(methods.slice(0, 2), ['StatusGet', 'Component.GetComponents']);
    assert.equal(core.received[1].params, 'test');
    const getControls = core.received.filter((m) => m.method === 'Component.GetControls');
    assert.deepEqual(
      getControls.map((m) => m.params.Name),
      ['AmpOut-Stage-L']
    );
    assert.ok(!core.received.some((m) => m.params && m.params.Name === 'Flex-In'));
    const qio = core.received.find(
      (m) => m.method === 'Component.Get' && m.params.Name === 'QIO-FOH'
    );
    assert.deepEqual(qio.params.Controls, [{ Name: 'status' }]);
    const ids = core.received.slice(2).map((m) => m.id);
    assert.equal(new Set(ids).size, ids.length);
  });
});

test('qsys-core names each device whose status is not OK and quotes its status text', async () => {
  const qsys = load();
  const components = withDesign({
    'Amp-Stage-L': { Controls: [statusControl(2, 'Fault - PSU over temperature')] },
    'Cam-Rear': { Controls: [statusControl(4, 'Missing')] },
    'TSC-Booth': { Controls: [statusControl(1, 'Compromised - LAN B not connected')] },
  });
  await withCore({ components }, async (core) => {
    const result = await run(qsys, core, { CheckDevices: true });
    assert.equal(result.Success, true);
    assert.equal(result.Degraded, true);
    assert.equal(
      result.DegradedReason,
      'Amplifier "Amp-Stage-L" Fault - PSU over temperature; Camera "Cam-Rear" Missing; ' +
        'Touch panel "TSC-Booth" Compromised - LAN B not connected'
    );
  });
});

test('qsys-core reports lit amplifier channel faults, and can skip them', async () => {
  const qsys = load();
  const components = withDesign({
    'AmpOut-Stage-L': {
      Controls: [
        statusControl(0, 'OK'),
        { Name: 'channel.1.protect', Type: 'Boolean', Value: true, String: 'true' },
        { Name: 'channel.2.short', Type: 'Boolean', Value: 1, String: 'true' },
        { Name: 'channel.3.over.current', Type: 'Boolean', Value: 0, String: 'false' },
        // A meter with a fault-like name and the suppress button never count.
        { Name: 'channel.1.clip.meter', Type: 'Float', Value: 1, String: '1' },
        { Name: 'protect.suppress', Type: 'Boolean', Value: true, String: 'true' },
      ],
    },
  });
  await withCore({ components }, async (core) => {
    const result = await run(qsys, core, { CheckDevices: true });
    assert.equal(
      result.DegradedReason,
      'Amplifier "AmpOut-Stage-L" channel fault: channel.1.protect, channel.2.short'
    );
    const before = core.received.length;
    const off = await run(qsys, core, { CheckDevices: true, CheckAmpFaults: false });
    assert.ok(!off.Degraded, off.DegradedReason);
    // With faults off nothing asks for every control.
    const after = core.received.slice(before);
    assert.ok(!after.some((m) => m.method === 'Component.GetControls'));
  });
});

test('qsys-core treats Not Present as fine unless asked, and filters by category', async () => {
  const qsys = load();
  const components = withDesign({
    'QIO-FOH': { Controls: [statusControl(3, 'Not Present')] },
    'USB-Lectern': { Controls: [statusControl(2, 'Fault - no host')] },
  });
  await withCore({ components }, async (core) => {
    const base = { CheckDevices: true };
    const plain = await run(qsys, core, base);
    assert.equal(plain.DegradedReason, 'Bridge "USB-Lectern" Fault - no host');
    const flagged = await run(qsys, core, { ...base, FlagNotPresent: true });
    assert.match(flagged.DegradedReason, /I\/O "QIO-FOH" Not Present/);
    const noBridges = await run(qsys, core, { ...base, DeviceBridges: false });
    assert.ok(!noBridges.Degraded, noBridges.DegradedReason);
    assert.ok(!noBridges.Devices.some((d) => d.Name === 'USB-Lectern'));
  });
});

test('qsys-core Other devices picks up exposed components with a status control', async () => {
  const qsys = load();
  const components = [
    ...DESIGN,
    { Name: 'NV-Encoder', Type: 'vstreamer_status', Controls: [statusControl(2, 'Fault')] },
  ];
  await withCore({ components }, async (core) => {
    const off = await run(qsys, core, { CheckDevices: true });
    assert.ok(!off.Degraded, off.DegradedReason);
    assert.ok(off.DevicesUnmatched.some((c) => c.Name === 'NV-Encoder'));
    const on = await run(qsys, core, { CheckDevices: true, DeviceOther: true });
    // MainGain has no status control: read, then quietly not a device.
    assert.equal(on.DegradedReason, 'Device "NV-Encoder" Fault');
  });
});

test('qsys-core listed devices: found, missing, and without a status control', async () => {
  const qsys = load();
  const components = withDesign({ 'Cam-Rear': { Controls: [statusControl(5, 'Initializing')] } });
  await withCore({ components }, async (core) => {
    const result = await run(qsys, core, {
      CheckDevices: true,
      DeviceSource: 'list',
      DeviceNames: [' Cam-Rear ', 'Amp-Gone', 'MainGain', 'Cam-Rear', ''],
      // Categories do not filter a list.
      DeviceCameras: false,
    });
    assert.equal(result.Degraded, true);
    assert.deepEqual(
      result.Devices.map((d) => d.Name),
      ['Cam-Rear', 'Amp-Gone', 'MainGain']
    );
    assert.equal(
      result.DegradedReason,
      'Camera "Cam-Rear" Initializing; ' +
        'Device "Amp-Gone" not found (check its Code Name and that Script Access is External or All); ' +
        'Device "MainGain" has no "status" control'
    );

    const custom = await run(qsys, core, {
      CheckDevices: true,
      DeviceSource: 'list',
      DeviceNames: ['MainGain'],
      StatusControlName: 'gain',
      CheckAmpFaults: false,
    });
    assert.ok(!custom.Degraded, custom.DegradedReason);
    assert.equal(custom.Devices[0].StatusCode, 0);
    // No amp faults wanted: no GetComponents needed for a list.
    const last = core.received.slice(-1)[0];
    assert.equal(last.method, 'Component.Get');
    assert.deepEqual(last.params, { Name: 'MainGain', Controls: [{ Name: 'gain' }] });
  });
});

test('qsys-core a listed amplifier gets its fault controls read', async () => {
  const qsys = load();
  const components = withDesign({
    'AmpOut-Stage-L': {
      Controls: [
        statusControl(0, 'OK'),
        { Name: 'channel.4.over.current', Type: 'Boolean', Value: true, String: 'true' },
        // Limiter lights are signal level, not faults.
        { Name: 'channel.1.dac.limit', Type: 'Boolean', Value: true, String: 'true' },
        { Name: 'channel.2.limit', Type: 'Boolean', Value: true, String: 'true' },
      ],
    },
  });
  await withCore({ components }, async (core) => {
    const result = await run(qsys, core, {
      CheckDevices: true,
      DeviceSource: 'list',
      DeviceNames: ['AmpOut-Stage-L', 'Amp-Stage-L'],
    });
    assert.equal(
      result.DegradedReason,
      'Amplifier "AmpOut-Stage-L" channel fault: channel.4.over.current'
    );
    // The Status component is not an Amp Output: asked for its status only.
    const status = core.received.find(
      (m) => m.method === 'Component.Get' && m.params.Name === 'Amp-Stage-L'
    );
    assert.ok(status);
  });
});

test('qsys-core Unknown (3) is a fault unless the device says Not Present', async () => {
  const qsys = load();
  const components = withDesign({
    'TSC-Booth': { Controls: [statusControl(3, 'Unknown')] },
    'Amp-Stage-L': { Controls: [statusControl(4, 'Updating firmware')] },
  });
  await withCore({ components }, async (core) => {
    const result = await run(qsys, core, { CheckDevices: true });
    assert.equal(
      result.DegradedReason,
      'Amplifier "Amp-Stage-L" Updating firmware; Touch panel "TSC-Booth" Unknown'
    );
  });
});

test('qsys-core Amp Output faults count even without a status control', async () => {
  const qsys = load();
  const components = withDesign({
    'AmpOut-Stage-L': {
      Controls: [{ Name: 'channel.3.protect', Type: 'Boolean', Value: true, String: 'true' }],
    },
  });
  await withCore({ components }, async (core) => {
    const target = { Address: '127.0.0.1', Settings: { Port: core.port, CheckDevices: true } };
    const result = await qsys.Run(target);
    assert.equal(
      result.DegradedReason,
      'Amplifier "AmpOut-Stage-L" channel fault: channel.3.protect'
    );
    assert.match(qsys.Debug(result, target), /Channel fault/);
  });
});

test('qsys-core reads a large design a few devices at a time', async () => {
  const qsys = load();
  const many = Array.from({ length: 140 }, (_, i) => ({
    Name: `QIO-${i}`,
    Type: 'lcqln_status',
    Controls: [statusControl(0, 'OK')],
  }));
  // Count requests outstanding at the Core: answered only after a short delay.
  let inFlight = 0;
  let peak = 0;
  const server = await startRaw((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\0')) !== -1) {
        const msg = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        const send = (body) =>
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...body }) + '\0');
        if (msg.method === 'StatusGet') send({ result: STATUS_OK });
        else if (msg.method === 'Component.GetComponents') {
          send({ result: many.map((c) => ({ ID: c.Name, Name: c.Name, Type: c.Type })) });
        } else {
          inFlight++;
          peak = Math.max(peak, inFlight);
          setTimeout(() => {
            inFlight--;
            send({ result: { Name: msg.params.Name, Controls: [statusControl(0, 'OK')] } });
          }, 2);
        }
      }
    });
  });
  try {
    const result = await qsys.Run({
      Address: '127.0.0.1',
      Settings: { Port: server.port, Timeout: 5000, CheckDevices: true },
    });
    assert.ok(!result.Degraded, result.DegradedReason);
    assert.equal(result.Devices.length, 128);
    assert.ok(result.Devices.every((d) => d.Read));
    assert.equal(result.DevicesOverLimit, 12);
    assert.ok(peak <= 8, `peak in flight ${peak}`);
  } finally {
    await server.close();
  }
});

test('qsys-core discovery: none exposed, listing refused, and capped reasons', async () => {
  const qsys = load();
  await withCore(
    { components: [{ Name: 'MainGain', Type: 'gain', Controls: [] }] },
    async (core) => {
      const result = await run(qsys, core, { CheckDevices: true });
      assert.equal(
        result.DegradedReason,
        'No design devices found (set Script Access to External or All)'
      );
    }
  );
  await withCore({ componentsError: { code: 10, message: 'Logon required' } }, async (core) => {
    const result = await run(qsys, core, { CheckDevices: true });
    assert.equal(result.DegradedReason, 'Could not list design devices: Logon required (10)');
  });
  const many = Array.from({ length: 8 }, (_, i) => ({
    Name: `QIO-${i}`,
    Type: 'lcqln_status',
    Controls: [statusControl(4, 'Missing')],
  }));
  await withCore({ components: many }, async (core) => {
    const result = await run(qsys, core, { CheckDevices: true });
    const parts = result.DegradedReason.split('; ');
    assert.equal(parts.length, 6);
    assert.equal(parts[5], '3 more device problems');
  });
});

test('qsys-core devices are only read on an Active Core', async () => {
  const qsys = load();
  const status = { ...STATUS_OK, State: 'Standby', IsRedundant: true };
  await withCore({ status, components: DESIGN }, async (core) => {
    const result = await run(qsys, core, { CheckDevices: true, RequireActive: false });
    assert.ok(!result.Degraded, result.DegradedReason);
    assert.equal(result.Devices, null);
    assert.match(result.DevicesSkipped, /Standby/);
    assert.ok(!core.received.some((m) => m.method.startsWith('Component.')));
    const html = qsys.Debug(result, {
      Address: '127.0.0.1',
      Settings: { CheckDevices: true },
    });
    assert.match(html, /Devices not read: Core is Standby/);
  });
});

test('qsys-core keeps the device answers that arrived inside the budget', async () => {
  const qsys = load();
  await withCore({ components: DESIGN, silentDevices: ['Cam-Rear'] }, async (core) => {
    const started = Date.now();
    const result = await run(qsys, core, { CheckDevices: true, Timeout: 700 });
    assert.ok(Date.now() - started < 1500, 'whole probe stays inside the budget');
    assert.equal(result.Success, true);
    assert.equal(result.Degraded, true);
    assert.equal(result.DegradedReason, 'The Core did not finish Component.Get in time');
    const cam = result.Devices.find((d) => d.Name === 'Cam-Rear');
    assert.equal(cam.Read, false);
    const qio = result.Devices.find((d) => d.Name === 'QIO-FOH');
    assert.equal(qio.Read, true);
    assert.equal(qio.StatusCode, 0);
    const html = qsys.Debug(result, { Address: '127.0.0.1', Settings: { CheckDevices: true } });
    assert.match(html, /Not read in time/);
  });
});

test('qsys-core survives fragmented device replies', async () => {
  const qsys = load();
  const components = withDesign({ 'QIO-FOH': { Controls: [statusControl(2, 'Fault')] } });
  await withCore({ components, fragment: true }, async (core) => {
    const result = await run(qsys, core, { CheckDevices: true, Timeout: 4000 });
    assert.equal(result.DegradedReason, 'I/O "QIO-FOH" Fault');
  });
});

test('qsys-core device parsing ignores hostile shapes', () => {
  const { ParseComponentList, ApplyDeviceResult, IsLitFault, CategorizeType } = load()._internal;
  const hostile = { toString: 1, valueOf: 1 };
  assert.deepEqual(ParseComponentList({ not: 'a list' }), []);
  assert.deepEqual(
    ParseComponentList([
      null,
      5,
      { Name: hostile, ID: 'Amp-1', Type: hostile },
      { Name: 'B', Type: 'x' },
    ]),
    [
      { Name: 'Amp-1', Type: null },
      { Name: 'B', Type: 'x' },
    ]
  );
  const reading = {
    Name: 'A',
    Type: null,
    Category: CategorizeType(null),
    Read: false,
    Found: false,
    HasStatus: false,
    StatusCode: null,
    StatusString: null,
    Faults: [],
    FaultsChecked: false,
    Error: null,
  };
  ApplyDeviceResult(
    reading,
    { Controls: [null, { Name: hostile }, { Name: 'Status', Value: hostile, String: hostile }] },
    'status',
    true
  );
  assert.equal(reading.Found, true);
  assert.equal(reading.HasStatus, true);
  assert.equal(reading.StatusCode, null);
  assert.equal(reading.StatusString, null);
  assert.equal(IsLitFault({ Name: 'protect', Type: 'Boolean', Value: hostile }), false);
  assert.equal(IsLitFault({ Name: 'protect', Type: 'Led', Value: 1 }), true);
  assert.equal(IsLitFault({ Name: 'protect', Type: 'Float', Value: 1 }), false);
});

test('qsys-core Debug renders the device table and escapes device strings', async () => {
  const qsys = load();
  const evil = '<img src=x onerror=alert(1)>';
  const components = [
    ...withDesign({ 'Amp-Stage-L': { Controls: [statusControl(2, evil)] } }),
    { Name: evil, Type: `${evil}_status`, Controls: [] },
  ];
  await withCore({ components }, async (core) => {
    const target = {
      Address: '127.0.0.1',
      Settings: { Port: core.port, Timeout: 1500, CheckDevices: true },
    };
    const result = await qsys.Run(target);
    const html = qsys.Debug(result, target);
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img/);
    assert.match(html, /Design devices/);
    assert.match(html, /Amp-Stage-L/);
    assert.match(html, /TSC-Booth/);
    assert.match(html, /Touch panel · type touch_screen_status/);
    assert.match(html, /no channel faults/);
    // An uncategorised status component is listed (escaped) for Other devices.
    assert.match(html, /Not in a device category: &lt;img/);
    // Not status components: never read, never listed.
    assert.doesNotMatch(html, /Flex-In/);
    assert.doesNotMatch(html, /MainGain/);
  });
});
