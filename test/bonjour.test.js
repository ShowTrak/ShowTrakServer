const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('../test-support/load-with-mocks');

const Card = (Name, Address) => ({ Name, Address });

function loadBonjour(settings = {}, { cards = [Card('eth0', '10.0.0.10')] } = {}) {
  const instances = [];
  const browsers = [];
  const settingsReads = [];
  const logs = [];
  const network = { cards, sendError: null, listener: null };

  function makeBrowser() {
    const b = { handlers: {}, started: false, updated: 0 };
    b.on = (event, cb) => {
      b.handlers[event] = cb;
    };
    b.start = () => {
      b.started = true;
    };
    b.update = () => {
      b.updated += 1;
    };
    browsers.push(b);
    return b;
  }

  // Regular functions (not arrows) so the production `new Bonjour(...)` works.
  function bonjourMock(options) {
    const instance = {
      options,
      registered: [],
      sent: 0,
      destroyed: false,
      server: {
        register: (records) => instance.registered.push(...records),
        mdns: {
          on: () => {},
          respond: (_records, cb) => {
            instance.sent += 1;
            cb(network.sendError);
          },
        },
      },
      find: () => makeBrowser(),
      findOne: (_opts, _timeout, cb) => {
        const b = makeBrowser();
        b._foundCb = cb;
        return b;
      },
      destroy: () => {
        instance.destroyed = true;
      },
    };
    instances.push(instance);
    return instance;
  }

  // Like the library's: an address record for every card of the machine.
  function serviceMock(options) {
    return {
      records: () => [
        { type: 'SRV', name: options.name, data: { port: options.port }, options },
        ...network.cards.map((c) => ({ type: 'A', name: 'TestHost', data: c.Address })),
      ],
    };
  }

  const log = (level) => (message) => logs.push(`${level} ${message}`);
  const mocks = {
    'bonjour-service': { Bonjour: bonjourMock, Service: serviceMock },
    os: {
      networkInterfaces: () =>
        Object.groupBy(
          network.cards.map((c) => ({ ...c, address: c.Address })),
          (c) => c.Name
        ),
    },
    '../NetworkInterfaces': {
      Manager: {
        List: () => network.cards,
        OnChange: (listener) => {
          network.listener = listener;
        },
      },
    },
    '../Logger': {
      CreateLogger: () => ({
        log: log('log'),
        info: log('info'),
        warn: log('warn'),
        error: log('error'),
      }),
    },
    '../OS': { Manager: { Hostname: 'TestHost' } },
    '../Config': { Config: { Application: { Port: 1234 }, Shared: { Version: '3.0.0' } } },
    '../ServerIdentity': { Manager: { GetIdentityToken: () => 'server-identity-token' } },
    // Stubbed for the usual reason: unstubbed, SettingsManager pulls in ../DB and
    // opens a live sqlite connection at module load: green locally, broken on CI.
    '../SettingsManager': {
      Manager: {
        GetValue: async (Key) => {
          settingsReads.push(Key);
          if (settings.__throws) throw new Error('settings unavailable');
          return settings[Key];
        },
      },
    },
  };

  const { Manager } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'Bonjour', 'index.js'),
    mocks
  );
  // What each running announcement says: the options it was made from, the card
  // it goes out on, and the addresses it names.
  const announced = () =>
    instances
      .filter((i) => i.registered.length && !i.destroyed)
      .map((i) => ({
        opts: i.registered.find((r) => r.type === 'SRV').options,
        on: i.options.interface,
        names: i.registered.filter((r) => r.type === 'A').map((r) => r.data),
        sent: i.sent,
      }));
  return { Manager, announced, instances, browsers, settingsReads, logs, network };
}

test('Bonjour.Init publishes a service with hostname and port', async () => {
  const { Manager, announced } = loadBonjour();
  await Manager.Init();
  const service = announced()[0];
  assert.match(service.opts.name, /TestHost/);
  assert.equal(service.opts.port, 1234);
  assert.equal(service.opts.type, 'showtrak');
  assert.equal(service.opts.txt.ServerIdentity, 'server-identity-token');
  assert.equal(service.sent, 1);
});

test('each network card gets an announcement of its own, naming only its own address', async () => {
  // A client goes to the first address in the answer it hears. One answer listing
  // every card can send it to a network it is not on, and leaves through one card.
  const { Manager, announced } = loadBonjour(
    {},
    { cards: [Card('eth0', '192.168.77.10'), Card('eth1', '10.77.0.10')] }
  );
  await Manager.Init();
  assert.deepEqual(
    announced().map(({ on, names, sent }) => ({ on, names, sent })),
    [
      { on: '192.168.77.10', names: ['192.168.77.10'], sent: 1 },
      { on: '10.77.0.10', names: ['10.77.0.10'], sent: 1 },
    ]
  );
});

