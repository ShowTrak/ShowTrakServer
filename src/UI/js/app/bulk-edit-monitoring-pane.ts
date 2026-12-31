// The Monitoring tab of a bulk edit: everything the selected clients are, or
// could be, monitored on, as the cards of the view modal with a count on each.
//
// Cards are drawn once per kind and then kept in step in place, so moving from
// one limit to the next with the keyboard keeps the cursor where it goes.
import type { ClientServiceView, ClientView } from '@showtrak/protocol';
import {
  BULK_ITEM_KINDS,
  type BulkItem,
  type BulkItemKind,
  type ConditionField,
} from './lib/bulk-edit-items';
import {
  ConditionError,
  CycleMonitor,
  ResetCondition,
  SetAbsent,
  SetCondition,
  SummariseCondition,
  SummariseItem,
  type ConditionValue,
  type ItemsDraft,
} from './lib/bulk-edit-monitoring';
import { ConditionsTableHtml, MessageCard } from './client-info-sections';
import { CreateConditionInputs } from './lib/bulk-edit-condition-markup';
import { SyncMonitorToggle } from './lib/bulk-edit-toggle';
import { Safe } from './utils';

/** Unmonitored items a kind shows without being asked for the rest. */
const SHOWN_UNMONITORED = 4;

const Count = (n: number, One: string, Many = `${One}s`) => `${n} ${n === 1 ? One : Many}`;

export interface MonitoringPaneHost {
  Items: () => readonly BulkItem[];
  Drafts: () => ItemsDraft;
  Clients: () => readonly ClientView[];
  /** The full service lists asked for so far. */
  Services: () => ReadonlyMap<string, readonly ClientServiceView[]>;
  LoadServices: () => Promise<void>;
  Changed: () => void;
  /** A limit is being typed: it counts once the box is left. */
  Typing: () => void;
}

// What the operator opened up or typed; forgotten when the window closes.
let Search = '';
const Expanded = new Set<BulkItemKind>();
let LoadingServices = false;

export function ResetMonitoringPane(): void {
  Search = '';
  Expanded.clear();
  LoadingServices = false;
}

// --- Markup -------------------------------------------------------------------------

function CardHtml(Item: BulkItem): string {
  const Rows = Item.Fields.map((Field) => ({
    ...Field,
    Field: Field.Key,
    Label: Field.Label,
    Supported: true,
    Checked: false,
    Failing: null,
  }));
  return `
    <div class="rounded-3 p-2 bg-ghost SHOWTRAK_AUDIO_CARD bulk-item" data-bulk-item="${Safe(Item.Key)}">
      <div class="SHOWTRAK_AUDIO_CARD_HEADER">
        <div class="SHOWTRAK_AUDIO_TITLE text-start">
          <h6 class="mb-0">${Safe(Item.Title)}${
            Item.Detail ? ` <span class="bulk-item-detail">${Safe(Item.Detail)}</span>` : ''
          }</h6>
          <small class="text-light d-block mb-0 text-start bulk-item-summary"></small>
        </div>
        <button type="button" class="SHOWTRAK_TOGGLE_CRITICAL_USB SHOWTRAK_TOGGLE_CRITICAL_AUDIO bulk-item-toggle">
          <i class="bi"></i>
          <span></span>
        </button>
      </div>
      ${ConditionsTableHtml(Rows, {
        Class: 'bulk-item-conditions',
        Attributes: '',
        Value: (Row) => CreateConditionInputs(Row),
        Tickable: (Row) => !Row.Always,
      })}
      ${
        Item.Kind === 'apps'
          ? `<label class="bulk-item-absent form-check">
              <input type="checkbox" class="form-check-input" />
              <span class="form-check-label"></span>
            </label>`
          : ''
      }
      <small class="bulk-item-error st-condition-failing text-start d-none"></small>
      <div class="bulk-field-note bulk-item-note d-none">
        <span class="bulk-field-note-text">Changed</span>
        <button type="button" class="bulk-field-link bulk-item-undo">Undo</button>
      </div>
    </div>`;
}

