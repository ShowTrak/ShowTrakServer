const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/UI/js/app/lib/autosave-form.ts: what the view modal's editors send as
// a form is edited, and what the form shows once a save has settled.
//
// Loaded from dist-test/ (see test/renderer-utils.test.js for why).
const { CreateAutosaveForm } = require('../dist-test/UI/js/app/lib/autosave-form.js');

// A form of plain values over a "server" that tidies slugs and refuses taken ones.
function Harness(Saved) {
  const H = {
    Form: { ...Saved },
    Saved: { ...Saved },
    Sent: [],
    Errors: [],
    // What is shown on each box.
    Shown: {},
    Refills: 0,
    Mounted: true,
    Editing: true,
    // Resolves each Send; replaced by a test that needs one to wait.
    Gate: () => Promise.resolve(),
  };
  H.Autosave = CreateAutosaveForm(
    {
      IsMounted: () => H.Mounted,
      IsEditing: () => H.Editing,
      Read: () => ({ ...H.Form }),
      Write: (Values) => Object.assign(H.Form, Values),
      Changes(Before, After) {
        if (!After.Name) return { Payload: null, Error: 'needs a name' };
        const Payload = {};
        for (const Key of Object.keys(After)) {
          if (After[Key] !== Before[Key]) Payload[Key] = After[Key];
        }
        return { Payload };
      },
      async Send(Payload) {
        H.Sent.push(Payload);
        await H.Gate();
        if (Payload.Slug === 'taken') return 'in use';
        if (Payload.Slug === 'throws') throw new Error('gone');
        Object.assign(H.Saved, Payload);
        if (Payload.Slug) H.Saved.Slug = Payload.Slug.toLowerCase();
        return null;
      },
      Reload: async () => ({ ...H.Saved }),
      Refill() {
        H.Refills++;
        H.Form = { ...H.Saved };
        H.Autosave.Reset();
      },
      ShowError(Name, Message) {
        if (Message === null) delete H.Shown[Name];
        else H.Shown[Name] = Message;
        return true;
      },
      ClearErrors: () => (H.Shown = {}),
      ReportError: (Message) => H.Errors.push(Message),
    },
    (Err) => Err.message
  );
  H.Autosave.Reset();
  return H;
}

function Gated(H) {
  const Open = [];
  H.Gate = () => new Promise((Resolve) => Open.push(Resolve));
  return () => Open.shift()();
}

const Turn = () => new Promise((Resolve) => setImmediate(Resolve));

test('a commit sends only what changed, and nothing when nothing did', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  await H.Autosave.Commit();
  H.Form.Name = 'B';
  await H.Autosave.Commit();
  await H.Autosave.Commit();
  assert.deepEqual(H.Sent, [{ Name: 'B' }]);
  assert.deepEqual(H.Errors, []);
});

test('the form shows what the server made of a value, which is no new edit', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  H.Form.Slug = 'FOH';
  await H.Autosave.Commit();
  assert.equal(H.Form.Slug, 'foh');
  await H.Autosave.Commit();
  assert.equal(H.Sent.length, 1);
});

test('a refused value stays with the reason on it, and holds up no other field', async () => {
  for (const [Slug, Message] of [
    ['taken', 'in use'],
    ['throws', 'gone'],
  ]) {
    const H = Harness({ Name: 'A', Slug: 'a' });
    H.Form.Slug = Slug;
    await H.Autosave.Commit();
    assert.deepEqual(H.Shown, { Slug: Message });
    assert.equal(H.Form.Slug, Slug);
    assert.equal(H.Saved.Slug, 'a');
    H.Form.Name = 'B';
    await H.Autosave.Commit();
    assert.deepEqual(H.Sent.slice(1), [{ Name: 'B' }]);
    assert.deepEqual(H.Shown, { Slug: Message });
    assert.deepEqual(H.Errors, []);
  }
});

test('fixing a refused value takes the reason away, and so does putting it back', async () => {
  for (const [Slug, Sent] of [
    ['free', 2],
    ['a', 1],
  ]) {
    const H = Harness({ Name: 'A', Slug: 'a' });
    H.Form.Slug = 'taken';
    await H.Autosave.Commit();
    H.Form.Slug = Slug;
    await H.Autosave.Commit();
    assert.deepEqual(H.Shown, {});
    assert.equal(H.Sent.length, Sent);
    assert.equal(H.Saved.Slug, Slug);
  }
});

test('the reason shows only while the box holds the refused value', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  H.Form.Slug = 'taken';
  await H.Autosave.Commit();
  H.Form.Slug = 'take';
  H.Autosave.Typed();
  assert.deepEqual(H.Shown, {});
  // Typed back: leaving the box is no change to the browser, so nothing else would.
  H.Form.Slug = 'taken';
  H.Autosave.Typed();
  assert.deepEqual(H.Shown, { Slug: 'in use' });
});

test('a refused value is sent again only when asked to', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  H.Form.Slug = 'throws';
  await H.Autosave.Commit();
  await H.Autosave.Commit();
  assert.equal(H.Sent.length, 1);
  await H.Autosave.Retry();
  assert.equal(H.Sent.length, 2);
  assert.deepEqual(H.Shown, { Slug: 'gone' });
});

test('a value that cannot be saved says so without asking the server', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  H.Form.Name = '';
  H.Form.Slug = 'b';
  await H.Autosave.Commit();
  assert.deepEqual(H.Shown, { Name: 'needs a name' });
  // The other field changed with it is saved all the same.
  assert.deepEqual(H.Sent, [{ Slug: 'b' }]);
  assert.equal(H.Saved.Name, 'A');
});

