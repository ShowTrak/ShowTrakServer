// FreeKioskManager: the fan-out of commands, captures, polling on demand and
// the alarms judged from its readings, against a fake FreeKiosk device
// (test/helpers/freekiosk-device.js). CRUD, the API key, slugs and group
// ordering are in freekiosk-manager.test.js.
//
// Backed by the same in-memory DB stub (test-support/freekiosk-manager-harness.js).
const test = require('node:test');
const assert = require('node:assert/strict');

const { withManager } = require('../test-support/freekiosk-manager-harness');
const { startFreeKioskDevice } = require('./helpers/freekiosk-device');

// ---- Commands and captures ------------------------------------------------

test('an unknown command is refused before anything is sent', async () => {
  await withManager(async (Manager) => {
    const [, created] = await Manager.Create({ Address: '127.0.0.1' });
    for (const id of ['js', 'nope', '']) {
      const [err] = await Manager.SendCommand([created.UUID], id);
      assert.match(String(err), /unknown freekiosk command/i);
    }
  });
});

test('a command fans out and reports per-terminal results', async () => {
  const device = await startFreeKioskDevice({});
  try {
    await withManager(async (Manager) => {
      const [, good] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      const [, bad] = await Manager.Create({ Address: '127.0.0.1', Port: 1 });

      const [err, summary] = await Manager.SendCommand([good.UUID, bad.UUID, 'ghost'], 'wake');
      assert.equal(err, null);
      assert.equal(summary.Total, 3);
      // One unreachable terminal must not stop the others being commanded.
      assert.equal(summary.Succeeded, 1);
      assert.equal(summary.Failed, 2);
      const ok = summary.Results.find((r) => r.UUID === good.UUID);
      assert.equal(ok.Success, true);
      assert.equal(ok.Error, null);
      assert.ok(summary.Results.find((r) => r.UUID === 'ghost').Error);
    });
  } finally {
    await device.close();
  }
});

test('a device with remote control disabled is recorded as such', async () => {
  const device = await startFreeKioskDevice({ allowControl: false });
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      const before = await Manager.Get(created.UUID);
      // Unknowable until something is sent: the device only reveals the setting
      // by refusing a command.
      assert.equal(before[1].ControlEnabled, null);

      const [, summary] = await Manager.SendCommand([created.UUID], 'wake');
      assert.equal(summary.Succeeded, 0);
      const after = await Manager.Get(created.UUID);
      assert.equal(after[1].ControlEnabled, false);
      assert.equal(after[1].Metrics.control_enabled, null);
    });
  } finally {
    await device.close();
  }
});

test('a successful command marks remote control as available', async () => {
  const device = await startFreeKioskDevice({});
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      await Manager.SendCommand([created.UUID], 'wake');
      const [, terminal] = await Manager.Get(created.UUID);
      assert.equal(terminal.ControlEnabled, true);
    });
  } finally {
    await device.close();
  }
});

test('a refused privileged command is reported as a failure', async () => {
  const device = await startFreeKioskDevice({ refuseCommands: true });
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      const [, summary] = await Manager.SendCommand([created.UUID], 'reboot');
      assert.equal(summary.Succeeded, 0);
      assert.equal(summary.Results[0].Error, 'Reboot requires Device Owner mode');
    });
  } finally {
    await device.close();
  }
});

test("a command the terminal's mode makes meaningless never reaches the device", async () => {
  // FreeKiosk answers a WebView command in app mode with executed:true and does
  // nothing, confirmed against a real device, where POSTing a URL in app mode
  // left webview.currentUrl untouched. Sending it anyway would have ShowTrak
  // report a success on the device's behalf that never happened, so the refusal
  // happens here and the request is never made at all.
  const device = await startFreeKioskDevice({});
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({
        Address: '127.0.0.1',
        Port: device.port,
        Settings: { DisplayMode: 'external_app', ModePackage: 'com.example.app' },
      });
      const before = device.requests.length;

      const [err, summary] = await Manager.SendCommand([created.UUID], 'reload');
      assert.equal(err, null);
      assert.equal(summary.Succeeded, 0);
      assert.match(String(summary.Results[0].Error), /does nothing.*External app mode/i);
      assert.equal(device.requests.length, before, 'nothing may be sent');
    });
  } finally {
    await device.close();
  }
});

