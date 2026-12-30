const test = require('node:test');
const assert = require('node:assert/strict');

// macOS puts its three buttons where it is told, from the top of the window. They are 14
// high, and the bar they lie in is 32 (.dragbar, .side-title).
test('the buttons of a Mac window are in the middle of its title bar', (t) => {
  const File = require.resolve('../dist/main/window-options.js');
  const Platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    Object.defineProperty(process, 'platform', Platform);
    delete require.cache[File];
  });
  const optionsOn = (Name) => {
    Object.defineProperty(process, 'platform', { ...Platform, value: Name });
    delete require.cache[File];
    return require(File).WINDOW_CHROME_OPTIONS;
  };
  const { trafficLightPosition } = optionsOn('darwin');
  assert.equal(trafficLightPosition.y + 14 / 2, 32 / 2);
  assert.equal(optionsOn('win32').trafficLightPosition, undefined);
});
