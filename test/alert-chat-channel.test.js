// Alerts for one chat channel: combined into few messages, and sent again when the
// service asks to wait.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { loadWithMocks } = require('../test-support/load-with-mocks');
const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const quiet = () => {
  const L = new Proxy({}, { get: (_t, k) => (k === 'child' ? () => L : () => {}) });
  return { CreateLogger: () => L };
};

// The real module, with a shorter wait.
const Chat = require(dist('AlertActions', '_chat-channel.js'));
Chat.Timing.WindowMs = 60;

// `answer(count)` gives [status, headers, body] for the count-th message.
async function service(t, answer = () => [204, {}, '']) {
  const messages = [];
  const Server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      messages.push({ At: Date.now(), Url: req.url, Body: JSON.parse(body) });
      const [Status, Headers, Text] = answer(messages.length);
      res.writeHead(Status, Headers);
      res.end(Text);
    });
  });
  await new Promise((r) => Server.listen(0, '127.0.0.1', r));
  t.after(() => {
    Server.closeAllConnections();
    Server.close();
  });
  const { Manager } = loadWithMocks(dist('AlertActions', 'index.js'), {
    '../Logger': quiet(),
    './_chat-channel': Chat,
    '../Broadcast': { Manager: { emit: () => {} } },
    '../AudioAssetManager': { Manager: {} },
  });
  const send = (Type, Name, { Mode = 'embed', Route = '/a', Description = `${Name} down` } = {}) =>
    Manager.Execute(
      {
        Type,
        Settings: { WebhookURL: `http://127.0.0.1:${Server.address().port}${Route}`, Mode },
      },
      { TriggerType: 'CLIENT_OFFLINE', EntityName: Name, Severity: 'critical', Description }
    );
  return { messages, send };
}
const names = (n) => Array.from({ length: n }, (_, i) => `PC${i + 1}`);

test('thirty alerts at once go to Discord as three messages, none lost', async (t) => {
  const { messages, send } = await service(t);
  const Results = await Promise.all(names(30).map((Name) => send('discord-webhook', Name)));
  assert.ok(Results.every((R) => R.Success));
  assert.deepEqual(
    messages.map((M) => M.Body.embeds.length),
    [10, 10, 10]
  );
  assert.deepEqual(
    messages.flatMap((M) => M.Body.embeds.map((E) => E.title)),
    names(30).map((Name) => `${Name} down`)
  );
});

test('each service combines in its own shape', async (t) => {
  const { messages, send } = await service(t);
  const Pair = (Type, Mode) => {
    const Route = `/${Type}-${Mode}`;
    return ['PC1', 'PC2'].map((Name) => send(Type, Name, { Mode, Route }));
  };
  await Promise.all([
    ...Pair('discord-webhook', 'text'),
    ...Pair('slack-webhook', 'embed'),
    ...Pair('slack-webhook', 'text'),
    ...Pair('teams-webhook', 'embed'),
  ]);
  assert.equal(messages.length, 4);
  const Body = (Url) => messages.find((M) => M.Url === Url).Body;
  assert.match(Body('/discord-webhook-text').content, /PC1.*\n.*PC2/);
  assert.match(Body('/slack-webhook-text').text, /PC1.*\n.*PC2/);
  assert.equal(Body('/slack-webhook-embed').attachments.length, 2);
  const Card = Body('/teams-webhook-embed').attachments[0].content.body;
  assert.equal(Card.length, 6);
  assert.deepEqual(
    Card.map((E) => E.separator),
    [undefined, undefined, undefined, true, undefined, undefined]
  );
});

test('other channels keep their own messages', async (t) => {
  const { messages, send } = await service(t);
  await Promise.all([
    send('slack-webhook', 'PC1', { Route: '/a' }),
    send('slack-webhook', 'PC2', { Route: '/b' }),
  ]);
  assert.deepEqual(messages.map((M) => M.Url).sort(), ['/a', '/b']);
});

test('long texts are cut and spread over messages the service accepts', async (t) => {
  const { messages, send } = await service(t);
  const Description = 'x'.repeat(5000);
  await Promise.all(names(5).map((N) => send('discord-webhook', N, { Description })));
  await Promise.all(names(5).map((N) => send('discord-webhook', N.repeat(300), { Mode: 'text' })));
  const Embeds = messages.flatMap((M) => M.Body.embeds || []);
  assert.equal(Embeds.length, 5);
  assert.ok(Embeds.every((E) => E.title.length === 256));
  const Texts = messages.map((M) => M.Body.content).filter(Boolean);
  assert.ok(Texts.length > 1 && Texts.every((Text) => Text.length <= 2000));
});

test('a refused message is sent again after the time the service asks for', async (t) => {
  const { messages, send } = await service(t, (Count) =>
    Count === 1
      ? [429, {}, JSON.stringify({ retry_after: 0.3 })]
      : Count === 2
        ? [429, { 'Retry-After': '1' }, 'slow down']
        : [204, {}, '']
  );
  const Result = await send('discord-webhook', 'PC1');
  assert.equal(Result.Success, true);
  assert.equal(messages.length, 3);
  assert.ok(messages[1].At - messages[0].At >= 290);
  assert.ok(messages[2].At - messages[1].At >= 990);
  assert.deepEqual(messages[2].Body, messages[0].Body);
});

test('a service that keeps refusing is given up on, and says so', async (t) => {
  const { messages, send } = await service(t, () => [429, { 'Retry-After': '0' }, '']);
  const Result = await send('slack-webhook', 'PC1');
  assert.equal(Result.Success, false);
  assert.match(Result.Error, /too many messages/);
  assert.equal(messages.length, 4);
});

test('a service that asks for an hour is not waited for', async (t) => {
  const { messages, send } = await service(t, () => [429, { 'Retry-After': '3600' }, '']);
  assert.equal((await send('slack-webhook', 'PC1')).Success, false);
  assert.equal(messages.length, 1);
});

test('Telegram alerts are joined within its length, and its wait is read', async () => {
  const Texts = [];
  const { Execute } = loadWithMocks(dist('AlertActions', 'telegram-bot.js'), {
    './_chat-channel': Chat,
    './_http-shared': {
      requestJson: async ({ Body }) => {
        Texts.push(Body.text);
        return Texts.length === 1
          ? { Success: false, StatusCode: 429, BodyText: '{"parameters":{"retry_after":0.1}}' }
          : { Success: true, StatusCode: 200, BodyText: '' };
      },
    },
  });
  const L = quiet().CreateLogger();
  const Settings = { BotToken: '1:a', ChatID: '5' };
  const Results = await Promise.all(
    names(25).map((EntityName) => Execute({ Settings }, { EntityName, Description: 'down' }, L))
  );
  assert.ok(Results.every((R) => R.Success));
  assert.equal(Texts[0], Texts[1]);
  assert.ok(Texts.length > 2 && Texts.length < 8, `${Texts.length} messages`);
  assert.ok(Texts.every((Text) => Text.length <= 4096));
  assert.equal(
    Texts.slice(1)
      .join('\n')
      .match(/<b>UUID/g).length,
    25
  );
});
