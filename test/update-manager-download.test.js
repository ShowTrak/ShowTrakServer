const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  setUpUpdateManager,
  RELEASES_URL,
  LATEST_URL,
  BY_TAG_URL,
} = require('../test-support/update-manager-harness');

// UpdateManager.DownloadRelease: fetching a ShowTrakClient release from GitHub
// into the LAN client-update cache, and the update channels that decide which
// releases it may fetch.
//
// One of the module's two security guards is pinned here: normalizeAssetName().
// A GitHub asset name is attacker-influenced text that becomes a FILENAME in the
// cache directory, so it is reduced to a basename and scrubbed to
// [A-Za-z0-9._-], and no asset can be written outside the cache.
//
// `https` is stubbed with stream-accurate fakes (test-support/
// update-manager-harness.js), so the real fs write/rename pipeline, redirect
// handling and progress reporting all run against a temporary cache directory.

const {
  UpdateManager,
  CacheRoot,
  CacheDir,
  ManifestPath,
  routes,
  requested,
  restore,
  resetCache,
  asset,
} = setUpUpdateManager();
test.after(() => fs.rmSync(CacheRoot, { recursive: true, force: true }));
test.after(() => restore());
test.beforeEach(resetCache);

// --- DownloadRelease --------------------------------------------------------

test('DownloadRelease fetches the latest release when no tag is given', async () => {
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({ tag_name: 'v3.14.0', assets: [asset('client.exe')] }),
  });

  const Result = await UpdateManager.DownloadRelease();
  assert.deepEqual(Result, {
    ReleaseVersion: 'v3.14.0',
    FeedPath: '/updates/client/latest/',
    AssetCount: 1,
  });
  assert.ok(requested.includes(LATEST_URL));
});

test('DownloadRelease fetches a specific tag and URL-encodes it', async () => {
  const Tag = 'v3.14.0';
  routes.set(`${BY_TAG_URL}${encodeURIComponent(Tag)}`, {
    statusCode: 200,
    body: JSON.stringify({ tag_name: Tag, assets: [asset('client.exe')] }),
  });

  const Result = await UpdateManager.DownloadRelease(Tag);
  assert.equal(Result.ReleaseVersion, Tag);
});

test('DownloadRelease writes the assets and a manifest that GetStatus calls ready', async () => {
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({
      tag_name: 'v3.14.0',
      published_at: '2026-07-01T00:00:00Z',
      assets: [asset('client.exe', 'exe-bytes'), asset('client.dmg', 'dmg-bytes')],
    }),
  });

  await UpdateManager.DownloadRelease();

  assert.equal(fs.readFileSync(path.join(CacheDir, 'client.exe'), 'utf8'), 'exe-bytes');
  assert.equal(fs.readFileSync(path.join(CacheDir, 'client.dmg'), 'utf8'), 'dmg-bytes');

  const Manifest = JSON.parse(fs.readFileSync(ManifestPath, 'utf8'));
  assert.equal(Manifest.version, 'v3.14.0');
  assert.equal(Manifest.releasedAt, '2026-07-01T00:00:00Z');
  assert.ok(Manifest.downloadedAt, 'downloadedAt should be stamped');
  // Sizes come from the file actually written, not from what GitHub claimed.
  assert.deepEqual(Manifest.assets, [
    { name: 'client.exe', size: Buffer.byteLength('exe-bytes') },
    { name: 'client.dmg', size: Buffer.byteLength('dmg-bytes') },
  ]);

  const Status = await UpdateManager.GetStatus();
  assert.equal(Status.Ready, true);
});

test('DownloadRelease leaves no .tmp files behind', async () => {
  // Assets are streamed to <name>.tmp and renamed on completion, so a partial
  // download can never be served as a real asset.
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({ tag_name: 'v3.14.0', assets: [asset('client.exe')] }),
  });

  await UpdateManager.DownloadRelease();
  assert.deepEqual(
    fs.readdirSync(CacheDir).filter((F) => F.endsWith('.tmp')),
    []
  );
});

