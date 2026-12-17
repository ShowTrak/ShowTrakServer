// Prettier settings for the page's sources, which scripts/build-html.js
// assembles into src/UI/index.html: the repository's own (.prettierrc.json),
// except that each partial gets the width it has in the assembled page. A
// partial is written from column 0 but lands indented to its include marker,
// so it is formatted with that much less room, and its lines break exactly as
// they do in the assembled page.
const { $schema: _schema, ...options } = require('../../../.prettierrc.json');
const { assembleHtml } = require('../../../scripts/build-html');

module.exports = {
  ...options,
  overrides: Object.entries(assembleHtml(__dirname).columns)
    .filter(([, column]) => column > 0)
    .map(([file, column]) => ({
      files: file,
      options: { printWidth: options.printWidth - column },
    })),
};