test('the same command is sent when the terminal is in the mode it applies to', async () => {
  // The inverse of the test above: without it, a bug that refused everything
  // would look like correct behaviour.
  const device = await startFreeKioskDevice({});
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({
        Address: '127.0.0.1',
        Port: device.port,
        Settings: { DisplayMode: 'webview' },
      });
      const [, summary] = await Manager.SendCommand([created.UUID], 'reload');
      assert.equal(summary.Succeeded, 1);
      assert.ok(device.requests.some((R) => R.path === '/api/reload'));
    });
  } finally {
    await device.close();
  }
});

test('captures reach the renderer as data URLs', async () => {
  const device = await startFreeKioskDevice({ imageBytes: 64 });
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      const [err, image] = await Manager.Capture(created.UUID, 'screenshot');
      assert.equal(err, null);
      assert.match(image.DataUrl, /^data:image\/png;base64,/);

      const [listErr, cameras] = await Manager.GetCameraList(created.UUID);
      assert.equal(listErr, null);
      assert.equal(cameras.length, 2);
    });
  } finally {
    await device.close();
  }
});

test('polling on demand fills in the readings and reports latency', async () => {
  const device = await startFreeKioskDevice({});
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      const [err, summary] = await Manager.RunNow([created.UUID]);
      assert.equal(err, null);
      assert.equal(summary.Succeeded, 1);

      const [, terminal] = await Manager.Get(created.UUID);
      assert.equal(terminal.Online, true);
      assert.equal(terminal.State, 'ONLINE');
      assert.equal(terminal.Metrics.battery_level, 87);
      assert.equal(terminal.Hostname, 'SM-T510');
      assert.equal(terminal.IP, '192.168.1.50');
      assert.ok(terminal.LastLatencyMs >= 0);
      assert.ok(terminal.LastSuccessAt > 0);
    });
  } finally {
    await device.close();
  }
});

test('a terminal that stops displaying content goes degraded on the shipped defaults', async () => {
  const device = await startFreeKioskDevice({
    status: { screen: { on: false, screensaverActive: false, brightness: 0 } },
  });
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      await Manager.RunNow([created.UUID]);
      const [, terminal] = await Manager.Get(created.UUID);
      assert.equal(terminal.Online, true);
      assert.equal(terminal.Degraded, true);
      assert.equal(terminal.State, 'DEGRADED');
      assert.deepEqual(terminal.DegradedWarnings, ['Displaying Content is No (expected Yes)']);
      assert.equal(terminal.Alarms[0].Key, 'content_displaying');
    });
  } finally {
    await device.close();
  }
});

test('turning that alarm off returns the terminal to online', async () => {
  const device = await startFreeKioskDevice({
    status: { screen: { on: false, screensaverActive: false } },
  });
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      await Manager.Update(created.UUID, { Settings: { A_content_displaying_On: false } });
      await Manager.RunNow([created.UUID]);
      const [, terminal] = await Manager.Get(created.UUID);
      assert.equal(terminal.Degraded, false);
      assert.equal(terminal.State, 'ONLINE');
    });
  } finally {
    await device.close();
  }
});

// The device stub counts nothing, so "no new poll" is proven by the readings'
// timestamp standing still across the edit.
test('disarming a breaching condition clears the alarm as the edit saves', async () => {
  const device = await startFreeKioskDevice({
    status: { screen: { on: false, screensaverActive: false } },
  });
  try {
    await withManager(async (Manager, db, events) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      await Manager.RunNow([created.UUID]);
      const [, before] = await Manager.Get(created.UUID);
      assert.equal(before.State, 'DEGRADED');

      events.length = 0;
      const [err, updated] = await Manager.Update(created.UUID, {
        Settings: { A_content_displaying_On: false },
      });
      assert.equal(err, null);
      assert.equal(updated.State, 'ONLINE');
      assert.deepEqual(updated.Alarms, []);
      assert.equal(updated.LastError, null);
      assert.equal(updated.LastChecked, before.LastChecked);
      // The alerts engine and the tile both read the broadcast, not the return.
      const broadcast = events.find(([name]) => name === 'FreeKioskTerminalUpdated');
      assert.equal(broadcast[1].Degraded, false);
    });
  } finally {
    await device.close();
  }
});

