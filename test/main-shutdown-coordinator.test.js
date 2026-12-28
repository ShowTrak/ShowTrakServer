const test = require('node:test');
const assert = require('node:assert/strict');

const {
  initialState,
  noCalls,
  createShutdownCoordinatorHarness,
  loadCoordinator,
} = require('../test-support/shutdown-coordinator-harness');

// Covers src/main/shutdown-coordinator.ts: the "may we quit yet, and what must
// we save first" state machine.
//
// This is the highest consequence-per-line file in the main process: it owns the
// save-before-close prompt and the single clean SQLite close on exit. A bug here
// loses a show or corrupts the database, and neither failure announces itself.
//
// The module keeps its handshake state in module-level `let`s, so every test
// re-requires it from a cleared cache (see freshCoordinator) rather than sharing
// one instance.
//
// This file covers the close confirmation, the save prompts and the close
// handshake; the shutdown paths, quit cleanup and its deadline are in
// main-shutdown-coordinator-cleanup.test.js. The stubs both use are in
// test-support/shutdown-coordinator-harness.js.

// --- Controllable mock state ------------------------------------------------

let state;
let calls;

function resetState(overrides = {}) {
  state = initialState(overrides);
  calls = noCalls();
}
resetState();

const { restore, mainWindowStub, dialogStub, cancelableEvent } = createShutdownCoordinatorHarness({
  getState: () => state,
  getCalls: () => calls,
});
test.after(() => restore());

/** Re-require the coordinator so its module-level handshake flags start clean. */
function freshCoordinator(overrides = {}) {
  resetState(overrides);
  return loadCoordinator();
}

// --- promptConfirmBeforeShutdown (via handleMainWindowClose) ----------------

test('window close does not confirm when accidental-shutdown protection is off', async () => {
  const C = freshCoordinator({ mode: 'SHOW' });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 0);
  assert.equal(calls.windowClose, 1);
});

test('window close does not confirm outside show mode', async () => {
  const C = freshCoordinator({ mode: 'EDIT' });
  C.setAccidentalShutdownProtection(true);
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 0);
  assert.equal(calls.windowClose, 1);
});

test('window close confirms in show mode and aborts when the user cancels', async () => {
  const C = freshCoordinator({ mode: 'SHOW', messageBoxResponse: 1 });
  C.setAccidentalShutdownProtection(true);
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());

  assert.equal(calls.preventDefault, 1);
  assert.equal(calls.messageBox.length, 1);
  assert.match(calls.messageBox[0].options.message, /Close ShowTrak Server\?/);
  // Cancel is both the default and the cancel button, so an accidental Enter or
  // Escape keeps the show running.
  assert.equal(calls.messageBox[0].options.defaultId, 1);
  assert.equal(calls.messageBox[0].options.cancelId, 1);
  assert.equal(calls.windowClose, 0);
  assert.equal(calls.quit, 0);
});

test('window close proceeds when the show-mode confirmation is accepted', async () => {
  const C = freshCoordinator({ mode: 'SHOW', messageBoxResponse: 0 });
  C.setAccidentalShutdownProtection(true);
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.windowClose, 1);
});

test('a broadcast force-shutdown bypasses the show-mode confirmation', async () => {
  const C = freshCoordinator({ mode: 'SHOW' });
  C.setAccidentalShutdownProtection(true);
  C.handleBroadcastShutdownForce();
  assert.equal(calls.quit, 1);

  // Force also pre-approves the close, so a subsequent window close is a no-op
  // and no prompt appears.
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 0);
  assert.equal(calls.preventDefault, 0);
});

// --- promptSaveBeforeClose: autosave enabled -------------------------------

test('with autosave on and no file ever saved, close proceeds without saving', async () => {
  const C = freshCoordinator({ autosaveEnabled: true, currentFilePath: null });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.deepEqual(calls.save, []);
  assert.equal(calls.windowClose, 1);
});

test('with autosave on and no unsaved changes, close proceeds without saving', async () => {
  const C = freshCoordinator({ autosaveEnabled: true, hasUnsavedChanges: false });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.deepEqual(calls.save, []);
  assert.equal(calls.windowClose, 1);
});

