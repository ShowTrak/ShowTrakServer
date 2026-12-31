// Saving a form as it is edited, for the view modal's editors (../client-info-edit,
// ../dummy-info-edit, ../freekiosk-info-edit, ../monitor-info-edit).
//
// An editor calls Commit() when a control is done being edited: its `change`
// event, which a text box fires on Enter or when it is left, a dropdown when
// something is picked and a slider when it is let go. Never while typing: half a
// slug would be a live API / OSC address.
//
// Each commit sends only what changed since the commit before it, one after
// another. Once the last one has settled, the saved values are read back into
// the form, so it shows what the server made of them (a tidied slug), and what it
// had before where a save was refused. A box that is being typed in by then is
// left alone.
//
// Knows nothing of the DOM: the editor reads and writes its own controls.
import { SameValue } from './changed-fields';

/** The form's controls by name, as they hold their values. */
export type FormValues = Record<string, string>;

export interface AutosaveAdapter {
  /** False once the form shows something else: nothing is written to it. */
  IsMounted(): boolean;
  IsEditing(): boolean;
  Read(): FormValues;
  Write(Values: FormValues): void;
  /** The payload that turns Before into After (empty: nothing to send), or why
   *  it cannot be saved. */
  Changes(
    Before: FormValues,
    After: FormValues
  ): { Payload: Record<string, unknown>; Error?: null } | { Payload: null; Error: string };
  /** Resolves to the reason it was refused, or null. */
  Send(Payload: Record<string, unknown>): Promise<string | null>;
  /** The values as saved, read afresh; null when they cannot be. */
  Reload(): Promise<FormValues | null>;
  /** Fill the whole form again: it stopped being edited while a save ran. */
  Refill(): void;
  ReportError(Message: string): void;
}

export interface AutosaveForm {
  /** The form was just filled: what it holds now is what is saved. */
  Reset(): void;
  /** Save what changed. Resolves once every save so far has settled. */
  Commit(): Promise<void>;
  /** Queue a save of something outside the form's controls, in the same order. */
  Queue(Save: () => Promise<string | null>): Promise<void>;
  /** Saved values changed elsewhere: update the boxes not being edited. Not while
   *  IsBusy(); the save in progress reads everything back itself. */
  Sync(Saved: FormValues): void;
  IsBusy(): boolean;
  Settled(): Promise<void>;
}

/** The names whose value differs. One that Before does not have is no change. */
function ChangedNames(Before: FormValues, After: FormValues): string[] {
  return Object.keys(After).filter((Name) => Name in Before && Before[Name] !== After[Name]);
}

function Pick(Values: FormValues, Names: readonly string[]): FormValues {
  return Object.fromEntries(Names.map((Name) => [Name, Values[Name]!]));
}

export function CreateAutosaveForm(
  Form: AutosaveAdapter,
  DescribeFailure: (Err: unknown) => string
): AutosaveForm {
  let Baseline: FormValues = {};
  // What the form held at the last commit, until every save has settled.
  let Committed: FormValues | null = null;
  let Waiting = 0;
  let Running = 0;
  let Chain: Promise<void> = Promise.resolve();

  function Sync(Saved: FormValues): void {
    const Current = Form.Read();
    const Reference = Committed ?? Baseline;
    const Untouched = Object.keys(Saved).filter(
      (Name) =>
        Name in Current && (!(Name in Reference) || SameValue(Current[Name], Reference[Name]))
    );
    const Stale = Untouched.filter((Name) => Current[Name] !== Saved[Name]);
    if (Stale.length) Form.Write(Pick(Saved, Stale));
    // Read back rather than assumed: a dropdown may not offer the saved value,
    // and that must not look like an edit.
    const Shown = Form.Read();
    Baseline = { ...Reference, ...Saved, ...Pick(Shown, Untouched) };
    Committed = null;
  }

  async function Settle(): Promise<void> {
    if (Waiting || !Form.IsMounted()) return;
    const Saved = await Form.Reload();
    if (!Saved || Waiting || !Form.IsMounted()) return;
    if (Form.IsEditing()) Sync(Saved);
    else Form.Refill();
  }

  function Queue(Save: () => Promise<string | null>): Promise<void> {
    Waiting++;
    Running++;
    const Attempt = async () => {
      let Refused: string | null;
      try {
        Refused = await Save();
      } catch (Err) {
        Refused = DescribeFailure(Err);
      }
      Waiting--;
      if (Refused) Form.ReportError(Refused);
      try {
        await Settle();
      } catch (Err) {
        Form.ReportError(DescribeFailure(Err));
      } finally {
        Running--;
      }
    };
    Chain = Chain.then(Attempt);
    return Chain;
  }

  return {
    Reset() {
      Baseline = Form.Read();
      Committed = null;
    },
    Commit() {
      if (!Form.IsMounted() || !Form.IsEditing()) return Chain;
      const Before = Committed ?? Baseline;
      const After = Form.Read();
      const Changed = ChangedNames(Before, After);
      if (!Changed.length) return Chain;
      const { Payload, Error } = Form.Changes(Before, After);
      if (!Payload) {
        Form.ReportError(Error);
        Form.Write(Pick(Before, Changed));
        return Chain;
      }
      Committed = After;
      return Queue(async () => (Object.keys(Payload).length ? Form.Send(Payload) : null));
    },
    Queue,
    Sync,
    IsBusy: () => Running > 0,
    Settled: () => Chain,
  };
}