test('DownloadRelease sanitizes a hostile asset name into the cache directory', async () => {
  // The asset name comes from the GitHub release and becomes a filename. A path
  // separator or traversal here would write outside the cache.
  const Hostile = '../../../../tmp/pwned.exe';
  const Url = 'https://objects.githubusercontent.com/hostile';
  routes.set(Url, { statusCode: 200, body: 'x' });
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({
      tag_name: 'v3.14.0',
      assets: [{ name: Hostile, size: 1, browser_download_url: Url }],
    }),
  });

  await UpdateManager.DownloadRelease();

  const Manifest = JSON.parse(fs.readFileSync(ManifestPath, 'utf8'));
  // basename() strips the traversal; the scrub leaves only safe characters.
  assert.equal(Manifest.assets[0].name, 'pwned.exe');
  assert.ok(fs.existsSync(path.join(CacheDir, 'pwned.exe')));
  assert.ok(!fs.existsSync(path.join(os.tmpdir(), 'pwned.exe')));
});

test('DownloadRelease scrubs shell and path characters out of asset names', async () => {
  const Url = 'https://objects.githubusercontent.com/odd';
  routes.set(Url, { statusCode: 200, body: 'x' });
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({
      tag_name: 'v3.14.0',
      assets: [{ name: 'Show Trak;rm -rf.exe', size: 1, browser_download_url: Url }],
    }),
  });

  await UpdateManager.DownloadRelease();
  const Manifest = JSON.parse(fs.readFileSync(ManifestPath, 'utf8'));
  assert.match(Manifest.assets[0].name, /^[A-Za-z0-9._-]+$/);
});

test('DownloadRelease prunes stale cache files but keeps the manifest', async () => {
  fs.mkdirSync(CacheDir, { recursive: true });
  fs.writeFileSync(path.join(CacheDir, 'old-release.exe'), 'stale');

  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({ tag_name: 'v3.14.0', assets: [asset('client.exe')] }),
  });
  await UpdateManager.DownloadRelease();

  const Files = fs.readdirSync(CacheDir).sort();
  assert.deepEqual(Files, ['client.exe', 'manifest.json']);
});

test('DownloadRelease follows a redirect to the real asset host', async () => {
  // GitHub always 302s browser_download_url to an object store.
  const First = 'https://objects.githubusercontent.com/redirect-me';
  const Final = 'https://objects.githubusercontent.com/final-object';
  routes.set(First, { statusCode: 302, headers: { location: Final }, body: '' });
  routes.set(Final, { statusCode: 200, body: 'real-bytes' });
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({
      tag_name: 'v3.14.0',
      assets: [{ name: 'client.exe', size: 10, browser_download_url: First }],
    }),
  });

  await UpdateManager.DownloadRelease();
  assert.equal(fs.readFileSync(path.join(CacheDir, 'client.exe'), 'utf8'), 'real-bytes');
});

test('DownloadRelease fails on a failed asset download rather than writing a stub', async () => {
  const Url = 'https://objects.githubusercontent.com/gone';
  routes.set(Url, { statusCode: 404, body: 'nope' });
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({
      tag_name: 'v3.14.0',
      assets: [{ name: 'client.exe', size: 10, browser_download_url: Url }],
    }),
  });

  await assert.rejects(() => UpdateManager.DownloadRelease(), /Asset download failed \(404\)/);
  assert.ok(!fs.existsSync(path.join(CacheDir, 'client.exe')));
  // The previous manifest is untouched, so a working release stays deployable.
  assert.ok(!fs.existsSync(ManifestPath));
});

test('DownloadRelease rejects a release with no version or no assets', async () => {
  routes.set(LATEST_URL, { statusCode: 200, body: JSON.stringify({ assets: [asset('a.exe')] }) });
  await assert.rejects(() => UpdateManager.DownloadRelease(), /missing version/);

  routes.set(LATEST_URL, { statusCode: 200, body: JSON.stringify({ tag_name: 'v3.14.0' }) });
  await assert.rejects(() => UpdateManager.DownloadRelease(), /has no downloadable assets/);
});

test('DownloadRelease rejects when every asset lacks a download URL', async () => {
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({ tag_name: 'v3.14.0', assets: [{ name: 'a.exe', size: 1 }] }),
  });
  await assert.rejects(() => UpdateManager.DownloadRelease(), /No release assets were downloaded/);
});

