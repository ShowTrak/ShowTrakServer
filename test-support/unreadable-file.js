// A file that is there and cannot be read, as when a virus scanner or a backup
// has it open on Windows. Everything else about it works, so a module that takes
// it for missing does succeed in writing over it, and the test sees that.
const fs = require('node:fs');

// Until `readable()` is called, or the test ends. `reads()` is how often it was tried.
function makeUnreadable(t, FilePath) {
  const Real = fs.readFileSync;
  let Reads = 0;
  const Mock = t.mock.method(fs, 'readFileSync', function (Target, ...Rest) {
    if (Target !== FilePath) return Real.call(fs, Target, ...Rest);
    Reads += 1;
    throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${FilePath}'`), {
      code: 'EBUSY',
    });
  });
  return { readable: () => Mock.mock.restore(), reads: () => Reads };
}

module.exports = { makeUnreadable };