test('the announcement follows a changed address, and leaves the other cards alone', async () => {
  const { Manager, announced, instances, network } = loadBonjour(
    {},
    { cards: [Card('eth0', '10.0.0.10'), Card('eth1', '10.77.0.10')] }
  );
  await Manager.Init();
  network.cards = [Card('eth0', '10.0.0.11'), Card('eth1', '10.77.0.10')];
  network.listener();
  assert.deepEqual(
    announced().map(({ on, names }) => [on, ...names]),
    [
      ['10.77.0.10', '10.77.0.10'],
      ['10.0.0.11', '10.0.0.11'],
    ]
  );
  assert.equal(instances.length, 3, 'the unchanged card was announced once');

  // Every card gone: still there for a Client on this machine.
  network.cards = [];
  network.listener();
  assert.deepEqual(
    announced().map(({ on }) => on),
    ['127.0.0.1']
  );
});

test('the log says "announced" only when the announcement went out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Manager, logs, network } = loadBonjour();
  network.sendError = Object.assign(new Error('send ENETUNREACH'), { code: 'ENETUNREACH' });
  await Manager.Init();
  assert.equal(logs.filter((l) => l.includes('announced on')).length, 0);
  assert.ok(logs.some((l) => l.startsWith('warn') && l.includes('ENETUNREACH')));

  network.sendError = null;
  t.mock.timers.tick(3000);
  assert.deepEqual(
    logs.filter((l) => l.includes('announced on')),
    ['log Bonjour service announced on eth0 (10.0.0.10)']
  );
});

test('Bonjour.Find starts a browser for showtrak services', () => {
  const { Manager, browsers } = loadBonjour();
  Manager.Find();
  assert.ok(browsers.some((b) => b.started === true));
});

test('Bonjour.OnFind registers a callback for discovered services', () => {
  const { Manager, browsers } = loadBonjour();
  const seen = [];
  Manager.OnFind((service) => seen.push(service));
  const browser = browsers[browsers.length - 1];
  assert.equal(typeof browser.handlers.up, 'function');
  browser.handlers.up({ host: 'peer', port: 9000 });
  assert.deepEqual(seen, [{ host: 'peer', port: 9000 }]);
});

// --- ShowTrak Remote discovery hints -----------------------------------------
//
// These let the app's server list say "PIN required", or grey out a server that
// will refuse the connection anyway, WITHOUT anyone having to tap it first. They
// are advisory only; mDNS is unauthenticated and trivially spoofed, so the
// handshake re-reads every one of these and remains the authority.

test('Init advertises the discovery hints Remote reads', async () => {
  const { Manager, announced } = loadBonjour({
    SDK_API_ENABLED: 1,
    SDK_ALLOW_REMOTE_PAIRING: 1,
    WEBUI_PASSWORD_PROTECTION_ENABLED: 1,
    WEBUI_PASSWORD: '1234',
  });
  await Manager.Init();

  const { txt } = announced()[0].opts;
  assert.equal(txt.Name, 'TestHost');
  assert.equal(txt.SdkEnabled, '1');
  assert.equal(txt.Pairing, '1');
  assert.equal(txt.PinRequired, '1');
});

test('protection with a blank passcode is not advertised as requiring a PIN', async () => {
  // The handshake applies exactly this rule. Advertising otherwise would make the
  // app prompt for a PIN the server never checks.
  const Loaded = loadBonjour({
    WEBUI_PASSWORD_PROTECTION_ENABLED: 1,
    WEBUI_PASSWORD: '   ',
  });
  await Loaded.Manager.Init();

  assert.equal(Loaded.announced()[0].opts.txt.PinRequired, '0');
});

test('an unset hint defaults to the same value the handshake defaults to', async () => {
  // A server upgraded from a build with no such setting must not advertise
  // itself as disabled and get greyed out in every discovery list.
  const Loaded = loadBonjour({});
  await Loaded.Manager.Init();

  assert.equal(Loaded.announced()[0].opts.txt.SdkEnabled, '1');
  assert.equal(Loaded.announced()[0].opts.txt.Pairing, '1');
});

test('a settings failure still publishes the service, minus the hints', async () => {
  // Losing the hints degrades the list to "tap and find out", which is what an
  // older server does anyway. Not advertising at all would make the server
  // invisible.
  const Loaded = loadBonjour({ __throws: true });
  await Loaded.Manager.Init();

  const { txt } = Loaded.announced()[0].opts;
  assert.equal(txt.ServerIdentity, 'server-identity-token');
  assert.equal(txt.SdkEnabled, undefined);
});
