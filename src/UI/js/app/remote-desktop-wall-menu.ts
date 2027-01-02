// Multiview's right-click menu: the main window's, for the same selection. Its rows come
// from there and what is clicked goes back (lib/multiview-link); only the drawing is done
// here, and the asking before something runs.
import { CreateConfirmationDialog } from '@showtrak/protocol/ui/confirm-dialog';
import type { ContextMenuRow } from './context-menu-options';
import {
  BindContextMenuKeyboard,
  PositionContextMenu,
  RenderContextMenuOptions,
  WireMenuMechanics,
} from './context-menu-view';
import { CreateCriticalConfirmation } from './lib/critical-confirm';
import type { FromMultiview, LinkEnd, LinkQuestion } from './lib/multiview-link';

export interface WallMenu {
  /** Asks for the menu: on a client, or beside them all. */
  Ask(Event: JQuery.TriggeredEvent, UUID: string | null): void;
  /** It has come. */
  Show(Menu: number, Rows: readonly ContextMenuRow[]): void;
  Question(Question: number, Ask: LinkQuestion): Promise<void>;
  /** The menu, or a question, is open: keys are for that. */
  IsBusy(): boolean;
}

export interface WallMenuOptions {
  Link: LinkEnd<FromMultiview>;
  /** What is said above the rest, if anything. */
  Notice(): string | null;
  OpenSelected(): void;
  SelectAll(): void;
}

export function CreateWallMenu(Options: WallMenuOptions): WallMenu {
  const $Menu = $('#SHOWTRAK_CONTEXT_MENU');
  const LastPointerType = WireMenuMechanics($Menu);
  let Asked = 0;
  let At: JQuery.TriggeredEvent | null = null;
  let Questions = 0;
  const Hooks = { OnActiveChange: (Active: boolean) => (Questions += Active ? 1 : -1) };
  const Confirm = CreateConfirmationDialog(Hooks);
  const ConfirmCritical = CreateCriticalConfirmation(Hooks);

  const Run = (Row: ContextMenuRow, Index: number): void => {
    if (Row.InMultiview === 'remote-desktop') Options.OpenSelected();
    else if (Row.InMultiview === 'select-all') Options.SelectAll();
    else Options.Link.Say({ Kind: 'run', Menu: Asked, Row: Index });
  };

  return {
    Ask(Event, UUID) {
      At = Event;
      Asked += 1;
      Options.Link.Say({ Kind: 'menu', Menu: Asked, UUID });
    },
    Show(Menu, Rows) {
      // Another one was asked for since.
      if (Menu !== Asked || !At) return;
      const Notice = Options.Notice();
      const Above: ContextMenuRow[] = Notice
        ? [{ Type: 'Info', Title: Notice, Class: 'text-warning' }, { Type: 'Divider' }]
        : [];
      RenderContextMenuOptions($Menu, [...Above, ...Rows], LastPointerType, (Index) =>
        Run(Rows[Index - Above.length]!, Index - Above.length)
      );
      PositionContextMenu($Menu, At);
      BindContextMenuKeyboard($Menu);
    },
    async Question(Question, Ask) {
      const Yes =
        'Critical' in Ask
          ? await ConfirmCritical(Ask.Critical)
          : await Confirm(Ask.Message, { ConfirmLabel: Ask.ConfirmLabel });
      Options.Link.Say({ Kind: 'answer', Question, Yes });
    },
    IsBusy: () => Questions > 0 || $Menu.is(':visible'),
  };
}
