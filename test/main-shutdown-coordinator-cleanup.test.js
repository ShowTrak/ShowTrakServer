// The shutdown coordinator's shutdown paths (src/main/shutdown-coordinator.ts):
// rpc and broadcast shutdowns, before-quit and its one-time cleanup, the update
// install path and the cleanup deadline. Split out of
// main-shutdown-coordinator.test.js, whose header explains what is at stake;
// the stubs are in test-support/shutdown-coordinator-harness.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  initialState,
  noCalls,
  createShutdownCoordinatorHarness,
  loadCoordinator,
  flush,
} = require('../test-support/shutdown-coordinator-harness');

let state;
let calls;

function resetState(overrides = {}) {
  state = initialState(overrides);
  calls = noCalls();
}
resetState();

const { restore, mainWindowStub, cancelableEvent } = createShutdownCoordinatorHarness({
  getState: () => state,
  getCalls: () => calls,
});
test.after(() => restore());

/** Re-require the coordinator so its module-level handshake flags start clean. */
function freshCoordinator(overrides = {}) {
  resetState(overrides);
  return loadCoordinator();
}

// --- handleRpcShutdown / broadcasts ----------------------------------------

test('an unconfirmed shutdown in show mode asks the renderer to confirm first', async () => {
  const C = freshCoordinator({ mode: 'SHOW' });
  C.setAccidentalShutdownProtection(true);
  await C.handleRpcShutdown(false);
  assert.deepEqual(calls.pushToRenderers, [['ShutdownRequested']]);
  assert.equal(calls.quit, 0);
});

test('a confirmed shutdown quits even in show mode', async () => {
  const C = freshCoordinator({ mode: 'SHOW' });
  C.setAccidentalShutdownProtection(true);
  await C.handleRpcShutdown(true);
  assert.deepEqual(calls.pushToRenderers, []);
  assert.equal(calls.quit, 1);
});

test('a shutdown with no main window quits rather than asking an absent renderer', async () => {
  const C = freshCoordinator({ mode: 'SHOW', hasWindow: false });
  C.setAccidentalShutdownProtection(true);
  await C.handleRpcShutdown(false);
  assert.equal(calls.quit, 1);
});

test('a shutdown with protection disabled quits immediately', async () => {
  const C = freshCoordinator({ mode: 'SHOW' });
  await C.handleRpcShutdown(false);
  assert.equal(calls.quit, 1);
});

test('a broadcast shutdown quits and bypasses the show-mode confirmation', async () => {
  const C = freshCoordinator({ mode: 'SHOW' });
  C.setAccidentalShutdownProtection(true);
  C.handleBroadcastShutdown();
  assert.equal(calls.quit, 1);

  // Bypass is set, so the follow-up close does not re-prompt.
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 0);
});

// --- handleRestart -----------------------------------------------------------

/** Run a restart to its end: the window closes, then the cleanup, then the quit. */
async function finishQuit(C) {
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  C.handleBeforeQuit(cancelableEvent());
  await flush();
}

test('a restart starts the app again once it has quit, not before', async () => {
  const C = freshCoordinator({ mode: 'SHOW' });
  C.setAccidentalShutdownProtection(true);
  await C.handleRestart();
  assert.equal(calls.quit, 1);
  assert.deepEqual(calls.relaunch, [], 'nothing is certain until the prompts are answered');
  await finishQuit(C);
  assert.equal(calls.messageBox.length, 0, 'the restart was the confirmation');
  assert.equal(calls.relaunch.length, 1);
});

test('a restart leaves out the files the app was opened with', async (t) => {
  const Argv = process.argv;
  t.after(() => {
    process.argv = Argv;
  });
  process.argv = [
    '/opt/ShowTrak Server',
    '--no-sandbox',
    '/media/usb/foh-server.ShowTrakIdentity',
    '/shows/Main Stage.ShowTrak',
    '--ozone-platform=x11',
  ];
  const C = freshCoordinator();
  await C.handleRestart();
  await finishQuit(C);
  assert.deepEqual(calls.relaunch, [{ args: ['--no-sandbox', '--ozone-platform=x11'] }]);
});

test('a restart backed out of at the save prompt does not start the app after a later quit', async () => {
  // Save, Don't Save, Cancel.
  const C = freshCoordinator({ hasUnsavedChanges: true, messageBoxResponse: 2 });
  await C.handleRestart();
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.windowClose, 0);

  state.messageBoxResponse = 1;
  await C.handleRpcShutdown(true);
  await finishQuit(C);
  assert.equal(calls.quit > 1, true);
  assert.deepEqual(calls.relaunch, []);
});

