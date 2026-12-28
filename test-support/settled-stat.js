// The look at the scripts directory asks the file system with fs.promises.stat and
// lstat, which answer in their own time, and what follows the answer starts the next
// timer. A test that moves a mock clock must not move it while such a question is
// open. `settled()` resolves once every question has its answer and what follows the
// answer has run, however long that takes on a busy machine.
const fs = require('node:fs');

let Open = 0;
for (const Name of ['stat', 'lstat']) {
  const Ask = fs.promises[Name];
  fs.promises[Name] = async (...Args) => {
    Open += 1;
    try {
      return await Ask(...Args);
    } finally {
      Open -= 1;
    }
  };
}

// Not a timer: those are the mock clock's while a test has one.
const turn = () => new Promise((resolve) => setImmediate(resolve));

async function settled() {
  do {
    await turn();
    await turn();
  } while (Open > 0);
  await turn();
}

module.exports = { settled };