test('arming a condition the last readings already break degrades the terminal at once', async () => {
  const device = await startFreeKioskDevice({});
  try {
    await withManager(async (Manager, db, events) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      await Manager.RunNow([created.UUID]);
      const [, before] = await Manager.Get(created.UUID);
      assert.equal(before.State, 'ONLINE');
      assert.equal(before.Metrics.battery_level, 87);

      events.length = 0;
      const [err, updated] = await Manager.Update(created.UUID, {
        Settings: {
          ...before.Settings,
          G_Battery_On: true,
          A_battery_level_On: true,
          A_battery_level_Op: 'below',
          A_battery_level_V: 90,
        },
      });
      assert.equal(err, null);
      assert.equal(updated.State, 'DEGRADED');
      assert.equal(updated.LastChecked, before.LastChecked);
      assert.deepEqual(
        updated.Alarms.map((Alarm) => Alarm.Key),
        ['battery_level']
      );
      const broadcast = events.find(([name]) => name === 'FreeKioskTerminalUpdated');
      assert.equal(broadcast[1].Alarms[0].Key, 'battery_level');
    });
  } finally {
    await device.close();
  }
});

test('editing conditions on an offline terminal leaves it offline', async () => {
  await withManager(async (Manager) => {
    const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: 1, TimeoutMs: 1000 });
    await Manager.RunNow([created.UUID]);
    const [, updated] = await Manager.Update(created.UUID, {
      Settings: { A_content_displaying_On: true },
    });
    assert.equal(updated.State, 'OFFLINE');
    assert.equal(updated.Degraded, false);
    assert.ok(updated.LastError);
  });
});

test('an unreachable terminal reads offline, not degraded', async () => {
  // Degraded means "answering, but something is wrong". With no data at all
  // there is nothing to judge, so it must be plainly offline.
  await withManager(async (Manager) => {
    const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: 1, TimeoutMs: 1000 });
    await Manager.RunNow([created.UUID]);
    const [, terminal] = await Manager.Get(created.UUID);
    assert.equal(terminal.Online, false);
    assert.equal(terminal.Degraded, false);
    assert.equal(terminal.State, 'OFFLINE');
    assert.ok(terminal.LastError);
  });
});

test('readings are kept when a poll fails so the modal is not blank', async () => {
  const device = await startFreeKioskDevice({});
  let port;
  try {
    port = device.port;
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: port });
      await Manager.RunNow([created.UUID]);
      const [, healthy] = await Manager.Get(created.UUID);
      await device.close();

      await Manager.RunNow([created.UUID]);
      const [, terminal] = await Manager.Get(created.UUID);
      assert.equal(terminal.Online, false);
      // The last thing it said is more useful than a blank panel; LastSuccessAt
      // is what marks the readings stale, so the failed poll must not advance it
      // even though it did advance LastChecked.
      assert.equal(terminal.Metrics.battery_level, 87);
      assert.equal(terminal.LastSuccessAt, healthy.LastSuccessAt);
      assert.ok(terminal.LastChecked >= terminal.LastSuccessAt);
    });
  } finally {
    await device.close().catch(() => {});
  }
});

test('a reboot that drops the connection is reported as success, not a hang-up error', async () => {
  // A tablet that actually reboots tears down its HTTP server mid-response, so
  // the socket dies before an answer arrives. Reporting "socket hang up" there
  // marks the command failed precisely when it worked, and teaches an operator
  // to ignore the one error that would matter if it were real.
  const device = await startFreeKioskDevice({ hangUp: true });
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      const [err, summary] = await Manager.SendCommand([created.UUID], 'reboot');
      assert.equal(err, null);
      assert.equal(summary.Succeeded, 1);
      assert.equal(summary.Results[0].Error, null);
    });
  } finally {
    await device.close();
  }
});

test('the same dropped connection on an ordinary command is still a failure', async () => {
  // The exemption is narrow on purpose: only commands that expect to take the
  // connection down with them may treat a hang-up as success. A beep that loses
  // its connection genuinely failed.
  const device = await startFreeKioskDevice({ hangUp: true });
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      const [, summary] = await Manager.SendCommand([created.UUID], 'audio.beep');
      assert.equal(summary.Succeeded, 0);
      assert.match(String(summary.Results[0].Error), /closed the connection/i);
    });
  } finally {
    await device.close();
  }
});

test('a reboot the device refuses is still a failure, disconnect exemption or not', async () => {
  // Without Device Owner the device answers 200/success:true with executed:false
  // rather than dropping the connection. That path must stay a failure, or
  // Reboot could never report anything but success.
  const device = await startFreeKioskDevice({ refuseCommands: true });
  try {
    await withManager(async (Manager) => {
      const [, created] = await Manager.Create({ Address: '127.0.0.1', Port: device.port });
      const [, summary] = await Manager.SendCommand([created.UUID], 'reboot');
      assert.equal(summary.Succeeded, 0);
      assert.equal(summary.Results[0].Error, 'Reboot requires Device Owner mode');
    });
  } finally {
    await device.close();
  }
});
