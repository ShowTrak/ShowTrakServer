// Stand-ins for booting the Server Manager (dist/Modules/Server/index.js) far
// enough to reach its HTTP API routes, shared by the two route tests in
// test/server-manager.test.js: the HTTP server, Socket.IO and an Express app
// that records the routes the Server registers, plus the config, paths and
// namespaces every such boot touches.
const { loggerStub } = require('./server-module-harness');

/** The routes an Express stand-in records: paths per verb, and each handler. */
function recordedRoutes() {
  return { getRoutes: [], postRoutes: [], getHandlers: {}, postHandlers: {}, uses: [] };
}

/** An Express stand-in that records every GET/POST route and middleware into `routes`. */
function recordingExpress(routes) {
  const { getRoutes, postRoutes, getHandlers, postHandlers, uses } = routes;
  return Object.assign(
    () => {
      const app = () => {};
      app.use = (...args) => void uses.push(args);
      app.get = (routePath, handler) => {
        getRoutes.push(routePath);
        if (typeof handler === 'function') getHandlers[routePath] = handler;
      };
      app.post = (routePath, handler) => {
        postRoutes.push(routePath);
        if (typeof handler === 'function') postHandlers[routePath] = handler;
      };
      return app;
    },
    { static: () => () => {} }
  );
}

/**
 * The stubs both route tests boot the Server with, around their own managers:
 * Socket.IO answers with `io`, and Express records into `routes`.
 */
function serverBootMocks({ io, routes }) {
  return {
    '../VariableManager': {
      Manager: {
        GetPayload: async () => ({ Environment: {}, Exported: [] }),
        GetEnvironment: async () => ({}),
      },
    },
    '../Logger': loggerStub,
    // The Express app is built on the first HTTP request; send one at once so
    // its routes are registered for the assertions below.
    http: {
      createServer: () => ({
        on: (event, listener) => event === 'request' && listener({}, {}),
        listen: (_p, cb) => cb && cb(),
      }),
    },
    'socket.io': {
      Server: class {
        constructor() {
          return io;
        }
      },
    },
    express: recordingExpress(routes),
    '../Config': { Config: { Application: { Port: 0, Version: '1.0' } } },
    '../AppData': {
      Manager: {
        GetScriptsDirectory: () => '/tmp/scripts',
        GetStorageDirectory: () => '/tmp',
      },
    },
    '../UpdateManager': { Manager: { RegisterRoutes: () => {} } },
    '../FreeKioskManager': { Manager: { GetAll: async () => [null, []] } },
    '../Utils': { ...require('../dist/Modules/Utils'), Wait: async () => {} },
    './client-namespace': { SetupClientNamespace: () => {} },
    './webui-namespace': { SetupWebUiNamespace: () => {} },
  };
}

module.exports = { recordedRoutes, serverBootMocks };
