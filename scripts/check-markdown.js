// Checks the links in this repository's Markdown files (README.md,
// DEVELOPMENT.md and the like): a reference with no definition, a link to a
// heading that is not there, a link with no address. `npm run lint:md`, part of
// `npm run lint` and of the pre-commit hook. The check itself is
// shared/scripts/check-markdown.js, shared with ShowTrak Client and ShowTrak
// Timers; shared/ checks its own files in its own repository.
const path = require('node:path');

require('../shared/scripts/check-markdown').runCheckMarkdown({
  root: path.resolve(__dirname, '..'),
});
