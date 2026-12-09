// postinstall: copies xterm.js (the Live Terminal's screen) and its fit addon
// from node_modules into src/UI/vendors/xterm for local serving.
//
// Like Bootstrap Icons, these are devDependencies: build-time only, with the
// copied files shipping in dist/. The copies are gitignored, so package.json is
// the one place the versions live. The window loads them only when a terminal
// is first opened (src/UI/js/app/lib/xterm-loader.ts), so a failure here would
// surface as a terminal that never appears: it fails the install instead.
const fs = require('node:fs');
const path = require('node:path');

const FILES = [
  ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@xterm/xterm/LICENSE', 'LICENSE'],
  ['@xterm/addon-fit/lib/addon-fit.js', 'addon-fit.js'],
];

function copyXterm({ root }) {
  const Target = path.join(root, 'src', 'UI', 'vendors', 'xterm');
  fs.mkdirSync(Target, { recursive: true });
  for (const [From, To] of FILES) {
    // The bundles end with a sourceMappingURL comment for a map that is not
    // shipped; left in, every load logs a failed request for it.
    const Source = path.join(root, 'node_modules', From);
    if (To.endsWith('.js')) {
      const Text = fs.readFileSync(Source, 'utf8').replace(/\n\/\/# sourceMappingURL=.*\s*$/, '\n');
      fs.writeFileSync(path.join(Target, To), Text);
    } else {
      fs.copyFileSync(Source, path.join(Target, To));
    }
  }
  return Target;
}

function main({ root }) {
  try {
    copyXterm({ root });
    console.log('[postinstall] Copied xterm.js to UI/vendors/xterm');
  } catch (Err) {
    console.error('[postinstall] Failed to copy xterm.js:', Err && Err.message ? Err.message : Err);
    process.exitCode = 1;
  }
}

if (require.main === module) main({ root: path.resolve(__dirname, '..') });

module.exports = { FILES, copyXterm, main };
