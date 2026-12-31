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

test('a refused value goes back to the saved one, and does not hold up the next save', async () => {
  for (const [Slug, Message] of [
    ['taken', 'in use'],
    ['throws', 'gone'],
  ]) {
    const H = Harness({ Name: 'A', Slug: 'a' });
    H.Form.Slug = Slug;
    await H.Autosave.Commit();
    assert.deepEqual(H.Errors, [Message]);
    assert.equal(H.Form.Slug, 'a');
    H.Form.Name = 'B';
    await H.Autosave.Commit();
    assert.deepEqual(H.Sent[1], { Name: 'B' });
    assert.equal(H.Errors.length, 1);
  }
});

test('a value that cannot be saved is put back without asking the server', async () => {
  const H = Harness({ Name: 'A', Slug: 'a' });
  H.Form.Name = '';
  await H.Autosave.Commit();
  assert.deepEqual(H.Errors, ['needs a name']);
  assert.deepEqual(H.Sent, []);
  assert.equal(H.Form.Name, 'A');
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
  assert.deepEqual(H.Errors, ['in use']);
  assert.deepEqual(H.Form, { Name: 'B', Slug: 'a' });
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
  assert.deepEqual(H.Sent, [{ Name: 'Typing', New: 'value' }]);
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
