// Copies the static runtime assets TypeScript does NOT compile (the renderer
// UI, the served Web UI, images and icons) into dist/, through
// shared/scripts/copy-assets.js (shared with ShowTrak Timers), skipping the
// renderer sources and anything that would land on an esbuild output.
//
// The page is assembled from its partials first (build-html.js), because
// `npm start` (dev.js) runs this script on any change under src/UI: an edited
// partial then reaches dist/ like any other markup edit. The partials are
// build inputs, so like the renderer sources they are not shipped.
const path = require('node:path');
const { BUNDLES } = require('./build-renderer');
const { buildHtml, HTML_DIR } = require('./build-html');
const { createAssetCopy } = require('../shared/scripts/copy-assets');

const Assets = createAssetCopy({
  root: path.resolve(__dirname, '..'),
  // Directories under src/ copied wholesale into dist/. Keep this in sync with
  // the `exclude` globs in tsconfig.json.
  directories: ['UI', 'WebUI', 'images', 'icons'],
  bundles: BUNDLES,
});
Assets.skipDirs.add(path.resolve(HTML_DIR));

if (require.main === module) {
  buildHtml();
  Assets.main();
}
