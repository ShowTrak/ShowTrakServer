// Loads the compiled DB module against a given storage directory, with its
// Logger and AppData dependencies stubbed, for the db*.test.js files. Each call
// is a fresh module (and so a fresh connection), which is how the tests reopen
// a database.
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

function loggerStub() {
  const noop = () => {};
  return {
    CreateLogger: () => ({
      log: noop,
      info: noop,
      warn: noop,
      error: noop,
      debug: noop,
      trace: noop,
      success: noop,
      database: noop,
      databaseError: noop,
      silent: noop,
      child: () => loggerStub().CreateLogger(),
    }),
  };
}

function loadDB(storageDir) {
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'DB', 'index.js');
  return loadWithMocks(modulePath, {
    '../Logger': loggerStub(),
    '../AppData': { Manager: { GetStorageDirectory: () => storageDir } },
  });
}

module.exports = { loadDB };
