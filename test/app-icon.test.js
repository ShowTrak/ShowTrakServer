// The app icon, and the pictures in the app that change with it: a beta has its
// own (shared/scripts/lib/beta-art.js, src/beta/). `npm test` builds first, so
// dist/ holds what this version would ship.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { appIcon, artFile, isBetaVersion } = require('../shared/scripts/lib/beta-art');

const ROOT = path.resolve(__dirname, '..');
const { version } = require('../package.json');
const FORGE_LOADER = path.join(ROOT, 'node_modules/@electron-forge/core/dist/util/forge-config.js');

const ICONS = ['images/icon.icns', 'images/icon.ico', 'images/icon.png'];
const PICTURES = ['UI/img/ShowTrakServer-Filled.png', 'UI/img/icon.png'];

/** Whether a PNG has an alpha channel: the icons are rounded, so they need one. */
const hasAlpha = (file) => [4, 6].includes(fs.readFileSync(file)[25]);

test('there is an icon and a picture of each kind for a full release and for a beta', () => {
  for (const file of [...ICONS, ...PICTURES]) {
    for (const folder of ['src', 'src/beta']) {
      const full = path.join(ROOT, folder, file);
      assert.ok(fs.existsSync(full), `${folder}/${file} is missing`);
      if (file.endsWith('.png')) assert.ok(hasAlpha(full), `${folder}/${file} is not rounded`);
    }
  }
});

test('the app shows the pictures that belong to its version', () => {
  const folder = isBetaVersion(version) ? 'src/beta' : 'src';
  for (const file of [...PICTURES, 'images/icon.ico', 'images/icon.png']) {
    assert.equal(artFile(ROOT, file), `${folder}/${file}`);
    const shipped = fs.readFileSync(path.join(ROOT, 'dist', file));
    assert.ok(shipped.equals(fs.readFileSync(path.join(ROOT, folder, file))), file);
  }
});

test('the app and its installers are packaged with the icon that belongs to its version', async () => {
  const { default: load } = await import(pathToFileURL(FORGE_LOADER).href);
  const config = await load(ROOT);
  const icon = appIcon(ROOT, 'ShowTrak/ShowTrakServer');
  assert.equal(config.packagerConfig.icon, icon.base);
  const maker = (name) => config.makers.find((m) => m.name === `@electron-forge/maker-${name}`);
  assert.equal(maker('squirrel').config.setupIcon, icon.ico);
  assert.equal(maker('squirrel').config.iconUrl, icon.url);
  assert.equal(maker('deb').config.options.icon, icon.png);
  assert.equal(maker('rpm').config.options.icon, icon.png);
});