function Matches(Item: BulkItem): boolean {
  const Text = `${Item.Title} ${Item.Detail}`.toLowerCase();
  return Search.toLowerCase()
    .split(/\s+/)
    .every((Word) => Text.includes(Word));
}

/** The items a kind shows, and how many it keeps back. */
function Shown(Items: BulkItem[], Kind: BulkItemKind, Drafts: ItemsDraft) {
  const Sorted = [...Items];
  if (Kind !== 'system') Sorted.sort((A, B) => A.Title.localeCompare(B.Title));
  if (Search.trim()) return { List: Sorted.filter(Matches), Held: 0 };
  if (Kind === 'system' || Expanded.has(Kind)) return { List: Sorted, Held: 0 };
  // What is monitored, or was just touched, always shows.
  const InUse = (Item: BulkItem) =>
    Drafts.has(Item.Key) || Item.Instances.some((Instance) => Instance.Monitored);
  const Unused = Sorted.filter((Item) => !InUse(Item));
  const Room = new Set(Unused.length <= SHOWN_UNMONITORED ? Unused : []);
  return {
    List: Sorted.filter((Item) => InUse(Item) || Room.has(Item)),
    Held: Room.size ? 0 : Unused.length,
  };
}

function KindHtml(Kind: BulkItemKind, Title: string, Host: MonitoringPaneHost): string {
  const Items = Host.Items().filter((Item) => Item.Kind === Kind);
  // Services are listed when asked for: a machine can have hundreds.
  const Listable =
    Kind === 'services' &&
    Host.Clients().some(
      (Client) => Client.Online && Client.ServiceStatus && !Host.Services().has(Client.UUID)
    );
  const { List, Held } = Shown(Items, Kind, Host.Drafts());
  if (!List.length && !Held && !Listable) return '';
  const Button = Held
    ? `<button type="button" class="btn btn-ghost text-light bulk-items-more" data-kind="${Kind}">Show ${Held} ${List.length ? 'More' : Safe(Title)}</button>`
    : Listable && !Search.trim()
      ? `<button type="button" class="btn btn-ghost text-light bulk-items-services" ${LoadingServices ? 'disabled' : ''}>${LoadingServices ? 'Loading Services…' : 'Show All Services'}</button>`
      : '';
  if (!List.length && !Button) return '';
  return `
    <div class="d-grid gap-2" data-bulk-kind="${Kind}">
      <div class="rounded-3 p-2 bg-ghost-light"><h6 class="mb-0">${Safe(Title)}</h6></div>
      ${List.map(CardHtml).join('')}
      ${Button}
    </div>`;
}

function OfflineNotice(Clients: readonly ClientView[]): string {
  const Offline = Clients.filter((Client) => !Client.Online).length;
  if (!Offline) return '';
  return MessageCard(
    `${Count(Offline, 'Client')} Offline`,
    `Displays, devices and services can only be added while a client is connected. What is monitored already can be changed.`
  );
}

/** Draw the whole tab. */
export function RenderMonitoringPane($Pane: JQuery, Host: MonitoringPaneHost): void {
  if (!$Pane.find('.bulk-items-list').length) {
    $Pane.html(`
      ${OfflineNotice(Host.Clients())}
      <input type="search" class="form-control form-control-sm bulk-items-search"
        placeholder="Search monitored items..." aria-label="Search monitored items" />
      <div class="bulk-items-list d-grid gap-2"></div>`);
    $Pane.find('.bulk-items-search').val(Search);
  }
  const Html = BULK_ITEM_KINDS.map(({ Kind, Title }) => KindHtml(Kind, Title, Host)).join('');
  $Pane
    .find('.bulk-items-list')
    .html(
      Html ||
        (Search.trim()
          ? '<div class="text-muted text-sm">Nothing matches your search.</div>'
          : MessageCard('Nothing to Monitor', 'These clients have not reported anything yet.'))
    );
  SyncMonitoringPane($Pane, Host);
}

// --- Keeping the cards in step -------------------------------------------------------

