// Shared by the monitoring-target-manager*.test.js files: where the compiled
// MonitoringTargetManager lives, and withFakeTimers(fn) (see ./fake-timers).
const path = require('node:path');
const { withFakeTimers } = require('./fake-timers');

const MONITORING_TARGET_MANAGER_PATH = path.join(
  __dirname,
  '..',
  'dist',
  'Modules',
  'MonitoringTargetManager',
  'index.js'
);

module.exports = { MONITORING_TARGET_MANAGER_PATH, withFakeTimers };
