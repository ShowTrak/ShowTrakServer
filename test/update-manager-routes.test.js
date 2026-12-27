const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { setUpUpdateManager } = require('../test-support/update-manager-harness');

// UpdateManager.RegisterRoutes: the public LAN endpoint that serves the cached
// client release, and the second of the module's two security guards. The
// route /updates/client/latest/:fileName is reachable by anything on the LAN,
// so it basenames the request AND requires the name to appear in the manifest:
// it can only ever serve files this server chose to download.
//
// The manager runs against a temporary cache directory
// (test-support/update-manager-harness.js).

// The data folder is made the way it is on Linux, ~/.local/share/ShowTrakServer/Storage:
// express will not serve a file from below a folder whose name starts with a dot
// unless it is told where to start.
const Home = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-updates-home-'));
const { UpdateManager, CacheDir, restore, resetCache, seedManifest } = setUpUpdateManager({
  CacheRoot: path.join(Home, '.local', 'share', 'ShowTrakServer', 'Storage'),
});
test.after(() => fs.rmSync(Home, { recursive: true, force: true }));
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
    // As express does it: the file is looked up under `root`.
    sendFile(file, options = {}) {
      Res.sentFile = path.resolve(options.root || '', file);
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

test('a client gets the update files from a server on Linux', async (t) => {
  // Through express itself: what it refuses to serve only shows there. With the
  // cache in ~/.local/share every file was a 404, so no client could be updated
  // from a server on Linux.
  seedManifest({
    version: 'v3.14.0',
    assets: [{ name: 'RELEASES' }, { name: 'client-3.14.0-full.nupkg' }],
  });
  const App = express();
  UpdateManager.RegisterRoutes(App);
  const Server = http.createServer(App);
  await new Promise((resolve) => Server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => Server.close(resolve)));
  const Feed = `http://127.0.0.1:${Server.address().port}/updates/client/latest`;
  const Close = { headers: { connection: 'close' } };

  // Squirrel adds its own query to the request for RELEASES.
  for (const File of ['RELEASES?id=showtrak_client&arch=amd64', 'client-3.14.0-full.nupkg']) {
    const Answer = await fetch(`${Feed}/${File}`, Close);
    assert.equal(Answer.status, 200, File);
    assert.equal(await Answer.text(), 'binary-content', File);
  }

  // What the server did not choose to download stays out of reach.
  fs.writeFileSync(path.join(CacheDir, '.hidden'), 'not for you');
  for (const File of ['manifest.json', '.hidden', '..%2F..%2Fsettings.json']) {
    const Answer = await fetch(`${Feed}/${File}`, Close);
    assert.equal(Answer.status, 404, File);
    await Answer.text();
  }
});
