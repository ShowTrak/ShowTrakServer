const Module = require('node:module');
const path = require('node:path');

const CACHE_MANAGER_PATH = path.join(
  __dirname,
  '..',
  'dist',
  'Modules',
  'CacheManager',
  'index.js'
);

/**
 * Empty every cache bucket, so that nothing cached before a load is served
 * after it.
 *
 * The buckets belong to the cache manager, which sits in a folder of its own
 * and stays loaded for the life of the test process. A module that is loaded
 * again is handed the bucket it filled last time, entries included. The device
 * methods keep a snapshot there for about a second under address, port and
 * timeout, and tests start their emulators on whatever port the OS hands out.
 * Linux picks that port at random from a few thousand, so every so often two
 * emulators in one file got the same number inside that second and the second
 * test was judged on the first test's device: the HyperDeck and Videohub suites
 * failed that way in CI on Linux, a few runs in a hundred.
 *
 * Only a cache manager that is already loaded is emptied. Loading it here would
 * pull the logger into every test, including the ones that mock it.
 */
function clearCacheBuckets() {
  let resolved;
  try {
    resolved = require.resolve(CACHE_MANAGER_PATH);
  } catch {
    return; // not built: nothing can have been loaded from it
  }
  const loaded = require.cache[resolved];
  const manager = loaded && loaded.exports && loaded.exports.Manager;
  if (manager && typeof manager.ClearAll === 'function') manager.ClearAll();
}

/**
 * Load a module with its `require` calls intercepted by `mocks` (keyed on the
 * literal request string).
 *
 * Every load starts with empty cache buckets (see clearCacheBuckets), so a test
 * that loads its module first never reads what an earlier test cached.
 *
 * `alsoEvict` names modules OUTSIDE the target's own folder that must be
 * re-loaded too. It matters whenever the target delegates to a shared module
 * that reads the same mocked dependencies: that module captures the FIRST
 * test's mocks at require time and, being cached, serves them to every
 * subsequent load. The symptom is a suite where the early tests pass and the
 * later ones assert against stale settings, which is exactly how it presented
 * when the capability model moved out of webui-namespace into RemoteAccess.
 */
function loadWithMocks(modulePath, mocks, { alsoEvict = [] } = {}) {
  clearCacheBuckets();

  const resolved = require.resolve(modulePath);
  delete require.cache[resolved];

  // A module may be split across sibling helper files in the same folder
  // (e.g. index.js requiring ./client). Clear those from the cache too so each
  // load picks up the freshly supplied mocks instead of a stale capture.
  const moduleDir = path.dirname(resolved);
  for (const cachedPath of Object.keys(require.cache)) {
    if (cachedPath !== resolved && cachedPath.startsWith(moduleDir + path.sep)) {
      delete require.cache[cachedPath];
    }
  }

  for (const extra of alsoEvict) {
    try {
      delete require.cache[require.resolve(extra)];
    } catch {
      /* intentional: a module that cannot be resolved was never cached either */
    }
  }

  const originalLoad = Module._load;
  Module._load = function patchedLoader(request, _parent, _isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.apply(this, arguments);
  };

  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

module.exports = {
  loadWithMocks,
};
