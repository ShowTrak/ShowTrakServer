const { EventEmitter } = require('node:events');

/**
 * A process that does what the test tells it, and records what is done to it:
 * what child_process.spawn hands back, as far as a run uses it (see
 * src/main/run-to-exit.ts).
 *
 * Its output arrives as text, as it does from a real process once setEncoding
 * has been called (`encodings` records that it was).
 */
function standInProcess() {
  const Child = new EventEmitter();
  Child.stdout = new EventEmitter();
  Child.stderr = new EventEmitter();
  Child.exitCode = null;
  Child.signalCode = null;
  Child.signals = [];
  Child.kill = (Signal) => {
    Child.signals.push(Signal || 'SIGTERM');
    return true;
  };
  Child.encodings = [];
  // What must never be done to output a started program may be holding.
  Child.closed = [];
  for (const Name of ['stdout', 'stderr']) {
    Child[Name].setEncoding = (Encoding) => Child.encodings.push(`${Name}:${Encoding}`);
    for (const Way of ['destroy', 'pause', 'end', 'removeAllListeners']) {
      Child[Name][Way] = () => Child.closed.push(`${Name}.${Way}`);
    }
  }
  // The process ends, the way Node says so.
  Child.exit = (Code, Signal = null) => {
    Child.exitCode = Code;
    Child.signalCode = Signal;
    Child.emit('exit', Code, Signal);
  };
  // A whole run that leaves nothing running: it could not be started
  // (`error`), or it writes what it has to say, ends, and its output closes.
  Child.play = ({ error = null, code = 0, signal = null, stdout = '', stderr = '' } = {}) => {
    if (error) {
      Child.emit('error', error);
      return;
    }
    for (const Text of [].concat(stdout)) if (Text) Child.stdout.emit('data', Text);
    for (const Text of [].concat(stderr)) if (Text) Child.stderr.emit('data', Text);
    Child.exit(code, signal);
    Child.emit('close', code, signal);
  };
  return Child;
}

module.exports = { standInProcess };
