// Redrawing a part of a page while an action's value is being typed in it.
// Taking a field off the page loses its focus, its caret and any text still
// being composed, so the field in use stays where it is and everything around
// it is swapped for the new markup instead.

/** The field of `Part` that has the focus, if it holds an action's value. */
function FocusedParamField(Part: Element): Element | null {
  const Active = document.activeElement;
  return Active && Active.hasAttribute('data-param-key') && Part.contains(Active) ? Active : null;
}

/** What a field is for: its check or target, method, action and parameter. */
function FieldIdentity(Field: Element): string {
  return ['target-id', 'method', 'check-id', 'action-id', 'param-key']
    .map((Name) => Field.getAttribute(`data-${Name}`) ?? '')
    .join('|');
}

/** Everything about how a field is drawn but its value. */
function FieldShape(Field: Element): string {
  return JSON.stringify([
    Field.tagName,
    Field.getAttribute('type'),
    Field.hasAttribute('disabled'),
    Array.from(Field.querySelectorAll('option'), (Option) => [
      Option.getAttribute('value'),
      Option.textContent,
    ]),
  ]);
}

/** Swap everything beside `Kept` for what is beside `Fresh`, in the same order. */
function SwapSiblings(Kept: Element, Fresh: Element): void {
  const Olds = Array.from(Kept.parentElement!.childNodes);
  const News = Array.from(Fresh.parentElement!.childNodes);
  for (const Node of Olds) if (Node !== Kept) Node.remove();
  const At = News.indexOf(Fresh);
  Kept.before(...News.slice(0, At));
  Kept.after(...News.slice(At + 1));
}

/**
 * Bring `Old` up to date with `Next` without touching the field being used in it.
 *
 * - null: no such field, or `Next` no longer has it. Nothing was changed; the
 *   caller replaces `Old` as usual.
 * - 'current': `Old` now shows what `Next` does.
 * - 'behind': the same, but the field itself is drawn differently in `Next` (it
 *   became a picker, its choices changed, it is disabled). It is left alone
 *   while it is in use, so the caller has to redraw this part again later.
 */
export function PatchAroundTypedField(Old: Element, Next: Element): 'current' | 'behind' | null {
  const Field = FocusedParamField(Old);
  if (!Field) return null;
  const Identity = FieldIdentity(Field);
  const Fresh = Array.from(Next.querySelectorAll('[data-param-key]')).find(
    (Entry) => FieldIdentity(Entry) === Identity
  );
  if (!Fresh) return null;

  // The elements from the field up to the part, each with its counterpart.
  const Path: Array<[Element, Element]> = [];
  // On the page a number field sits in a wrapper of its own (number-steppers.ts).
  const Wrapper = Field.parentElement;
  let Kept: Element | null = Wrapper?.matches('.st-number') ? Wrapper : Field;
  let New: Element | null = Fresh;
  while (Kept && New && Kept !== Old && New !== Next) {
    Path.push([Kept, New]);
    Kept = Kept.parentElement;
    New = New.parentElement;
  }
  if (Kept !== Old || New !== Next) return null;

  const Same = FieldShape(Field) === FieldShape(Fresh);
  for (const [KeptEl, NewEl] of Path) {
    SwapSiblings(KeptEl, NewEl);
    if (NewEl === Fresh) continue;
    // Attributes only the page has (where the open menu was placed) stay.
    for (const Name of NewEl.getAttributeNames()) {
      KeptEl.setAttribute(Name, NewEl.getAttribute(Name)!);
    }
  }
  return Same ? 'current' : 'behind';
}
