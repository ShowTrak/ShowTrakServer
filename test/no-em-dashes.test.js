// No em dashes in anything shown to people: use a plain hyphen ("Show - 8th Oct"), or "-"
// for an empty value. Third-party files under vendors/ are left as they come.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['src'];
const EXTS = new Set([
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.html',
  '.css',
  '.json',
  '.md',
]);
const SKIP = new Set(['node_modules', 'vendors', 'vendor', 'dist', 'build', 'out']);
// The character, its HTML entity and its escape, built so this file doesn't contain them
const PATTERNS = [String.fromCodePoint(8212), '&' + 'mdash;', '\\' + 'u2014'];

function files(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : files(p);
    return EXTS.has(path.extname(e.name)) ? [p] : [];
  });
}

test('no em dashes in anything shown to people', () => {
  const offenders = [];
  for (const dir of DIRS)
    for (const file of files(path.join(ROOT, dir)))
      fs.readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (PATTERNS.some((p) => line.includes(p)))
            offenders.push(`${path.relative(ROOT, file)}:${i + 1}`);
        });
  assert.deepEqual(offenders, []);
});
