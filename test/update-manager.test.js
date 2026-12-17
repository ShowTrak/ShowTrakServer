const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setUpUpdateManager, RELEASES_URL } = require('../test-support/update-manager-harness');

// Exercises src/Modules/UpdateManager/index.ts, the LAN client-update cache:
// it downloads a ShowTrakClient release from GitHub, stores it, and serves it
// over HTTP to every client on the network.
//
// Two guards here are the security surface, and both are tested directly:
//
//   1. normalizeAssetName(): a GitHub asset name is attacker-influenced text
//      that becomes a FILENAME in the cache directory. It is reduced to a
//      basename and scrubbed to [A-Za-z0-9._-], so no asset can be written
//      outside the cache.
//   2. The public route's allowlist: /updates/client/latest/:fileName is
//      reachable by anything on the LAN. It basenames the request AND requires
//      the name to appear in the manifest, so the endpoint can only ever serve
//      files this server chose to download.
//
// Also pinned: a manifest is only "Ready" when every asset it lists is actually
// present on disk (a half-downloaded release must never be deployed), and the
// release list filters drafts and builds too old to LAN-update.
//
// `https` is stubbed with stream-accurate fakes so the real fs write/rename
// pipeline, redirect handling and progress reporting all run for real against a
// temporary cache directory.
//
// Split by area: the feed path, GetStatus and ListReleases here;
// DownloadRelease and the update channels in update-manager-download.test.js;
// the public routes in update-manager-routes.test.js. The shared setup (the
// https fakes, the temporary cache, the module mocks) is
// test-support/update-manager-harness.js.

const {
  UpdateManager,
  CacheRoot,
  CacheDir,
  ManifestPath,
  routes,
  restore,
  resetCache,
  seedManifest,
} = setUpUpdateManager();
test.after(() => fs.rmSync(CacheRoot, { recursive: true, force: true }));
test.after(() => restore());
test.beforeEach(resetCache);

// --- GetPublicFeedURLPath ---------------------------------------------------

test('the public feed path is a trailing-slash directory URL', () => {
  // The client resolves asset URLs against this, so the trailing slash matters.
  assert.equal(UpdateManager.GetPublicFeedURLPath(), '/updates/client/latest/');
});

// --- GetStatus --------------------------------------------------------------

test('GetStatus reports not-ready with no manifest at all', async () => {
  const Status = await UpdateManager.GetStatus();
  assert.deepEqual(Status, {
    Ready: false,
    ReleaseVersion: null,
    ReleasedAt: null,
    DownloadedAt: null,
    Assets: [],
    FeedPath: '/updates/client/latest/',
    Prerelease: false,
  });
});

test('GetStatus reports ready when every listed asset is on disk', async () => {
  seedManifest({
    version: 'v3.14.0',
    releasedAt: '2026-07-01T00:00:00Z',
    downloadedAt: '2026-07-02T00:00:00Z',
    assets: [{ name: 'ShowTrakClient-Setup.exe', size: 1234 }],
  });

  const Status = await UpdateManager.GetStatus();
  assert.equal(Status.Ready, true);
  assert.equal(Status.ReleaseVersion, 'v3.14.0');
  assert.equal(Status.ReleasedAt, '2026-07-01T00:00:00Z');
  assert.deepEqual(Status.Assets, [
    {
      name: 'ShowTrakClient-Setup.exe',
      size: 1234,
      url: '/updates/client/latest/ShowTrakClient-Setup.exe',
    },
  ]);
});

test('GetStatus reports NOT ready when a listed asset is missing from disk', async () => {
  // A half-downloaded release must never be deployable; the registrar's
  // DeployRelease guard keys off exactly this flag.
  seedManifest(
    { version: 'v3.14.0', assets: [{ name: 'present.exe' }, { name: 'missing.exe' }] },
    { createFiles: false }
  );
  fs.writeFileSync(path.join(CacheDir, 'present.exe'), 'x');

  const Status = await UpdateManager.GetStatus();
  assert.equal(Status.Ready, false);
  // The version is still reported so the UI can say WHICH release is broken.
  assert.equal(Status.ReleaseVersion, 'v3.14.0');
});

test('GetStatus reports not ready for an empty asset list', async () => {
  seedManifest({ version: 'v3.14.0', assets: [] });
  assert.equal((await UpdateManager.GetStatus()).Ready, false);
});

test('a manifest containing an unusable asset entry reports not-ready, not a crash', async () => {
  // isManifestReady() guards each entry (`if (!asset || !asset.name) return false`);
  // buildPublicAssetList() used to map straight into `asset.name`, so a null
  // entry threw instead of producing that answer; the IPC handler turned the
  // throw into an error tuple and the public /status route 500'd.
  //
  // Not reachable from normal operation (DownloadRelease only ever writes
  // entries it built itself), so it takes a hand-edited or truncated
  // manifest.json to hit. Both now agree: unusable entries are dropped and the
  // manifest simply is not ready.
  for (const Assets of [[null], [undefined], [{}], [{ name: '' }]]) {
    seedManifest({ version: 'v3.14.0', assets: Assets }, { createFiles: false });

    const Status = await UpdateManager.GetStatus();
    assert.equal(Status.Ready, false, `assets ${JSON.stringify(Assets)}`);
    assert.deepEqual(Status.Assets, []);
    assert.equal(Status.ReleaseVersion, 'v3.14.0', 'the version should still be readable');
  }
});

