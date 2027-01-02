// The main window's side of Multiview (lib/multiview-link): the selection is the one kept
// here, and its right-click menu is the one of this window, with its actions run here.
// Only what it asks before running one is asked over there.
import { Selected } from './state';
import { HandleNonFatalError } from './utils';
import { GetIdentifyingUUIDs, StopIdentifyingForUUIDs } from './identify';
import {
  ClearSelection,
  OnSelectionChanged,
  Select,
  SelectMany,
  ToggleSelection,
} from './selection';
import { BuildContextMenuOptions, type ContextMenuOption } from './context-menu-options';
import {
  LinkToMultiview,
  type FromMainWindow,
  type FromMultiview,
  type LinkEnd,
  type LinkQuestion,
} from './lib/multiview-link';
import type { MenuQuestions } from './menu-questions';
import { RunContextMenuOption } from './wire-context-menu';

let Link: LinkEnd<FromMainWindow> | null = null;

const TellSelection = () => Link?.Say({ Kind: 'selection', UUIDs: Selected.map(String) });

// --- Questions ---

let LastQuestion = 0;
const Waiting = new Map<number, (Yes: boolean) => void>();

function Ask(Question: LinkQuestion): Promise<boolean> {
  return new Promise((Resolve) => {
    LastQuestion += 1;
    Waiting.set(LastQuestion, Resolve);
    Link?.Say({ Kind: 'question', Question: LastQuestion, Ask: Question });
  });
}

function Answer(Question: number, Yes: boolean): void {
  const Resolve = Waiting.get(Question);
  Waiting.delete(Question);
  Resolve?.(Yes);
}

const THEIR_QUESTIONS: MenuQuestions = {
  Confirm: (Message, { ConfirmLabel }) => Ask({ Message, ConfirmLabel }),
  ConfirmCritical: (Critical) => Ask({ Critical }),
};

// --- The menu ---

// The one that is open there. A click on a row of an older one does nothing.
let Open: { Menu: number; Options: ContextMenuOption[] } | null = null;

async function OpenMenu(Menu: number, UUID: string | null): Promise<void> {
  // As a right click here: what is not selected yet becomes all that is.
  if (UUID && !Selected.includes(UUID)) {
    ClearSelection();
    Select(UUID);
  }
  const Options = await BuildContextMenuOptions();
  Open = { Menu, Options };
  Link?.Say({
    Kind: 'menu',
    Menu,
    // What a row does stays here: a function cannot be sent.
    Rows: Options.map(({ Action: _, ...Row }) => Row),
  });
}

async function RunRow(Menu: number, Row: number): Promise<void> {
  const Option = Open?.Menu === Menu ? Open.Options[Row] : undefined;
  if (!Option?.Action || Option.Disabled) return;
  if (Option.OpensMainWindow) await window.API.ShowMainWindow();
  await RunContextMenuOption(Option, THEIR_QUESTIONS);
}

async function OnHeard(Message: FromMultiview): Promise<void> {
  switch (Message.Kind) {
    case 'hello':
      // Another one than the questions were put to: nobody will answer them now.
      for (const Question of [...Waiting.keys()]) Answer(Question, false);
      return TellSelection();
    case 'toggle':
      return ToggleSelection(Message.UUID);
    case 'select':
      return SelectMany(Message.UUIDs);
    case 'clear':
      ClearSelection();
      await StopIdentifyingForUUIDs(GetIdentifyingUUIDs());
      return;
    case 'menu':
      return OpenMenu(Message.Menu, Message.UUID);
    case 'run':
      return RunRow(Message.Menu, Message.Row);
    case 'answer':
      return Answer(Message.Question, Message.Yes);
  }
}

/** Not in the Web UI, which has no Multiview. */
export function InitMultiviewHost(): void {
  Link = LinkToMultiview((Message) => {
    OnHeard(Message).catch((Err: unknown) => HandleNonFatalError('Multiview:Host', Err));
  });
  OnSelectionChanged(TellSelection);
  // After a reload of this page nothing is selected any more.
  TellSelection();
}