test('with autosave on and unsaved changes, the show is saved once before closing', async () => {
  const C = freshCoordinator({ autosaveEnabled: true, hasUnsavedChanges: true });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  // Saved silently to the known path, no prompt.
  assert.deepEqual(calls.save, ['/shows/current.showtrak']);
  assert.equal(calls.messageBox.length, 0);
  assert.deepEqual(calls.showFileUpdated, ['/shows/current.showtrak']);
  assert.equal(calls.windowClose, 1);
});

test('a failed autosave during shutdown reports the error and keeps the app open', async () => {
  // The whole point of the prompt: never close over the top of unsaved work.
  const C = freshCoordinator({
    autosaveEnabled: true,
    hasUnsavedChanges: true,
    saveResult: ['disk full', null],
  });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());

  assert.equal(calls.messageBox.length, 1);
  assert.equal(calls.messageBox[0].options.message, 'Failed to Save Show');
  assert.match(calls.messageBox[0].options.detail, /disk full/);
  assert.equal(calls.windowClose, 0);
  assert.equal(calls.quit, 0);
});

test('a read-only show with changes is asked about on quit, and saved to another file', async () => {
  // Autosave would fail every time, and the app could never be closed.
  const C = freshCoordinator({
    autosaveEnabled: true,
    hasUnsavedChanges: true,
    saveProblem: "current.showtrak is read-only, so changes can't be saved to it.",
    messageBoxResponse: 0,
  });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.match(calls.messageBox[0].options.detail, /is read-only.*to another file/);
  assert.equal(calls.saveDialog, 1);
  assert.equal(calls.save.length, 1);
  assert.notEqual(calls.save[0], '/shows/current.showtrak');
  assert.equal(calls.windowClose, 1);
});

test('an unreadable autosave setting falls back to prompting rather than closing', async () => {
  // Failing closed: if we cannot tell whether autosave is on, ask the user.
  const C = freshCoordinator({
    autosaveSettingThrows: true,
    hasUnsavedChanges: true,
    messageBoxResponse: 2,
  });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 1);
  assert.equal(calls.windowClose, 0);
});

// --- promptSaveBeforeClose: autosave disabled ------------------------------

test('with a saved file and no changes, close proceeds without a prompt', async () => {
  const C = freshCoordinator({ hasUnsavedChanges: false });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 0);
  assert.equal(calls.windowClose, 1);
});

test('an unsaved-changes prompt offers Save / Do not Save / Cancel', async () => {
  const C = freshCoordinator({ hasUnsavedChanges: true, messageBoxResponse: 2 });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());

  const { options } = calls.messageBox[0];
  assert.deepEqual(options.buttons, ['Save', "Don't Save", 'Cancel']);
  assert.equal(options.defaultId, 0);
  assert.equal(options.cancelId, 2);
  // Cancel aborts the close entirely.
  assert.equal(calls.windowClose, 0);
  assert.deepEqual(calls.save, []);
});

test('choosing Do not Save closes without writing anything', async () => {
  const C = freshCoordinator({ hasUnsavedChanges: true, messageBoxResponse: 1 });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.deepEqual(calls.save, []);
  assert.equal(calls.windowClose, 1);
});

test('choosing Save writes to the existing path and closes', async () => {
  const C = freshCoordinator({ hasUnsavedChanges: true, messageBoxResponse: 0 });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.deepEqual(calls.save, ['/shows/current.showtrak']);
  assert.equal(calls.saveDialog, 0);
  assert.equal(calls.windowClose, 1);
});

test('a never-saved show prompts for a path before saving', async () => {
  const C = freshCoordinator({
    currentFilePath: null,
    hasUnsavedChanges: true,
    messageBoxResponse: 0,
  });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.saveDialog, 1);
  assert.deepEqual(calls.save, ['/shows/chosen.showtrak']);
  assert.equal(calls.windowClose, 1);
});

test('cancelling the Save As dialog aborts the close', async () => {
  const C = freshCoordinator({
    currentFilePath: null,
    hasUnsavedChanges: true,
    messageBoxResponse: 0,
    saveDialog: { canceled: true, filePath: null },
  });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.deepEqual(calls.save, []);
  assert.equal(calls.windowClose, 0);
});