test('a usable asset alongside an unusable one is still listed', async () => {
  seedManifest({ version: 'v3.14.0', assets: [null, { name: 'client.exe', size: 14 }] });

  const Status = await UpdateManager.GetStatus();
  assert.deepEqual(
    Status.Assets.map((A) => A.name),
    ['client.exe']
  );
});

test('GetStatus survives a corrupt manifest file', async () => {
  fs.mkdirSync(CacheDir, { recursive: true });
  fs.writeFileSync(ManifestPath, '{ not json', 'utf8');

  const Status = await UpdateManager.GetStatus();
  assert.equal(Status.Ready, false);
  assert.equal(Status.ReleaseVersion, null);
});

test('GetStatus rejects a manifest whose assets field is not an array', async () => {
  fs.mkdirSync(CacheDir, { recursive: true });
  fs.writeFileSync(ManifestPath, JSON.stringify({ version: 'v1', assets: 'nope' }), 'utf8');
  assert.equal((await UpdateManager.GetStatus()).ReleaseVersion, null);
});

test('GetStatus percent-encodes asset names in the public URL', async () => {
  seedManifest({ version: 'v1', assets: [{ name: 'Show Trak+Client.exe', size: 1 }] });
  const Status = await UpdateManager.GetStatus();
  assert.equal(Status.Assets[0].url, '/updates/client/latest/Show%20Trak%2BClient.exe');
});

// --- ListReleases -----------------------------------------------------------

test('ListReleases normalizes each release to the option shape', async () => {
  routes.set(RELEASES_URL, {
    statusCode: 200,
    body: JSON.stringify([
      {
        tag_name: 'v3.14.0',
        name: 'Release 3.14.0',
        published_at: '2026-07-01T00:00:00Z',
        prerelease: false,
      },
    ]),
  });

  assert.deepEqual(await UpdateManager.ListReleases(), [
    {
      tag: 'v3.14.0',
      name: 'Release 3.14.0',
      publishedAt: '2026-07-01T00:00:00Z',
      prerelease: false,
      selectable: true,
    },
  ]);
});

test('ListReleases drops drafts, tagless entries and builds below the minimum', async () => {
  // Clients older than 3.4.0 cannot LAN-update, so offering those builds would
  // give the operator a deployment that silently does nothing.
  routes.set(RELEASES_URL, {
    statusCode: 200,
    body: JSON.stringify([
      { tag_name: 'v3.14.0' },
      { tag_name: 'v3.4.0' }, // exactly the minimum: kept
      { tag_name: 'v3.3.9' }, // below: dropped
      { tag_name: 'v2.9.9' }, // below: dropped
      { tag_name: 'v3.15.0', draft: true }, // draft: dropped
      { tag_name: '' }, // tagless: dropped
      { name: 'no tag at all' }, // tagless: dropped
      { tag_name: 'not-a-version' }, // unparseable: dropped
      { tag_name: 'v3.14' }, // not a full triple: dropped
      null,
    ]),
  });

  assert.deepEqual(
    (await UpdateManager.ListReleases()).map((R) => R.tag),
    ['v3.14.0', 'v3.4.0']
  );
});

test('ListReleases keeps pre-releases, flags them and sorts newest version first', async () => {
  routes.set(RELEASES_URL, {
    statusCode: 200,
    body: JSON.stringify([
      { tag_name: 'v3.14.0' },
      { tag_name: 'v3.15.0-beta.1' }, // a pre-release by its version
      { tag_name: 'v3.15.0-beta.2', prerelease: true },
      { tag_name: 'v3.14.1', prerelease: true }, // a pre-release by GitHub's flag
    ]),
  });
  const Stable = await UpdateManager.ListReleases();
  assert.deepEqual(
    Stable.map((R) => [R.tag, R.prerelease, R.selectable]),
    [
      ['v3.15.0-beta.2', true, false],
      ['v3.15.0-beta.1', true, false],
      ['v3.14.1', true, false],
      ['v3.14.0', false, true],
    ]
  );
  // On the beta channel every release can be chosen.
  const Beta = await UpdateManager.ListReleases('beta');
  assert.ok(Beta.every((R) => R.selectable));
});

test('ListReleases returns [] when GitHub does not return an array', async () => {
  routes.set(RELEASES_URL, { statusCode: 200, body: JSON.stringify({ message: 'rate limited' }) });
  assert.deepEqual(await UpdateManager.ListReleases(), []);
});

test('ListReleases rejects on a non-200 response', async () => {
  routes.set(RELEASES_URL, { statusCode: 403, body: 'forbidden' });
  await assert.rejects(() => UpdateManager.ListReleases(), /GitHub API request failed: 403/);
});

test('ListReleases rejects on an unparseable body', async () => {
  routes.set(RELEASES_URL, { statusCode: 200, body: '{ not json' });
  await assert.rejects(() => UpdateManager.ListReleases(), /Failed to parse GitHub response/);
});
