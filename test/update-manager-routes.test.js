const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setUpUpdateManager } = require('../test-support/update-manager-harness');

// UpdateManager.RegisterRoutes: the public LAN endpoint that serves the cached
// client release, and the second of the module's two security guards. The
// route /updates/client/latest/:fileName is reachable by anything on the LAN,
// so it basenames the request AND requires the name to appear in the manifest:
// it can only ever serve files this server chose to download.
//
// The manager runs against a temporary cache directory
// (test-support/update-manager-harness.js).

const { UpdateManager, CacheRoot, CacheDir, restore, resetCache, seedManifest } =
  setUpUpdateManager();
test.after(() => fs.rmSync(CacheRoot, { recursive: true, force: true }));
test.after(() => restore());
test.beforeEach(resetCache);

// --- RegisterRoutes: the public LAN endpoint --------------------------------

/** Collect the handlers RegisterRoutes installs on a fake express app. */
function registerRoutes() {
  const Handlers = new Map();
  UpdateManager.RegisterRoutes({ get: (route, handler) => Handlers.set(route, handler) });
  return {
    status: Handlers.get('/updates/client/latest/status'),
    file: Handlers.get('/updates/client/latest/:fileName'),
  };
}

/** Minimal express response recorder. */
function fakeRes() {
  const Res = {
    statusCode: 200,
    jsonBody: null,
    sentFile: null,
    status(code) {
      Res.statusCode = code;
      return Res;
    },
    json(body) {
      Res.jsonBody = body;
      return Res;
    },
    sendFile(file) {
      Res.sentFile = file;
      return Res;
    },
  };
  return Res;
}

test('RegisterRoutes requires an express-like app', () => {
  assert.throws(() => UpdateManager.RegisterRoutes(null), /requires an express app/);
  assert.throws(() => UpdateManager.RegisterRoutes({}), /requires an express app/);
});

test('the status route returns the same payload as GetStatus', async () => {
  seedManifest({ version: 'v3.14.0', assets: [{ name: 'client.exe', size: 5 }] });
  const Routes = registerRoutes();
  const Res = fakeRes();

  await Routes.status({}, Res);
  assert.equal(Res.jsonBody.Ready, true);
  assert.equal(Res.jsonBody.ReleaseVersion, 'v3.14.0');
  assert.equal(Res.jsonBody.FeedPath, '/updates/client/latest/');
});

test('the file route serves an asset listed in the manifest', () => {
  seedManifest({ version: 'v3.14.0', assets: [{ name: 'client.exe', size: 5 }] });
  const Routes = registerRoutes();
  const Res = fakeRes();

  Routes.file({ params: { fileName: 'client.exe' } }, Res);
  assert.equal(Res.sentFile, path.join(CacheDir, 'client.exe'));
});

test('the file route refuses anything not in the manifest', () => {
  // This endpoint is reachable by anything on the LAN, so the manifest is an
  // allowlist: only files this server chose to download can ever be served.
  seedManifest({ version: 'v3.14.0', assets: [{ name: 'client.exe', size: 5 }] });
  fs.writeFileSync(path.join(CacheDir, 'secret.txt'), 'not for you');

  const Routes = registerRoutes();
  const Res = fakeRes();

  Routes.file({ params: { fileName: 'secret.txt' } }, Res);
  assert.equal(Res.statusCode, 404);
  assert.equal(Res.sentFile, null);
});

test('the file route strips path traversal before the allowlist check', () => {
  seedManifest({ version: 'v3.14.0', assets: [{ name: 'client.exe', size: 5 }] });
  const Routes = registerRoutes();

  for (const Hostile of [
    '../../../../etc/passwd',
    '..%2F..%2Fetc%2Fpasswd',
    '/etc/passwd',
    '../manifest.json',
  ]) {
    const Res = fakeRes();
    Routes.file({ params: { fileName: Hostile } }, Res);
    assert.equal(Res.sentFile, null, `served a traversal path: ${Hostile}`);
    assert.equal(Res.statusCode, 404);
  }
});

test('a directory-prefixed request collapses to the allowlisted file in the cache', () => {
  // basename() reduces "nested/client.exe" to "client.exe", which IS allowlisted,
  // so this serves the legitimate cached asset. That is safe rather than a
  // traversal: the resolved path is always <cache>/<basename>, and the manifest
  // allowlist still gates which basenames are reachable at all.
  seedManifest({ version: 'v3.14.0', assets: [{ name: 'client.exe', size: 5 }] });
  const Routes = registerRoutes();
  const Res = fakeRes();

  Routes.file({ params: { fileName: 'nested/client.exe' } }, Res);
  assert.equal(Res.sentFile, path.join(CacheDir, 'client.exe'));
});

test('the file route 404s an empty filename', () => {
  seedManifest({ version: 'v3.14.0', assets: [{ name: 'client.exe', size: 5 }] });
  const Routes = registerRoutes();

  for (const Empty of ['', null, undefined]) {
    const Res = fakeRes();
    Routes.file({ params: { fileName: Empty } }, Res);
    assert.equal(Res.statusCode, 404);
    assert.equal(Res.sentFile, null);
  }
});

test('the file route 404s a manifest entry whose file has been deleted', () => {
  // Allowlisted but gone from disk: report missing rather than handing express
  // a path that does not exist.
  seedManifest(
    { version: 'v3.14.0', assets: [{ name: 'client.exe', size: 5 }] },
    { createFiles: false }
  );
  const Routes = registerRoutes();
  const Res = fakeRes();

  Routes.file({ params: { fileName: 'client.exe' } }, Res);
  assert.equal(Res.statusCode, 404);
  assert.deepEqual(Res.jsonBody, { error: 'File not found' });
});

test('the file route serves nothing at all when there is no manifest', () => {
  const Routes = registerRoutes();
  const Res = fakeRes();
  Routes.file({ params: { fileName: 'client.exe' } }, Res);
  assert.equal(Res.statusCode, 404);
});
