// A second release download that fails.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { installModuleMocks, matchesModule } = require('./helpers/main-mocks');
// --- Update cache, against a real local HTTP server in place of GitHub -------
async function updateRig(t, assetHandler) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-'));
  const server = http.createServer(assetHandler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const local = (u) => base + new URL(u).pathname + new URL(u).search;
  const quiet = new Proxy({}, { get: () => () => {} });
  const restore = installModuleMocks([
    { match: matchesModule('electron'), value: {} },
    { match: matchesModule('electron/main'), value: {} },
    {
      match: (r) => r === 'https',
      value: {
        get: (u, o, c) => http.get(local(u), o, c),
        request: (u, o, c) => http.request(local(u), o, c),
      },
    },
    { match: (r) => r === '../Logger', value: { CreateLogger: () => quiet } },
    { match: (r) => r === '../AppData', value: { Manager: { GetStorageDirectory: () => root } } },
  ]);
  const p = require.resolve('../dist/Modules/UpdateManager');
  delete require.cache[p];
  const { Manager } = require(p);
  t.after(() => {
    restore();
    delete require.cache[p];
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { Manager, dir: path.join(root, 'ClientUpdateCache') };
}
const release = (tag, names) =>
  JSON.stringify({
    tag_name: tag,
    assets: names.map((name) => ({
      name,
      size: 1000,
      browser_download_url: `https://github.com/dl/${tag}/${name}`,
    })),
  });

test('a failed second download leaves the ready release intact', async (t) => {
  const { Manager, dir } = await updateRig(t, (req, res) => {
    if (req.url.includes('/releases/tags/')) {
      const tag = req.url.split('/').pop();
      return res.end(release(tag, ['RELEASES', `setup-${tag}.nupkg`]));
    }
    if (req.url.includes('v2') && req.url.endsWith('.nupkg')) {
      res.statusCode = 503;
      return res.end();
    }
    res.end(`${req.url} `.repeat(100).slice(0, 1000));
  });
  await Manager.DownloadRelease('v1');
  const before = fs.readFileSync(path.join(dir, 'RELEASES'), 'utf8');
  await assert.rejects(Manager.DownloadRelease('v2'));
  await Manager.GetStatus();
  assert.equal(fs.readFileSync(path.join(dir, 'RELEASES'), 'utf8'), before);
});
