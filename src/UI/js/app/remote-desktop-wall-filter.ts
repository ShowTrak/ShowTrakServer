// Multiview's filter: the button in the bar, and the panel above it with the groups, tags
// and clients that can be picked. What is offered, and what a pick means, is decided by
// lib/remote-desktop-wall-filter.
import { SetIconButton } from './lib/remote-desktop-markup';
import { ScriptColourHex } from './lib/script-colours';
import { TagBadgeIconName } from './lib/tag-badges';
import {
  TogglePick,
  type WallChoice,
  type WallChoices,
  type WallFilter,
  type WallFilterKind,
} from './lib/remote-desktop-wall-filter';

const SECTIONS: readonly [WallFilterKind, string][] = [
  ['Groups', 'Groups'],
  ['Tags', 'Tags'],
  ['Clients', 'Clients'],
];

export interface WallFilterPanel {
  /** There may be other things to pick, or other things picked. */
  Refresh(): void;
}

const Element = <T extends HTMLElement>(ID: string): T => document.getElementById(ID) as T;

function Span(Class: string, Text: string): HTMLElement {
  const Made = document.createElement('span');
  Made.className = Class;
  Made.textContent = Text;
  return Made;
}

function Row(Choice: WallChoice, OnPick: (On: boolean) => void): HTMLElement {
  const Made = document.createElement('label');
  Made.className = 'wall-filter-row';
  Made.classList.toggle('is-fixed', Choice.Fixed);
  const Box = document.createElement('input');
  Box.type = 'checkbox';
  Box.className = 'form-check-input';
  Box.checked = Choice.On;
  Box.disabled = Choice.Fixed;
  Box.addEventListener('change', () => OnPick(Box.checked));
  Made.append(Box);
  if (Choice.Tag) {
    const Icon = document.createElement('i');
    Icon.className = `bi bi-${TagBadgeIconName(Choice.Tag)}`;
    Icon.style.color = ScriptColourHex(Choice.Tag.Colour);
    Made.append(Icon);
  }
  Made.append(Span('wall-filter-name', Choice.Label), Span('wall-filter-detail', Choice.Detail));
  Made.title = Choice.Fixed ? `${Choice.Label} (shown by ${Choice.Detail})` : Choice.Label;
  return Made;
}

export function CreateWallFilter(
  Choices: () => WallChoices,
  Current: () => WallFilter,
  OnChange: (Filter: WallFilter) => void
): WallFilterPanel {
  const Panel = Element('WALL_FILTER');
  const List = Element('WALL_FILTER_LIST');
  const Search = Element<HTMLInputElement>('WALL_FILTER_SEARCH');
  const Clear = Element<HTMLButtonElement>('WALL_FILTER_CLEAR');
  const Button = Element('WALL_FILTER_BTN');
  let Drawn = '';

  const Draw = ({ Picked: _, ...Offered }: WallChoices): void => {
    const Wanted = Search.value.trim().toLowerCase();
    // The box that was just ticked is made anew with the rest: the keyboard stays on it.
    const Boxes = () => [...List.querySelectorAll<HTMLInputElement>('input')];
    const Focused = (document.activeElement as HTMLElement | null)?.dataset.pick;
    const Made: HTMLElement[] = [];
    for (const [Kind, Title] of SECTIONS) {
      const Rows = Offered[Kind].filter(({ Label }) => Label.toLowerCase().includes(Wanted));
      if (!Rows.length) continue;
      const Section = document.createElement('fieldset');
      const Legend = document.createElement('legend');
      Legend.textContent = Title;
      Section.append(Legend);
      for (const Choice of Rows) {
        const Line = Row(Choice, (On) => OnChange(TogglePick(Current(), Kind, Choice.Key, On)));
        Line.querySelector('input')!.dataset.pick = `${Kind} ${Choice.Key}`;
        Section.append(Line);
      }
      Made.push(Section);
    }
    if (!Made.length) Made.push(Span('wall-filter-none', 'Nothing found.'));
    List.replaceChildren(...Made);
    if (Focused)
      Boxes()
        .find((Box) => Box.dataset.pick === Focused)
        ?.focus();
  };

  const Refresh = (): void => {
    const Offered = Choices();
    const Signature = JSON.stringify([Offered, Search.value]);
    if (Signature === Drawn) return;
    Drawn = Signature;
    // Some clients may be left out: that shows without opening the panel.
    const Words = Offered.Picked ? `Filter (${Offered.Picked} Picked)` : 'Filter';
    SetIconButton(Button, 'bi-filter', Words);
    Button.title = Words;
    Button.classList.toggle('is-on', Offered.Picked > 0);
    Clear.disabled = !Offered.Picked;
    Draw(Offered);
  };

  Search.addEventListener('input', Refresh);
  Panel.addEventListener('toggle', (Event) => {
    if ((Event as ToggleEvent).newState === 'open') return Search.focus();
    Search.value = '';
    Refresh();
  });
  // A click beside this panel or the sort menu puts it away, and does nothing else: not open the client there.
  let PutsAway = false;
  document.addEventListener(
    'pointerdown',
    () => {
      PutsAway = document.querySelector('.wall-pop:popover-open') !== null;
    },
    true
  );
  Element('WALL_GRID').addEventListener(
    'click',
    (Event) => {
      // No pointer: the keyboard, which is not beside anything.
      if (PutsAway && Event.detail > 0) Event.stopPropagation();
      PutsAway = false;
    },
    true
  );
  return { Refresh };
}
