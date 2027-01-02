// Multiview's sort menu: the button in the bar, and the orders to choose from above it.
import { SetIconButton } from './lib/remote-desktop-markup';
import { WALL_SORTS, type WallSort } from './lib/remote-desktop-wall-filter';

export function WireWallSort(Current: WallSort, OnChange: (Sort: WallSort) => void): void {
  const Button = document.getElementById('WALL_SORT_BTN')!;
  const Menu = document.getElementById('WALL_SORT')!;
  const ShowOnButton = (Sort: WallSort): void => {
    const Label = WALL_SORTS.find(({ Key }) => Key === Sort)!.Label;
    SetIconButton(Button, 'bi-sort-down', `Sort by: ${Label}`);
    Button.title = `Sort by: ${Label}`;
  };
  Menu.append(
    ...WALL_SORTS.map(({ Key, Label }) => {
      const Row = document.createElement('label');
      Row.className = 'wall-filter-row';
      const Choice = document.createElement('input');
      Choice.type = 'radio';
      Choice.name = 'wall-sort';
      Choice.className = 'visually-hidden';
      Choice.checked = Key === Current;
      Choice.addEventListener('change', () => {
        ShowOnButton(Key);
        OnChange(Key);
      });
      const Tick = document.createElement('i');
      Tick.className = 'bi bi-check2 wall-sort-tick';
      Tick.setAttribute('aria-hidden', 'true');
      Row.append(Choice, Tick, Label);
      // The arrow keys choose as well (no mouse, so no detail), and leave it open.
      Row.addEventListener('click', (Event) => {
        if (Event.detail > 0) Menu.hidePopover();
      });
      return Row;
    })
  );
  Menu.addEventListener('keydown', (Event) => {
    if (Event.key === 'Enter') Menu.hidePopover();
  });
  Menu.addEventListener('toggle', (Event) => {
    if ((Event as ToggleEvent).newState !== 'open') return;
    Menu.querySelector<HTMLInputElement>('input:checked')?.focus();
  });
  ShowOnButton(Current);
}
