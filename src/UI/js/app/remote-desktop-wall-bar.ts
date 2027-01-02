// Multiview's bar at the lower edge of its window, out of sight until the mouse is near.

// It comes up for a mouse this near the window's lower edge, and goes this long after.
const BAR_NEAR_PX = 80;
const BAR_LINGERS_MS = 400;
// At first it is there by itself for a moment, or nobody would know of it.
const BAR_GREETS_MS = 2500;

export function WireWallBar(Bar: HTMLElement): void {
  let Leaving: ReturnType<typeof setTimeout> | null = null;
  const Stay = (): void => {
    if (Leaving) clearTimeout(Leaving);
    Leaving = null;
    Bar.classList.add('is-near');
  };
  const LeaveIn = (Ms: number): void => {
    Leaving ??= setTimeout(() => {
      Leaving = null;
      Bar.classList.remove('is-near');
    }, Ms);
  };
  const Follow = (Event: PointerEvent): void => {
    // The slider keeps the mouse while it is dragged, wherever that goes.
    const IsDragging = Event.buttons > 0 && Bar.contains(Event.target as Node);
    if (IsDragging || Event.clientY >= window.innerHeight - BAR_NEAR_PX) Stay();
    else LeaveIn(BAR_LINGERS_MS);
  };
  document.addEventListener('pointermove', Follow);
  document.addEventListener('pointerdown', Follow);
  document.documentElement.addEventListener('pointerleave', () => LeaveIn(BAR_LINGERS_MS));
  Stay();
  LeaveIn(BAR_GREETS_MS);
}