test('an ordinary quit does not start the app again', async () => {
  const C = freshCoordinator();
  await C.handleRpcShutdown(true);
  await finishQuit(C);
  assert.deepEqual(calls.relaunch, []);
});

test('a system power-down is intercepted and routed through the graceful path', async () => {
  const C = freshCoordinator({ mode: 'SHOW' });
  C.setAccidentalShutdownProtection(true);
  const Event = cancelableEvent();
  C.handlePowerMonitorShutdown(Event);
  // The OS event is cancelled so our own cleanup can run first.
  assert.equal(calls.preventDefault, 1);
  assert.equal(calls.quit, 1);
});

// --- handleBeforeQuit and shutdown cleanup ---------------------------------

test('before-quit routes through the window so save prompts still fire', () => {
  const C = freshCoordinator();
  const Event = cancelableEvent();
  C.handleBeforeQuit(Event);
  assert.equal(calls.preventDefault, 1);
  assert.equal(calls.windowClose, 1);
  // Cleanup has NOT run yet; the window close has to be approved first.
  assert.deepEqual(calls.dbShutdown, []);
});

test('before-quit runs the full cleanup once the close is approved, then quits', async () => {
  const C = freshCoordinator();
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent()); // approves
  calls.quit = 0;

  C.handleBeforeQuit(cancelableEvent());
  await flush();

  assert.equal(calls.stopAutosave, 1);
  assert.equal(calls.networkStop, 1);
  assert.equal(calls.monitoringShutdown, 1);
  assert.equal(calls.dummyShutdown, 1);
  assert.equal(calls.terminalCloseAll, 1, 'open Live Terminal sessions are ended');
  assert.equal(calls.fileTransferCloseAll, 1, 'file transfers are ended');
  assert.equal(calls.filesCloseAll, 1, 'and what is being done with the files of clients');
  assert.equal(calls.remoteDesktopCloseAll, 1, 'open Remote Desktop sessions are ended');
  assert.deepEqual(calls.dbShutdown, [{ TimeoutMs: 5000 }]);
  assert.equal(calls.quit, 1, 'the real quit only happens after cleanup completes');
});

test('before-quit closes the database exactly once across repeated quit attempts', async () => {
  // Electron can emit before-quit more than once; a second SQLite close would
  // race the first and can corrupt the file.
  const C = freshCoordinator();
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());

  C.handleBeforeQuit(cancelableEvent());
  C.handleBeforeQuit(cancelableEvent()); // arrives while cleanup is in flight
  await flush();
  C.handleBeforeQuit(cancelableEvent()); // arrives after cleanup completed
  await flush();

  assert.equal(calls.dbShutdown.length, 1);
  assert.equal(calls.stopAutosave, 1);
});

test('before-quit stops preventing the default once cleanup has completed', async () => {
  const C = freshCoordinator();
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  C.handleBeforeQuit(cancelableEvent());
  await flush();

  const Before = calls.preventDefault;
  C.handleBeforeQuit(cancelableEvent());
  assert.equal(calls.preventDefault, Before, 'a blocked quit here would hang the app on exit');
});

test('cleanup still closes the database when earlier steps throw', async () => {
  // Every step is independently guarded so one failing subsystem cannot strand
  // the database open; that is what would actually corrupt a show file.
  const C = freshCoordinator({
    throwOn: {
      stopAutosave: true,
      networkStop: true,
      monitoring: true,
      dummy: true,
      terminal: true,
      fileTransfer: true,
      remoteDesktop: true,
    },
  });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  calls.quit = 0;

  C.handleBeforeQuit(cancelableEvent());
  await flush();

  assert.equal(calls.dbShutdown.length, 1);
  assert.equal(calls.quit, 1);
});

test('a failing database shutdown still lets the app quit', async () => {
  const C = freshCoordinator({ throwOn: { dbShutdown: true } });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  calls.quit = 0;

  C.handleBeforeQuit(cancelableEvent());
  await flush();

  // Hanging here would leave a zombie process the user has to kill by hand.
  assert.equal(calls.quit, 1);
});

