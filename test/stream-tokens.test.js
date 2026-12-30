const test = require('node:test');
const assert = require('node:assert/strict');

// The one-time tokens a client's picture source connects with.

const {
  CreateTokenStore,
  TOKEN_LIFETIME_MS,
} = require('../dist/Modules/SecureTransport/stream-tokens');

test('a token is long, new every time, and for the session it was made for', () => {
  const Store = CreateTokenStore();
  const One = Store.Issue('r1');
  const Two = Store.Issue('r2');
  assert.match(One, /^[0-9a-f]{64}$/);
  assert.notEqual(One, Two);
  assert.equal(Store.Claim(Two), 'r2');
  assert.equal(Store.Claim(One), 'r1');
});

test('a token is good once', () => {
  const Store = CreateTokenStore();
  const Token = Store.Issue('r1');
  assert.equal(Store.Claim(Token), 'r1');
  assert.equal(Store.Claim(Token), null);
});

test('a token is good for a short while', () => {
  let Now = 1000;
  const Store = CreateTokenStore(() => Now);
  const Late = Store.Issue('r1');
  Now += TOKEN_LIFETIME_MS;
  assert.equal(Store.Claim(Late), null);
  const InTime = Store.Issue('r1');
  Now += TOKEN_LIFETIME_MS - 1;
  assert.equal(Store.Claim(InTime), 'r1');
});

test('a token is void once its session has gone, or was given another', () => {
  const Store = CreateTokenStore();
  const Old = Store.Issue('r1');
  const New = Store.Issue('r1');
  assert.equal(Store.Claim(Old), null);
  assert.equal(Store.Claim(New), 'r1');
  const Revoked = Store.Issue('r2');
  Store.Revoke('r2');
  assert.equal(Store.Claim(Revoked), null);
  const Cleared = Store.Issue('r3');
  Store.Clear();
  assert.equal(Store.Claim(Cleared), null);
});

test('anything else is no token, and spends none', () => {
  const Store = CreateTokenStore();
  const Token = Store.Issue('r1');
  for (const Bad of [
    '',
    null,
    undefined,
    7,
    [Token],
    { toString: () => Token },
    Token.toUpperCase(),
    `${Token}0`,
    ` ${Token}`,
    Token.slice(1),
    '0'.repeat(64),
  ]) {
    assert.equal(Store.Claim(Bad), null);
  }
  assert.equal(Store.Claim(Token), 'r1');
});
