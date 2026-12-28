// The list options of the HTTP read API against a request that asks for far too much:
// the API needs no login, and what it does with one request holds up the whole server.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');

const SERVER = path.join(__dirname, '..', 'dist', 'Modules', 'Server');
const Query = require(path.join(SERVER, 'http-read-api-query.js'));

const Names = (Count) => Array.from({ length: Count }, (_, i) => `f${i}`).join(',');
const Options = (query) => Query.ReadListOptions(Query.ReadQuery({ query }));
const Refused = (Code, Message) => (Err) => {
  assert.equal(Err.HttpStatus, 400);
  assert.equal(Err.Code, Code);
  assert.equal(Err.message, Message);
  return true;
};

test('a Sort list takes 8 fields and is refused beyond that, however it is written', () => {
  assert.equal(Options({ Sort: Names(8) }).Sort.length, 8);
  const TooMany = Refused('INVALID_QUERY_SORT', 'Sort takes at most 8 fields');
  assert.throws(() => Options({ Sort: Names(9) }), TooMany);
  assert.throws(() => Options({ Sort: Array(9).fill('x') }), TooMany);
  assert.throws(() => Options({ Sort: Names(5), sort: Names(4) }), TooMany);
});

test('a Fields list takes 100 names, more than any row has, and is refused beyond that', () => {
  assert.equal(Options({ Fields: Names(100) }).Fields.length, 100);
  assert.throws(
    () => Options({ Fields: Names(101) }),
    Refused('INVALID_QUERY_FIELDS', 'Fields takes at most 100 fields')
  );
});

test('sorting looks each field up once per row', () => {
  let Reads = 0;
  const Rows = Array.from({ length: 200 }, (_, i) => ({
    get Rank() {
      Reads += 1;
      return (i * 37) % 200;
    },
  }));
  const { Data } = Query.Paginate(Rows, Options({ Sort: 'Rank' }));
  assert.equal(Reads, 200);
  assert.deepEqual(
    Data.map((Row) => Row.Rank),
    Array.from({ length: 200 }, (_, i) => i)
  );
});

test('several sort fields, directions, missing values and ties order the rows as before', () => {
  const Rows = [
    { ID: 1, Name: 'b', Timer: { Start: 5 } },
    { ID: 2, Name: 'A', Timer: { Start: 5 } },
    { ID: 3, Name: null, Timer: { Start: 9 } },
    { ID: 4, Name: 'a', Timer: { Start: 7 } },
    { ID: 5, Name: 'item 10' },
    { ID: 6, Name: 'item 9' },
  ];
  const Order = (query) => Query.Paginate(Rows, Options(query)).Data.map((Row) => Row.ID);
  assert.deepEqual(Order({ Sort: 'name' }), [2, 4, 1, 6, 5, 3]);
  assert.deepEqual(Order({ Sort: 'name,-timer.start' }), [4, 2, 1, 6, 5, 3]);
  assert.deepEqual(Order({ Sort: '-Name' }), [5, 6, 1, 2, 4, 3]);
  assert.deepEqual(Order({ Sort: 'Timer.Start,-ID' }), [2, 1, 4, 3, 6, 5]);
  assert.deepEqual(Order({}), [1, 2, 3, 4, 5, 6]);
});

test('a tag named many times is resolved once for each client', async () => {
  let Resolved = 0;
  const Tag = {
    TagID: 1,
    Slug: 'foh',
    get Scope() {
      Resolved += 1;
      return { Workspace: false, Groups: [], Clients: ['r1'], Tags: [] };
    },
  };
  const Clients = [{ UUID: 'r1' }, { UUID: 'r2' }];
  const Empty = { Manager: { GetAll: async () => [null, []] } };
  const { ClientsListHandler } = loadWithMocks(path.join(SERVER, 'http-read-api-clients.js'), {
    '../ClientManager': { Manager: { GetAll: async () => [null, Clients] } },
    '../MonitoringTargetManager': { Manager: { GetAllRedacted: async () => [null, []] } },
    '../DummyClientManager': Empty,
    '../FreeKioskManager': Empty,
    '../GroupManager': Empty,
    '../TagManager': { Manager: { GetAllViews: async () => [Tag] } },
    '../../main/handler-registry': { GetHandler: () => null },
  });
  let Reply = null;
  const res = { locals: {}, json: (Body) => (Reply = Body) };
  await ClientsListHandler({ query: { Tag: Array(500).fill('foh,1').join(',') } }, res);
  assert.deepEqual(
    Reply.Response.Data.map((E) => E.UUID),
    ['r1']
  );
  assert.equal(Resolved, Clients.length);
});