function SyncToggle($Card: JQuery, Item: BulkItem, Host: MonitoringPaneHost): void {
  const Draft = Host.Drafts().get(Item.Key);
  const { State, OnClients, MonitoredOn, AbsentOn } = SummariseItem(Item, Draft);
  const Total = Host.Clients().length;
  SyncMonitorToggle($Card.find('.bulk-item-toggle'), State, Item.Title, {
    Everywhere: 'Monitor on every client',
  });

  const Verb = Item.Kind === 'apps' ? 'Running on' : 'On';
  const Where =
    Item.Kind === 'system' && OnClients === Total
      ? ''
      : `${Verb} ${OnClients} of ${Count(Total, 'client')}`;
  const Monitored = MonitoredOn ? `Monitored on ${MonitoredOn}` : 'Not monitored';
  $Card
    .find('.bulk-item-summary')
    .text(
      [
        Where,
        Where ? Monitored : `${Monitored}${MonitoredOn ? ` of ${Count(Total, 'client')}` : ''}`,
      ]
        .filter(Boolean)
        .join(' · ')
    );

  $Card.find('.bulk-item-conditions').toggleClass('d-none', State === 'off');
  $Card
    .find('.bulk-item-absent')
    .toggleClass('d-none', State === 'off' || !AbsentOn)
    .find('input')
    .prop('checked', !!Draft?.Absent);
  $Card
    .find('.bulk-item-absent .form-check-label')
    .text(`Also monitor it on the ${Count(AbsentOn, 'client')} where it is not running`);
  const Changed = !!Draft && (Draft.Monitor !== undefined || Draft.Conditions.size > 0);
  $Card.toggleClass('is-changed', Changed);
  $Card.find('.bulk-item-note').toggleClass('d-none', !Changed);
}

function SyncCondition($Card: JQuery, Item: BulkItem, Field: ConditionField, Drafts: ItemsDraft) {
  const Draft = Drafts.get(Item.Key);
  const Summary = SummariseCondition(Item, Field, Draft);
  const $Row = $Card.find(`tr[data-cond="${Field.Key}"]`);
  const Able = Summary.Supported > 0;
  $Row
    .toggleClass('is-unsupported', !Able)
    .toggleClass('is-changed', Summary.Changed)
    .attr(
      'title',
      Able && Summary.Unsupported ? `Unsupported on ${Count(Summary.Unsupported, 'client')}` : null
    );
  $Row
    .find('.SHOWTRAK_AUDIO_COND_CHECK input')
    .toggleClass('d-none', !Able)
    .prop('checked', Summary.Checked === true)
    .prop('indeterminate', Summary.Checked === 'some');
  const Plain = Field.Input === 'tick';
  $Row.find('.bulk-cond-inputs').toggleClass('d-none', !Able);
  $Row
    .find('.SHOWTRAK_AUDIO_COND_VALUE')
    .toggleClass('d-none', Able && !Plain)
    .text(
      !Able ? 'Unsupported' : (Summary.Reading ?? (Field.Captures ? 'Each its own' : 'Differs'))
    );
  $Row.find('[data-bulk-limit]').each(function (Index) {
    const Value = Summary.Limit?.[Index] ?? '';
    const $Input = $(this);
    if ($Input.is('select')) {
      $Input.find('option[value=""]').text(Summary.LimitDiffers ? 'Differs' : '-');
    } else {
      $Input.attr('placeholder', Summary.LimitDiffers ? 'Differs' : '');
    }
    $Input.val(Value);
  });
}

function SyncCard($Card: JQuery, Item: BulkItem, Host: MonitoringPaneHost): void {
  const Drafts = Host.Drafts();
  SyncToggle($Card, Item, Host);
  let Error: string | null = null;
  for (const Field of Item.Fields) {
    SyncCondition($Card, Item, Field, Drafts);
    Error ??= ConditionError(Item, Field, Drafts.get(Item.Key));
  }
  $Card
    .find('.bulk-item-error')
    .toggleClass('d-none', !Error)
    .text(Error ? `${Error}.` : '');
}

