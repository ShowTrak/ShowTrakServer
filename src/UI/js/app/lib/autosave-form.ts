// Saving a form as it is edited, for the view modal's editors (../client-info-edit,
// ../dummy-info-edit, ../freekiosk-info-edit, ../monitor-info-edit).
//
// An editor calls Commit() when a control is done being edited: its `change`
// event, which a text box fires on Enter or when it is left, a dropdown when
// something is picked and a slider when it is let go. Never while typing: half a
// slug would be a live API / OSC address.
//
// Each commit sends only what changed since the commit before it, one field after
// another. Once the last one has settled, the saved values are read back into
// the form, so it shows what the server made of them (a tidied slug). A box that
// is being typed in by then is left alone.
//
// A value that is refused stays in its box with the reason on it, while what was
// saved before stands. It is not sent again until it is changed, or Enter asks
// for another try, so it never holds up the other fields.
//
// Knows nothing of the DOM: the editor reads and writes its own controls.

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
  /** Put the reason a value was refused on its box, or take it off (null).
   *  False when there is no box that holds the value. */
  ShowError(Name: string, Message: string | null): boolean;
  /** Take it off every box. */
  ClearErrors(): void;
  /** For what cannot be said on a box: it is gone, or was never about one. */
  ReportError(Message: string): void;
}

export interface AutosaveForm {
  /** The form was just filled: what it holds now is what is saved. */
  Reset(): void;
  /** Save what changed. Resolves once every save so far has settled. */
  Commit(): Promise<void>;
  /** As Commit, trying a refused value again too. */
  Retry(): Promise<void>;
  /** Commit, before the form closes or stops being edited. A value refused
   *  earlier is let go. */
  Leave(): Promise<void>;
  /** A box is being typed in: its error shows only while it holds that value. */
  Typed(): void;
  /** Queue a save of something outside the form's controls, in the same order. */
  Queue(Save: () => Promise<string | null>): Promise<void>;
  /** Saved values changed elsewhere: update the boxes not being edited. Not while
   *  IsBusy(); the save in progress reads everything back itself. */
  Sync(Saved: FormValues): void;
  IsBusy(): boolean;
  Settled(): Promise<void>;
}

function Pick(Values: FormValues, Names: readonly string[]): FormValues {
  return Object.fromEntries(Names.map((Name) => [Name, Values[Name]!]));
}

export function CreateAutosaveForm(
  Form: AutosaveAdapter,
  DescribeFailure: (Err: unknown) => string
): AutosaveForm {
  let Baseline: FormValues = {};
  // What was last committed, until every save has settled.
  let Committed: FormValues | null = null;
  let Refusals: Record<string, { Value: string; Message: string }> = {};
  let Leaving = false;
  let Waiting = 0;
  let Running = 0;
  let Chain: Promise<void> = Promise.resolve();

  function Forgive(Name: string): void {
    delete Refusals[Name];
    Form.ShowError(Name, null);
  }

  function Refuse(Name: string, Value: string, Message: string): void {
    // The box may be gone by now, or hold something newer.
    const Holds = !Leaving && Form.IsMounted() && Form.IsEditing() && Form.Read()[Name] === Value;
    if (Holds && Form.ShowError(Name, Message)) Refusals[Name] = { Value, Message };
    else Form.ReportError(Message);
  }

  function Sync(Saved: FormValues): void {
    const Current = Form.Read();
    const Reference = Committed ?? Baseline;
    const Untouched = Object.keys(Saved).filter(
      (Name) => Name in Current && (!(Name in Reference) || Current[Name] === Reference[Name])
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

  function Enqueue(
    Save: () => Promise<string | null>,
    OnRefused: (Message: string) => void,
    OnSaved?: () => void
  ): Promise<void> {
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
      if (Refused) OnRefused(Refused);
      else OnSaved?.();
      try {
        await Settle();
      } catch (Err) {
        // Out of reach altogether: the refusal has said so already.
        if (!Refused) Form.ReportError(DescribeFailure(Err));
      } finally {
        Running--;
      }
    };
    Chain = Chain.then(Attempt);
    return Chain;
  }

  function SaveField(Name: string, Before: string, Value: string, Payload: object): void {
    void Enqueue(
      async () =>
        Object.keys(Payload).length ? Form.Send(Payload as Record<string, unknown>) : null,
      (Message) => {
        if (Committed && Committed[Name] === Value) Committed[Name] = Before;
        Refuse(Name, Value, Message);
      },
      () => {
        if (Form.IsMounted() && !Refusals[Name]) Form.ShowError(Name, null);
      }
    );
  }

  function CommitFields(Again: boolean): Promise<void> {
    if (!Form.IsMounted() || !Form.IsEditing()) return Chain;
    const Current = Form.Read();
    // Each field by itself, so one that is refused takes no other with it and the
    // reason lands on the right box.
    for (const [Name, Value] of Object.entries(Current)) {
      const Before: FormValues = Committed ?? Baseline;
      if (!(Name in Before)) continue;
      if (Before[Name] === Value) {
        if (Refusals[Name]) Forgive(Name);
        continue;
      }
      if (!Again && Refusals[Name]?.Value === Value) continue;
      delete Refusals[Name];
      const After = { ...Before, [Name]: Value };
      const { Payload, Error } = Form.Changes(Before, After);
      if (!Payload) {
        Refuse(Name, Value, Error);
        continue;
      }
      Committed = After;
      SaveField(Name, Before[Name]!, Value, Payload);
    }
    return Chain;
  }

  return {
    Reset() {
      Baseline = Form.Read();
      Committed = null;
      Refusals = {};
      Form.ClearErrors();
    },
    Commit: () => CommitFields(false),
    Retry: () => CommitFields(true),
    Leave() {
      Leaving = true;
      const Done = CommitFields(false);
      Leaving = false;
      Refusals = {};
      Form.ClearErrors();
      return Done;
    },
    Typed() {
      const Names = Object.keys(Refusals);
      if (!Names.length) return;
      const Current = Form.Read();
      for (const Name of Names) {
        const { Value, Message } = Refusals[Name]!;
        Form.ShowError(Name, Current[Name] === Value ? Message : null);
      }
    },
    Queue: (Save) => Enqueue(Save, Form.ReportError),
    Sync,
    IsBusy: () => Running > 0,
    Settled: () => Chain,
  };
}
