// Shared by the monitoring-target-manager*.test.js files: where the compiled
// MonitoringTargetManager lives, and withFakeTimers(fn), which swaps the global
// setTimeout and clearTimeout for recorders while fn runs. Nothing scheduled
// fires on its own: fn receives the scheduled handles ({ cb, ms, cleared }) and
// fires them by hand.
const path = require('node:path');

const MONITORING_TARGET_MANAGER_PATH = path.join(
  __dirname,
  '..',
  'dist',
  'Modules',
  'MonitoringTargetManager',
  'index.js'
);

function withFakeTimers(fn) {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const timers = [];

  global.setTimeout = (cb, ms) => {
    const handle = { cb, ms, cleared: false };
    timers.push(handle);
    return handle;
  };
  global.clearTimeout = (handle) => {
    if (handle) handle.cleared = true;
  };

  return Promise.resolve()
    .then(() => fn(timers))
    .finally(() => {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
    });
}

module.exports = { MONITORING_TARGET_MANAGER_PATH, withFakeTimers };