test('cleanup skips optional Shutdown methods that are not implemented', async () => {
  const C = freshCoordinator({ monitoringShutdownFn: false, dummyShutdownFn: false });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());

  C.handleBeforeQuit(cancelableEvent());
  await flush();

  assert.equal(calls.monitoringShutdown, 0);
  assert.equal(calls.dummyShutdown, 0);
  assert.equal(calls.dbShutdown.length, 1);
});

test('before-quit with no main window goes straight to cleanup', async () => {
  const C = freshCoordinator({ hasWindow: false });
  C.handleBeforeQuit(cancelableEvent());
  await flush();
  assert.equal(calls.dbShutdown.length, 1);
});

// --- Update install path ----------------------------------------------------

test('quitting to install an update bypasses the confirmation and save prompts', async () => {
  const C = freshCoordinator({ mode: 'SHOW', hasUnsavedChanges: true });
  C.setAccidentalShutdownProtection(true);
  void C.handleBeforeQuitForUpdate();
  await flush();

  // No confirmation, no save prompt, no held window close: the updater has
  // already taken responsibility for the restart.
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 0);
  assert.equal(calls.preventDefault, 0);
});

test('quitting to install an update still closes the database before the app exits', async () => {
  // Exiting with a SQLite write in flight aborts the process (a macOS crash
  // report on every unlucky update), so the update quit runs the cleanup too.
  const C = freshCoordinator();
  const Ready = C.handleBeforeQuitForUpdate();
  // Native macOS: before-quit arrives while the cleanup is still running, and
  // is held until it finishes.
  const Early = cancelableEvent();
  calls.quit = 0;
  C.handleBeforeQuit(Early);
  assert.equal(calls.preventDefault, 1);
  assert.equal(calls.windowClose, 0, 'an update quit does not route through the window');
  await Ready;
  await flush();
  assert.deepEqual(calls.dbShutdown, [{ TimeoutMs: 5000 }]);
  assert.equal(calls.stopAutosave, 1);
  assert.equal(calls.quit, 1, 'the held quit goes ahead once the cleanup is done');

  // The quit that follows goes straight through, and nothing is closed twice.
  calls.preventDefault = 0;
  C.handleBeforeQuit(cancelableEvent());
  assert.equal(calls.preventDefault, 0);
  assert.equal(calls.dbShutdown.length, 1);
});

test('on Windows the update hook resolves only after the cleanup, so the quit is not held', async () => {
  // Squirrel starts the new version as soon as the updater hands over, so the
  // updater waits for this promise first; the quit after it must not wait again.
  const C = freshCoordinator();
  await C.handleBeforeQuitForUpdate();
  assert.deepEqual(calls.dbShutdown, [{ TimeoutMs: 5000 }]);
  C.handleBeforeQuit(cancelableEvent());
  assert.equal(calls.preventDefault, 0);
  assert.equal(calls.dbShutdown.length, 1);
});

test('a hanging cleanup does not hold an update install past the deadline', async () => {
  const C = freshCoordinator({ monitoringHangs: true });
  C.setShutdownCleanupDeadline(30);
  const Ready = C.handleBeforeQuitForUpdate();
  await Ready; // resolves at the deadline
  C.handleBeforeQuit(cancelableEvent());
  assert.equal(calls.preventDefault, 0);
});

// --- The cleanup deadline -----------------------------------------------------

test('a cleanup step that hangs is given up on at the deadline, and the app exits', async () => {
  const C = freshCoordinator({ monitoringHangs: true });
  C.setShutdownCleanupDeadline(30);
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent()); // approves
  calls.quit = 0;
  C.handleBeforeQuit(cancelableEvent());
  await flush();
  assert.deepEqual(calls.exits, []);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await flush();
  // exit, not quit: a quit would wait on the stuck cleanup all over again.
  assert.deepEqual(calls.exits, [0]);
  assert.equal(calls.quit, 0);
  // Any before-quit that follows goes straight through.
  const After = cancelableEvent();
  calls.preventDefault = 0;
  C.handleBeforeQuit(After);
  assert.equal(calls.preventDefault, 0);
});

test('a cleanup that finishes in time quits normally, and the deadline is longer than the database timeout', async () => {
  const C = freshCoordinator();
  assert.ok(C.SHUTDOWN_CLEANUP_DEADLINE_MS > 15000);
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  calls.quit = 0;
  C.handleBeforeQuit(cancelableEvent());
  await flush();
  assert.equal(calls.quit, 1);
  assert.deepEqual(calls.exits, []);
});