test('a refusal is an alert once its box is gone, and a known one is not repeated', async () => {
  for (const Close of [(H) => (H.Mounted = false), (H) => (H.Editing = false)]) {
    const H = Harness({ Name: 'A', Slug: 'a' });
    H.Form.Slug = 'taken';
    const Done = H.Autosave.Leave();
    Close(H);
    await Done;
    assert.deepEqual([H.Errors, H.Shown], [['in use'], {}]);
  }
  const Empty = Harness({ Name: 'A', Slug: 'a' });
  Empty.Form.Name = '';
  await Empty.Autosave.Leave();
  assert.deepEqual([Empty.Errors, Empty.Shown], [['needs a name'], {}]);

  const Known = Harness({ Name: 'A', Slug: 'a' });
  Known.Form.Slug = 'taken';
  await Known.Autosave.Commit();
  await Known.Autosave.Leave();
  assert.deepEqual([Known.Errors, Known.Shown, Known.Sent.length], [[], {}, 1]);
});

test('a save that settles leaves the box being typed in alone', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  const Release = Gated(H);
  H.Form.Slug = 'FOH';
  const Done = H.Autosave.Commit();
  await Turn();
  H.Form.Name = 'Half a na';
  Release();
  await Done;
  assert.deepEqual(H.Form, { Name: 'Half a na', Slug: 'foh' });
  // Finishing it still counts as an edit.
  H.Form.Name = 'Half a name';
  const Next = H.Autosave.Commit();
  await Turn();
  Release();
  await Next;
  assert.deepEqual(H.Sent[1], { Name: 'Half a name' });
});

test('edits made while a save runs follow it in order, each sent once', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  const Release = Gated(H);
  H.Form.Slug = 'taken';
  void H.Autosave.Commit();
  await Turn();
  H.Form.Name = 'B';
  const Done = H.Autosave.Commit();
  await Turn();
  assert.equal(H.Sent.length, 1);
  assert.equal(H.Autosave.IsBusy(), true);
  Release();
  await Turn();
  Release();
  await Done;
  assert.deepEqual(H.Sent, [{ Slug: 'taken' }, { Name: 'B' }]);
  assert.deepEqual(H.Shown, { Slug: 'in use' });
  assert.deepEqual(H.Form, { Name: 'B', Slug: 'taken' });
  assert.equal(H.Autosave.IsBusy(), false);
});

test('changing a value back while its save runs saves the old value again', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  const Release = Gated(H);
  H.Form.Name = 'B';
  void H.Autosave.Commit();
  await Turn();
  H.Form.Name = 'A';
  const Done = H.Autosave.Commit();
  Release();
  await Turn();
  Release();
  await Done;
  assert.deepEqual(H.Sent, [{ Name: 'B' }, { Name: 'A' }]);
  assert.equal(H.Saved.Name, 'A');
  assert.equal(H.Form.Name, 'A');
});

test('closing the form still saves, and nothing is written to what it shows next', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  H.Form.Slug = 'FOH';
  const Done = H.Autosave.Commit();
  H.Mounted = false;
  H.Form = { Name: 'Another client', Slug: 'other' };
  await Done;
  assert.equal(H.Saved.Slug, 'foh');
  assert.deepEqual(H.Form, { Name: 'Another client', Slug: 'other' });
});

test('leaving Edit mode during a save fills the read-only view once it settled', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  H.Form.Slug = 'FOH';
  const Done = H.Autosave.Commit();
  H.Editing = false;
  await Done;
  assert.equal(H.Refills, 1);
  assert.equal(H.Form.Slug, 'foh');
  H.Form.Slug = 'x';
  await H.Autosave.Commit();
  assert.equal(H.Sent.length, 1);
});

test('a change made elsewhere reaches every box but the one being edited', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  H.Form.Name = 'Typing';
  // `New` appeared in the form with this change (a variable just defined).
  H.Form.New = '';
  H.Autosave.Sync({ Name: 'Z', Slug: 'z', New: '' });
  assert.deepEqual(H.Form, { Name: 'Typing', Slug: 'z', New: '' });
  H.Form.New = 'value';
  await H.Autosave.Commit();
  assert.deepEqual(H.Sent, [{ Name: 'Typing' }, { New: 'value' }]);
});

test('a dropdown that does not offer the saved value is not an edit', async () => {
  const H = Harness({ Name: 'A', Script: 'Boot' });
  // As a <select>: anything but its options reads back as none.
  let Script = 'Boot';
  Object.defineProperty(H.Form, 'Script', {
    enumerable: true,
    get: () => Script,
    set(Value) {
      Script = Value === 'Boot' ? Value : '';
    },
  });
  H.Autosave.Sync({ Name: 'A', Script: 'Deleted' });
  assert.equal(H.Form.Script, '');
  await H.Autosave.Commit();
  assert.deepEqual(H.Sent, []);
});

test('another save queued with the form keeps its place, and its refusal is reported', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  const Order = [];
  H.Gate = async () => Order.push('fields');
  H.Form.Name = 'B';
  void H.Autosave.Commit();
  await H.Autosave.Queue(async () => {
    Order.push('checks');
    return 'refused';
  });
  assert.deepEqual(Order, ['fields', 'checks']);
  assert.deepEqual(H.Errors, ['refused']);
});
