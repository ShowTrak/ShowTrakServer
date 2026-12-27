// A release download whose connection closes part way.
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

test('a download whose connection closes part-way fails instead of hanging', async (t) => {
  const { Manager } = await updateRig(t, (req, res) => {
    if (req.url.includes('/releases/tags/')) return res.end(release('v1', ['a.nupkg']));
    res.writeHead(200, { 'Content-Length': 1000 });
    res.write('x'.repeat(100));
    setTimeout(() => res.socket.end(), 50);
  });
  const outcome = await Promise.race([
    Manager.DownloadRelease('v1').then(
      () => 'accepted',
      () => 'rejected'
    ),
    new Promise((r) => setTimeout(() => r('hung'), 5000)),
  ]);
  assert.equal(outcome, 'rejected');
});
