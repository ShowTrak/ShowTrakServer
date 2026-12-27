// Shared setup for the update-manager*.test.js files: src/Modules/UpdateManager
// (the LAN client-update cache) loaded against a temporary cache directory.
//
// `https` is stubbed with stream-accurate fakes so the real fs write/rename
// pipeline, redirect handling and progress reporting all run for real against
// that directory. `routes` maps a URL to the response the fake serves (anything
// else is a 404) and `requested` records every URL asked for.
//
// setUpUpdateManager() installs the module mocks (a global require hook, left
// in place until the returned restore() runs), loads the manager and returns
// what the tests drive. Call it once per test file; each file registers the
// clean-up and the per-test cache reset itself:
//
//   test.after(() => fs.rmSync(CacheRoot, { recursive: true, force: true }));
//   test.after(() => restore());
//   test.beforeEach(resetCache);
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { installModuleMocks, matchesModule } = require('../test/helpers/main-mocks');

const RELEASES_URL = 'https://api.github.com/repos/ShowTrak/ShowTrakClient/releases?per_page=25';
const LATEST_URL = 'https://api.github.com/repos/ShowTrak/ShowTrakClient/releases/latest';
const BY_TAG_URL = 'https://api.github.com/repos/ShowTrak/ShowTrakClient/releases/tags/';

/** A Readable that also carries the bits of http.IncomingMessage this code reads. */
function fakeResponse({ statusCode = 200, headers = {}, body = '' }) {
  const Res = Readable.from([body]);
  Res.statusCode = statusCode;
  Res.headers = headers;
  // requestJson sets an encoding; Readable.from(string) already yields strings.
  Res.setEncoding = () => {};
  return Res;
}

/** `CacheRoot`: the storage folder to use, for a test that minds where it is. */
function setUpUpdateManager({
  CacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-updates-')),
} = {}) {
  const CacheDir = path.join(CacheRoot, 'ClientUpdateCache');
  const ManifestPath = path.join(CacheDir, 'manifest.json');

  /** url -> { statusCode, headers, body } for the stubbed https layer. */
  const routes = new Map();
  const requested = [];

  function fakeRequest(url, callback) {
    requested.push(String(url));
    const Req = {
      setTimeout: () => Req,
      on: () => Req,
      end: () => Req,
      destroy: () => Req,
    };
    const Route = routes.get(String(url));
    // Deliver asynchronously, like a real request.
    setImmediate(() => {
      callback(fakeResponse(Route || { statusCode: 404, body: 'not found' }));
    });
    return Req;
  }

  const httpsStub = {
    request: (url, _options, callback) => fakeRequest(url, callback),
    get: (url, _options, callback) => fakeRequest(url, callback),
  };

  const restore = installModuleMocks([
    { match: matchesModule('electron/main'), value: {} },
    { match: matchesModule('electron'), value: {} },
    { match: (r) => r === 'https', value: httpsStub },
    {
      // NOTE the matcher shape. UpdateManager sits INSIDE src/Modules/, so it
      // imports its siblings as '../Logger' and '../AppData', which do NOT end
      // with '/Modules/Logger' or '/Modules/AppData'. Matching only on the
      // '/Modules/...' suffix silently fails to mock them, the REAL AppDataManager
      // loads, and the tests then read and write the operator's actual
      // Storage/ClientUpdateCache. Match both spellings.
      match: (r) => r === '../Logger' || r.endsWith('/Modules/Logger'),
      value: {
        CreateLogger: () => ({
          log: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
          debug: () => {},
          success: () => {},
          database: () => {},
          databaseError: () => {},
        }),
      },
    },
    {
      match: (r) => r === '../AppData' || r.endsWith('/Modules/AppData'),
      value: { Manager: { GetStorageDirectory: () => CacheRoot } },
    },
  ]);

  const { Manager: UpdateManager } = require('../dist/Modules/UpdateManager');

  // Fail loudly rather than silently operating on real app data: the module
  // captures its cache path at load time, so if the AppData mock ever stops
  // matching, every test would read and write the operator's real
  // Storage/ClientUpdateCache instead of the temp directory.
  {
    const Probe = require('../dist/Modules/AppData');
    assert.equal(
      Probe.Manager.GetStorageDirectory(),
      CacheRoot,
      'AppData mock did not apply; refusing to run against real app data'
    );
  }

  function resetCache() {
    fs.rmSync(CacheDir, { recursive: true, force: true });
    fs.mkdirSync(CacheDir, { recursive: true });
    routes.clear();
    requested.length = 0;
  }

  /** Write a manifest plus (optionally) the asset files it references. */
  function seedManifest(manifest, { createFiles = true } = {}) {
    fs.mkdirSync(CacheDir, { recursive: true });
    fs.writeFileSync(ManifestPath, JSON.stringify(manifest), 'utf8');
    if (!createFiles) return;
    for (const Asset of manifest.assets || []) {
      // Some tests deliberately seed unusable entries; only the real ones get a file.
      if (!Asset || !Asset.name) continue;
      fs.writeFileSync(path.join(CacheDir, Asset.name), 'binary-content');
    }
  }

  /** Register a downloadable asset and return its GitHub-shaped descriptor. */
  function asset(name, body = 'binary-content') {
    const Url = `https://objects.githubusercontent.com/${encodeURIComponent(name)}`;
    routes.set(Url, { statusCode: 200, body });
    return { name, size: Buffer.byteLength(body), browser_download_url: Url };
  }

  return {
    UpdateManager,
    CacheRoot,
    CacheDir,
    ManifestPath,
    routes,
    requested,
    restore,
    resetCache,
    seedManifest,
    asset,
  };
}

module.exports = { setUpUpdateManager, RELEASES_URL, LATEST_URL, BY_TAG_URL };
