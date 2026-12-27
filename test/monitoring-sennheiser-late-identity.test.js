// An identity reply that comes while the channels are being read.
const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const path = require('node:path');
const methodPath = (n) => path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', n);

test('Sennheiser: a late identity reply does not cut the channel read short', async (t) => {
  // The name answers 900 ms late; receiver 2's battery 500 ms after it is asked.
  const S = dgram.createSocket('udp4');
  S.on('message', (m, r) => {
    const Q = JSON.parse(m);
    let Answer;
    let Delay = 0;
    if (Q.device && Q.device.identity)
      Answer = { device: { identity: { product: 'EM6000', version: '1' } } };
    else if (Q.device) [Answer, Delay] = [{ device: { name: 'RACK' } }, 900];
    else if (Q.mm === null)
      Answer = {
        mm: [
          [180, 0, 170, 0, 1, 0, 230, 128, 0],
          [180, 0, 170, 0, 1, 0, 230, 128, 0],
        ],
      };
    else {
      const K = Object.keys(Q)[0];
      if (Q[K].skx) {
        Answer = { [K]: { skx: { type: ['SK 6000'], name: 'VOX', battery: ['10%', '0:12'] } } };
        if (K === 'rx2') Delay = 500;
      } else Answer = { [K]: { name: K, carrier: 578350, audio_mute: false, active_warnings: [] } };
    }
    setTimeout(() => S.send(JSON.stringify(Answer), r.port, r.address), Delay);
  });
  await new Promise((r) => S.bind(0, '127.0.0.1', r));
  t.after(() => S.close());
  const R = await require(methodPath('sennheiser-wireless.js')).Run({
    Address: '127.0.0.1',
    Settings: { Port: S.address().port, Timeout: 3000, CheckBattery: true, LowBatteryPercent: 25 },
  });
  // Both transmitters are at 10 percent: both have to be named.
  assert.match(R.DegradedReason || '', /rx1/i);
  assert.match(R.DegradedReason || '', /rx2/i, R.DegradedReason);
});