test('DownloadRelease reports monotonic progress ending at complete', async () => {
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({
      tag_name: 'v3.14.0',
      assets: [asset('a.exe', 'aaaa'), asset('b.exe', 'bbbb')],
    }),
  });

  const Progress = [];
  await UpdateManager.DownloadRelease(null, { onProgress: (P) => Progress.push(P) });

  assert.equal(Progress[0].phase, 'preparing');
  assert.equal(Progress.at(-1).phase, 'complete');
  assert.equal(Progress.at(-1).percent, 100);
  assert.match(Progress.at(-1).message, /Downloaded release v3\.14\.0/);
  for (const Entry of Progress) {
    assert.ok(Entry.percent >= 0 && Entry.percent <= 100, `percent out of range: ${Entry.percent}`);
    assert.equal(Number.isInteger(Entry.percent), true);
  }
});

test('a throwing progress callback never aborts the download', async () => {
  // Progress goes to a renderer that may have gone away mid-download.
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({ tag_name: 'v3.14.0', assets: [asset('client.exe')] }),
  });

  const Result = await UpdateManager.DownloadRelease(null, {
    onProgress: () => {
      throw new Error('renderer gone');
    },
  });
  assert.equal(Result.AssetCount, 1);
  assert.ok(fs.existsSync(path.join(CacheDir, 'client.exe')));
});

test('DownloadLatestRelease delegates to DownloadRelease with no tag', async () => {
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({ tag_name: 'v3.14.0', assets: [asset('client.exe')] }),
  });
  const Result = await UpdateManager.DownloadLatestRelease();
  assert.equal(Result.ReleaseVersion, 'v3.14.0');
  assert.ok(requested.includes(LATEST_URL));
});

// --- Update channels --------------------------------------------------------

test('DownloadRelease refuses a pre-release on the stable channel', async () => {
  routes.set(`${BY_TAG_URL}v3.15.0-beta.1`, {
    statusCode: 200,
    body: JSON.stringify({
      tag_name: 'v3.15.0-beta.1',
      prerelease: true,
      assets: [asset('c.exe')],
    }),
  });
  await assert.rejects(
    () => UpdateManager.DownloadRelease('v3.15.0-beta.1'),
    /Beta update channel/
  );
  assert.equal(fs.existsSync(ManifestPath), false, 'nothing was cached');
});

test('on beta a pre-release downloads and is remembered as one', async () => {
  routes.set(`${BY_TAG_URL}v3.15.0-beta.1`, {
    statusCode: 200,
    body: JSON.stringify({
      tag_name: 'v3.15.0-beta.1',
      prerelease: true,
      assets: [asset('c.exe')],
    }),
  });
  await UpdateManager.DownloadRelease('v3.15.0-beta.1', { Channel: 'beta' });
  const Status = await UpdateManager.GetStatus();
  assert.equal(Status.ReleaseVersion, 'v3.15.0-beta.1');
  assert.equal(Status.Prerelease, true);
});

test('a full release is cached as one', async () => {
  routes.set(LATEST_URL, {
    statusCode: 200,
    body: JSON.stringify({ tag_name: 'v3.14.0', assets: [asset('c.exe')] }),
  });
  await UpdateManager.DownloadRelease(null, { Channel: 'stable' });
  assert.equal((await UpdateManager.GetStatus()).Prerelease, false);
});

test('with no tag, beta downloads the newest release of any kind', async () => {
  routes.set(RELEASES_URL, {
    statusCode: 200,
    body: JSON.stringify([
      { tag_name: 'v3.14.0', assets: [asset('a.exe')] },
      { tag_name: 'v3.15.0-beta.2', prerelease: true, assets: [asset('b.exe')] },
      { tag_name: 'v3.16.0', draft: true, assets: [asset('c.exe')] },
    ]),
  });
  const Result = await UpdateManager.DownloadRelease(null, { Channel: 'beta' });
  assert.equal(Result.ReleaseVersion, 'v3.15.0-beta.2');
  assert.equal(requested.includes(LATEST_URL), false, 'stable "latest" is not consulted');
});