/** Bring every card on screen up to date with the drafts. */
export function SyncMonitoringPane($Pane: JQuery, Host: MonitoringPaneHost): void {
  const Items = new Map(Host.Items().map((Item) => [Item.Key, Item]));
  $Pane.find('.bulk-item').each(function () {
    const Item = Items.get(String($(this).attr('data-bulk-item') || ''));
    if (Item) SyncCard($(this), Item, Host);
  });
}

// --- Handlers ---------------------------------------------------------------------------

/** What a condition's row says now: its tick, and its limit if one is typed. */
function ReadCondition($Row: JQuery, Field: ConditionField, FromTick: boolean): ConditionValue {
  const Ticked = $Row.find('.SHOWTRAK_AUDIO_COND_CHECK input').is(':checked');
  if (Field.Input === 'tick') return Ticked;
  // Ticking a limit that is not typed keeps each client's own, or its default.
  if (FromTick) return Ticked;
  return $Row
    .find('[data-bulk-limit]')
    .toArray()
    .map((Input) => String($(Input).val() ?? '').trim());
}

/** Wire the tab. Once: everything is delegated from the pane container. */
export function BindMonitoringPane($Root: JQuery, PaneOf: () => JQuery, Host: MonitoringPaneHost) {
  const Find = (Element: HTMLElement) => {
    const $Card = $(Element).closest('.bulk-item');
    const Key = String($Card.attr('data-bulk-item') || '');
    const Item = Host.Items().find((Candidate) => Candidate.Key === Key);
    return Item ? { $Card, Item } : null;
  };
  const Update = (Found: { $Card: JQuery; Item: BulkItem }) => {
    SyncCard(Found.$Card, Found.Item, Host);
    Host.Changed();
  };
  $Root
    .on('click.bulkItems', '.bulk-item .bulk-item-toggle', function (this: HTMLElement) {
      const Found = Find(this);
      if (!Found) return;
      CycleMonitor(Found.Item, Host.Drafts());
      Update(Found);
    })
    .on('click.bulkItems', '.bulk-item-undo', function (this: HTMLElement) {
      const Found = Find(this);
      if (!Found) return;
      Host.Drafts().delete(Found.Item.Key);
      Update(Found);
    })
    .on('change.bulkItems', '.bulk-item-absent input', function (this: HTMLElement) {
      const Found = Find(this);
      if (!Found) return;
      SetAbsent(Found.Item, Host.Drafts(), $(this).is(':checked'));
      Update(Found);
    })
    .on(
      'change.bulkItems',
      '.bulk-item .bulk-item-conditions :input',
      function (this: HTMLElement) {
        const Found = Find(this);
        const $Row = $(this).closest('tr');
        const Field = Found?.Item.Fields.find((F) => F.Key === $Row.attr('data-cond'));
        if (!Found || !Field) return;
        const FromTick = $(this).is('.form-check-input');
        const Value = ReadCondition($Row, Field, FromTick);
        // A cleared limit that was never shared is a change of mind.
        const Before = SummariseCondition(Found.Item, Field, undefined);
        const Cleared = Array.isArray(Value) && Value.every((Text) => !Text);
        if (Cleared && Before.LimitDiffers) ResetCondition(Found.Item, Field, Host.Drafts());
        else SetCondition(Found.Item, Field, Host.Drafts(), Value);
        Update(Found);
      }
    )
    .on('input.bulkItems', '.bulk-item [data-bulk-limit]', () => Host.Typing())
    .on('focusout.bulkItems', '.bulk-item [data-bulk-limit]', () => Host.Changed())
    .on('input.bulkItems', '.bulk-items-search', function (this: HTMLElement) {
      Search = String($(this).val() ?? '');
      RenderMonitoringPane(PaneOf(), Host);
    })
    .on('click.bulkItems', '.bulk-items-more', function (this: HTMLElement) {
      Expanded.add(String($(this).attr('data-kind')) as BulkItemKind);
      RenderMonitoringPane(PaneOf(), Host);
    })
    .on('click.bulkItems', '.bulk-items-services', async function () {
      LoadingServices = true;
      RenderMonitoringPane(PaneOf(), Host);
      await Host.LoadServices();
      LoadingServices = false;
      Expanded.add('services');
      RenderMonitoringPane(PaneOf(), Host);
    });
}