test('a Save As dialog that returns no path never calls Save with null', async () => {
  // The null-path guard: Save(null) would write to an undefined location.
  const C = freshCoordinator({
    currentFilePath: null,
    hasUnsavedChanges: true,
    messageBoxResponse: 0,
    saveDialog: { canceled: false, filePath: '' },
  });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.deepEqual(calls.save, []);
  assert.equal(calls.windowClose, 0);
});

test('a failed explicit save reports the error and keeps the app open', async () => {
  const C = freshCoordinator({
    hasUnsavedChanges: true,
    messageBoxResponse: 0,
    saveResult: ['permission denied', null],
  });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.at(-1).options.message, 'Failed to Save Show');
  assert.equal(calls.windowClose, 0);
});

test('a BackupManager without HasUnsavedChanges is treated as clean', async () => {
  const C = freshCoordinator({ hasUnsavedChangesFn: false });
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 0);
  assert.equal(calls.windowClose, 1);
});

// --- handleMainWindowClose: handshake --------------------------------------

test('window close prevents the default and closes only after approval', async () => {
  const C = freshCoordinator();
  const Event = cancelableEvent();
  await C.handleMainWindowClose(mainWindowStub, Event);
  assert.equal(calls.preventDefault, 1);
  assert.equal(calls.windowClose, 1);

  // Second close is now pre-approved: it must NOT preventDefault again, or the
  // window could never actually close.
  await C.handleMainWindowClose(mainWindowStub, Event);
  assert.equal(calls.preventDefault, 1);
  assert.equal(calls.windowClose, 1);
});

test('window close quits the app instead of closing when a quit is pending', async () => {
  const C = freshCoordinator();
  C.handleBeforeQuit(cancelableEvent()); // sets quitRequested, routes via close
  const QuitsBefore = calls.quit;

  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.quit, QuitsBefore + 1);
  assert.equal(calls.windowClose, 1, 'the window close came from before-quit, not from approval');
});

test('a cancelled close clears the pending quit so the app stays running', async () => {
  const C = freshCoordinator({ hasUnsavedChanges: true, messageBoxResponse: 2 });
  C.handleBeforeQuit(cancelableEvent());
  calls.quit = 0;

  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.quit, 0);

  // quitRequested was reset, so a later approved close closes the window rather
  // than quitting outright.
  state.hasUnsavedChanges = false;
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.quit, 0);
  assert.equal(calls.windowClose, 2);
});

test('concurrent close requests only prompt once', async () => {
  const C = freshCoordinator({ hasUnsavedChanges: true, messageBoxResponse: 1 });
  const First = C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  const Second = C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  await Promise.all([First, Second]);
  assert.equal(calls.messageBox.length, 1, 'a second dialog would stack on top of the first');
  assert.equal(calls.preventDefault, 2);
});

test('a dialog failure is contained and does not wedge the close handshake', async () => {
  // If the in-flight flag were not reset in a `finally`, one failed dialog would
  // make the window permanently unclosable for the rest of the session.
  const C = freshCoordinator({ mode: 'SHOW' });
  C.setAccidentalShutdownProtection(true);
  const OriginalShowMessageBox = dialogStub.showMessageBox;
  dialogStub.showMessageBox = async () => {
    throw new Error('no display available');
  };
  try {
    await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  } finally {
    dialogStub.showMessageBox = OriginalShowMessageBox;
  }
  assert.equal(calls.windowClose, 0);

  // The next attempt still prompts, proving the in-flight flag was cleared.
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 1);
  assert.equal(calls.windowClose, 1);
});

test('handleMainWindowClosed resets the per-window handshake flags', async () => {
  const C = freshCoordinator();
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.preventDefault, 1);

  // After the window is gone a new one starts unapproved again, so the next
  // close prompts rather than sailing through.
  C.handleMainWindowClosed();
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.preventDefault, 2);
});

test('a cancelled Shutdown request leaves the show-mode confirmation in place', async () => {
  const C = freshCoordinator({ mode: 'SHOW', hasUnsavedChanges: true, messageBoxResponse: 2 });
  C.setAccidentalShutdownProtection(true);
  await C.handleRpcShutdown(true);
  // The operator cancels at "You have unsaved show changes."
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.equal(calls.messageBox.length, 1);

  // Later, an accidental Alt+F4 must ask again.
  await C.handleMainWindowClose(mainWindowStub, cancelableEvent());
  assert.match(calls.messageBox[1].options.message, /Close ShowTrak Server\?/);
});
