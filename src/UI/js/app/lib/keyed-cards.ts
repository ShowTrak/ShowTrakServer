// Redrawing a long list of cards without rebuilding it: a card whose markup is
// the same as last time keeps its element, so a change to one of hundreds
// touches one, and the scroll position, an open picker and the focus stay where
// they are.

export interface KeyedCard {
  Key: string;
  /** One element's markup. */
  Html: string;
}

interface DrawnCard {
  Html: string;
  El: Element;
}

const Drawn = new WeakMap<Element, Map<string, DrawnCard>>();

function BuildElements(Html: string): Element[] {
  const Template = document.createElement('template');
  Template.innerHTML = Html;
  return Array.from(Template.content.children);
}

/**
 * Bring a container's cards in line with `Cards`, in their order. The container
 * holds nothing else. A card that had the focus and is redrawn gets it back on
 * the control with the same `data-control`.
 */
export function SyncKeyedCards(Container: Element, Cards: readonly KeyedCard[]): void {
  const Before = Drawn.get(Container) ?? new Map<string, DrawnCard>();
  const After = new Map<string, DrawnCard>();
  const Changed = Cards.filter((Card) => Before.get(Card.Key)?.Html !== Card.Html);
  const Fresh = BuildElements(Changed.map((Card) => Card.Html).join(''));
  Changed.forEach((Card, Index) => {
    const El = Fresh[Index];
    if (El) After.set(Card.Key, { Html: Card.Html, El });
  });

  const Focused = document.activeElement as HTMLElement | null;
  let Refocus: HTMLElement | null = null;
  for (const [Key, Card] of Before) {
    const Next = After.get(Key);
    if (Next && Focused && Card.El.contains(Focused)) {
      const Control = Focused.getAttribute('data-control');
      if (Control) Refocus = Next.El.querySelector(`[data-control="${Control}"]`);
    }
  }
  const Kept = new Set(Cards.map((Card) => Card.Key));
  for (const [Key, Card] of Before) {
    const Next = After.get(Key);
    if (Next) Card.El.replaceWith(Next.El);
    else if (Kept.has(Key)) After.set(Key, Card);
    else Card.El.remove();
  }

  let Cursor = Container.firstElementChild;
  for (const { Key } of Cards) {
    const El = After.get(Key)?.El;
    if (!El) continue;
    if (El === Cursor) Cursor = Cursor.nextElementSibling;
    else if (Cursor) Cursor.before(El);
    else Container.append(El);
  }
  Drawn.set(Container, After);
  // A card that only changed places had to leave the page for a moment as well.
  if (Focused !== document.activeElement && Container.contains(Focused)) Refocus = Focused;
  Refocus?.focus({ preventScroll: true });
}

/** Have a card drawn again next time although its markup is the same (a picker was changed by hand). */
export function ForgetKeyedCard(Container: Element | null | undefined, Key: string): void {
  const Card = Container && Drawn.get(Container)?.get(Key);
  if (Card) Card.Html = '';
}
