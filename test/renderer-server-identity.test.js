const test = require('node:test');
const assert = require('node:assert/strict');
const { installDocument, installHowl, installJQuery } = require('./helpers/renderer-stubs');

installJQuery();
installDocument();
installHowl();
const { MissingShowWarning } = require('../dist-test/UI/js/app/server-identity');

// Import Server Identity (src/UI/js/app/server-identity.ts): when the dialog
// says that the show the identity goes with is not open.

const FILE = { IsCurrent: false };

test('an identity imported into its show needs no warning', () => {
  assert.equal(MissingShowWarning(FILE, true, 2), null);
});

test('with no show file open, the import says to open it first', () => {
  assert.match(MissingShowWarning(FILE, false, 0), /^No show file is open\. Open the old server's/);
});

test('a show with no clients is not the one the identity goes with', () => {
  assert.match(
    MissingShowWarning(FILE, true, 0),
    /^The open show has no clients in it\. Open the old server's show file before importing/
  );
});

test("this server's own identity can be imported whatever is open", () => {
  assert.equal(MissingShowWarning({ IsCurrent: true }, false, 0), null);
});
