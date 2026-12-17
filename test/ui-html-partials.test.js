// The desktop page, src/UI/index.html, is assembled from the partials under
// src/UI/html/ by scripts/build-html.js. The committed page must be exactly what
// the partials assemble to (edit a partial, then build), and the builder's own
// rules are checked against a temp tree.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assembleHtml, buildHtml, GENERATED_NOTE, HTML_DIR } = require('../scripts/build-html');

const PAGE = path.join(__dirname, '..', 'src', 'UI', 'index.html');

/** Every .html file under `dir`, as '/'-separated paths relative to it, sorted. */
function htmlFiles(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.html'))
    .map((entry) =>
      path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')
    )
    .sort();
}

function makeRoot(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-build-html-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(root, 'src', 'UI', 'html', ...file.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return root;
}

test('src/UI/index.html is what the partials under src/UI/html/ assemble to', () => {
  assert.equal(
    fs.readFileSync(PAGE, 'utf8'),
    assembleHtml().html,
    'src/UI/index.html is generated: edit src/UI/html/, then run `npm run build:html`'
  );
});

test('every partial is part of the page and at most 750 lines', () => {
  const { columns } = assembleHtml();
  for (const file of htmlFiles(HTML_DIR)) {
    assert.ok(file in columns, `${file} is never included`);
    const lines = fs.readFileSync(path.join(HTML_DIR, file), 'utf8').split('\n').length - 1;
    assert.ok(lines <= 750, `${file} has ${lines} lines`);
  }
});

test('includes are indented to their marker; blank lines and <pre> text are left alone', (t) => {
  const root = makeRoot(t, {
    'index.html': '<!doctype html>\n<body>\n  <!-- @include modals/a.html -->\n</body>\n',
    'modals/a.html': '<div>\n  <!-- @include modals/b.html -->\n\n  <p>a</p>\n</div>\n',
    'modals/b.html': '<pre\n  class="x"\n>\nkept\n  as is</pre>\n<span>b</span>\n',
  });
  t.mock.method(console, 'log', () => {});
  assert.equal(buildHtml({ root }), true);
  assert.equal(
    fs.readFileSync(path.join(root, 'src', 'UI', 'index.html'), 'utf8'),
    [
      '<!doctype html>',
      GENERATED_NOTE,
      '<body>',
      '  <div>',
      '    <pre',
      '      class="x"',
      '    >',
      'kept',
      '  as is</pre>',
      '    <span>b</span>',
      '',
      '    <p>a</p>',
      '  </div>',
      '</body>',
      '',
    ].join('\n')
  );
  assert.deepEqual(assembleHtml(path.join(root, 'src', 'UI', 'html')).columns, {
    'index.html': 0,
    'modals/a.html': 2,
    'modals/b.html': 4,
  });
});

test('the page is only rewritten when it changes', (t) => {
  const root = makeRoot(t, { 'index.html': '<!doctype html>\n<p>x</p>\n' });
  const logged = [];
  t.mock.method(console, 'log', (line) => logged.push(line));
  const out = path.join(root, 'src', 'UI', 'index.html');
  assert.equal(buildHtml({ root }), true);
  const written = fs.statSync(out).mtimeMs;
  assert.equal(buildHtml({ root }), false);
  assert.equal(fs.statSync(out).mtimeMs, written, 'an unchanged page is not rewritten');
  assert.deepEqual(logged, [
    '[build-html] Assembled 1 HTML file(s) -> src/UI/index.html',
    '[build-html] 1 HTML file(s) unchanged -> src/UI/index.html',
  ]);
});

test('sources with CRLF line endings (a Windows checkout) assemble the same page', (t) => {
  const root = makeRoot(t, {
    'index.html': '<!doctype html>\r\n<p>\r\n  <!-- @include a.html -->\r\n</p>\r\n',
    'a.html': '<b>a</b>\r\n',
  });
  assert.equal(
    assembleHtml(path.join(root, 'src', 'UI', 'html')).html,
    `<!doctype html>\n${GENERATED_NOTE}\n<p>\n  <b>a</b>\n</p>\n`
  );
});

test('a missing partial or an include cycle fails the build', (t) => {
  const missing = makeRoot(t, { 'index.html': '<p>\n  <!-- @include gone.html -->\n</p>\n' });
  assert.throws(
    () => assembleHtml(path.join(missing, 'src', 'UI', 'html')),
    /index\.html:2 includes gone\.html, which is not a file in src\/UI\/html\//
  );
  const cycle = makeRoot(t, {
    'index.html': '<!-- @include a.html -->\n',
    'a.html': '<!-- @include b.html -->\n',
    'b.html': '<!-- @include a.html -->\n',
  });
  assert.throws(
    () => assembleHtml(path.join(cycle, 'src', 'UI', 'html')),
    /Include cycle: index\.html -> a\.html -> b\.html -> a\.html/
  );
});
