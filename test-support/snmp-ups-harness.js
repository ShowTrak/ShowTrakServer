// A net-snmp stub and healthy UPS-MIB readings for the snmp-ups and
// snmp-ups-v3 monitoring method tests, with the helpers that load each method
// on the stub. Shared by test/monitoring-methods-snmp-ups*.test.js.
const path = require('node:path');

const { loadWithMocks } = require('./load-with-mocks');

function methodPath(name) {
  return path.join(__dirname, '..', 'dist', 'Modules', 'MonitoringMethods', name);
}

const OID = {
  BatteryStatus: '1.3.6.1.2.1.33.1.2.1.0',
  Charge: '1.3.6.1.2.1.33.1.2.4.0',
  MinutesRemaining: '1.3.6.1.2.1.33.1.2.3.0',
  Temperature: '1.3.6.1.2.1.33.1.2.7.0',
  OutputSource: '1.3.6.1.2.1.33.1.4.1.0',
  AlarmsPresent: '1.3.6.1.2.1.33.1.6.1.0',
  Load: (I) => `1.3.6.1.2.1.33.1.4.4.1.5.${I}`,
  InputVoltage: (I) => `1.3.6.1.2.1.33.1.3.3.1.3.${I}`,
};

/** A UPS answering every OID with healthy readings on line 1. */
function healthyUps(Overrides = {}) {
  return {
    [OID.BatteryStatus]: 2, // Normal
    [OID.Charge]: 100,
    [OID.MinutesRemaining]: 45,
    [OID.Temperature]: 24,
    [OID.OutputSource]: 3, // Normal (mains)
    [OID.Load(1)]: 30,
    [OID.InputVoltage(1)]: 240,
    [OID.AlarmsPresent]: 0,
    ...Overrides,
  };
}

/**
 * A net-snmp stub. Records every session it hands out (and how it was created)
 * so tests can assert on the transport decisions, not just the readings.
 */
function makeSnmp(Options = {}) {
  const {
    values = {},
    transportError = null,
    createThrows = null,
    getThrows = null,
    emitSessionError = null,
    silent = false,
  } = Options;

  const Snmp = {
    Version1: 'V1',
    Version2c: 'V2C',
    Version3: 'V3',
    AuthProtocols: {
      none: 'auth:none',
      sha: 'auth:sha',
      sha256: 'auth:sha256',
      sha512: 'auth:sha512',
      sha224: 'auth:sha224',
      sha384: 'auth:sha384',
      md5: 'auth:md5',
    },
    PrivProtocols: {
      none: 'priv:none',
      aes: 'priv:aes',
      aes256b: 'priv:aes256b',
      aes256r: 'priv:aes256r',
      des: 'priv:des',
    },
    SecurityLevel: { noAuthNoPriv: 'noAuthNoPriv', authNoPriv: 'authNoPriv', authPriv: 'authPriv' },
    isVarbindError: (Vb) => !!(Vb && Vb.__error),
    sessions: [],
    created: [],

    createSession(address, community, options) {
      Snmp.created.push({ kind: 'v2', address, community, options });
      return Snmp.__makeSession();
    },
    createV3Session(address, user, options) {
      Snmp.created.push({ kind: 'v3', address, user, options });
      return Snmp.__makeSession();
    },

    __makeSession() {
      if (createThrows) throw new Error(createThrows);

      const Session = {
        closes: 0,
        requestedOids: null,
        handlers: {},
        on(event, fn) {
          Session.handlers[event] = fn;
        },
        close() {
          Session.closes += 1;
        },
        get(oids, cb) {
          Session.requestedOids = oids;
          if (getThrows) throw new Error(getThrows);
          if (emitSessionError) {
            Session.handlers.error(new Error(emitSessionError));
            // A real socket error can be followed by the request callback; the
            // probe must ignore the second settle.
            if (!silent)
              cb(
                null,
                oids.map(() => ({ value: 1 }))
              );
            return;
          }
          if (transportError) {
            cb(new Error(transportError));
            return;
          }
          cb(
            null,
            oids.map((Oid) =>
              Object.prototype.hasOwnProperty.call(values, Oid)
                ? { value: values[Oid] }
                : { __error: true }
            )
          );
        },
      };
      Snmp.sessions.push(Session);
      return Session;
    },
  };
  return Snmp;
}

function loadUps(snmpMock) {
  return loadWithMocks(methodPath('snmp-ups.js'), { 'net-snmp': snmpMock });
}
function loadUpsV3(snmpMock) {
  return loadWithMocks(methodPath('snmp-ups-v3.js'), { 'net-snmp': snmpMock });
}

module.exports = {
  OID,
  healthyUps,
  makeSnmp,
  loadUps,
  loadUpsV3,
};
