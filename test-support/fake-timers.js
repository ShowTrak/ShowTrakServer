// withFakeTimers(fn) swaps the global setTimeout and clearTimeout for recorders
// while fn runs, and puts the real ones back when it settles. Nothing scheduled
// fires on its own: fn receives the scheduled handles ({ cb, ms, cleared }) and
// fires them by hand.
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

module.exports = { withFakeTimers };
