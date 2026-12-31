// The FreeKiosk Monitoring tab of a bulk edit: the cards of a terminal's own
// window, one per section, without the readings. Which are drawn once and then
// kept in step in place, so the keyboard keeps its place (./lib/bulk-edit-kiosk).
import type { FreeKioskMetricCatalog } from '@showtrak/protocol';
import { FreeKioskConditionCell, FreeKioskNoteIcon } from './freekiosk-monitoring';
import { FieldLookup, type BulkDraft, type BulkField } from './lib/bulk-edit-fields';
import {
  CycleKioskSection,
  KioskMonitorSections,
  ResetKioskSection,
  SetKioskCondition,
  SummariseKioskRow,
  SummariseKioskSection,
  type KioskPart,
  type KioskRow,
  type KioskRowState,
  type KioskSection,
} from './lib/bulk-edit-kiosk';
import { SyncMonitorToggle } from './lib/bulk-edit-toggle';
import { BuildConditionRow } from './lib/freekiosk-monitoring';
import { Safe } from './utils';

export interface KioskPaneHost {
  Catalogue: () => FreeKioskMetricCatalog | null;
  Fields: () => readonly BulkField[];
  Draft: () => BulkDraft;
  Changed: () => void;
  /** A threshold is being typed: it counts once the box is left. */
  Typing: () => void;
}

// --- Markup -------------------------------------------------------------------------

function RowHtml(Catalogue: FreeKioskMetricCatalog, Row: KioskRow): string {
  const { Key, Label, Note } = Row.Metric;
  // Drawn with the usual condition; what the terminals have is filled in after.
  const Cell = FreeKioskConditionCell(BuildConditionRow(Catalogue, {}, Row.Metric));
  return `
    <tr data-metric="${Safe(Key)}">
      <th scope="row">${Safe(Label)}${FreeKioskNoteIcon(Note)}</th>
      <td class="fk-cond-rule-cell">${Cell}</td>
      <td class="SHOWTRAK_AUDIO_COND_CHECK">
        <input type="checkbox" class="form-check-input" data-field="On" aria-label="Monitor ${Safe(Label.toLowerCase())}" />
      </td>
    </tr>`;
}

function CardHtml(Catalogue: FreeKioskMetricCatalog, Section: KioskSection): string {
  return `
    <div class="rounded-3 p-2 bg-ghost SHOWTRAK_AUDIO_CARD bulk-kiosk-card" data-section="${Safe(Section.Key)}">
      <div class="SHOWTRAK_AUDIO_CARD_HEADER">
        <div class="SHOWTRAK_AUDIO_TITLE text-start">
          <h6 class="mb-0">${Safe(Section.Title)}${FreeKioskNoteIcon(Section.Note, 'right')}</h6>
          <small class="text-light d-block mb-0 text-start bulk-item-summary"></small>
        </div>
        <button type="button" class="SHOWTRAK_TOGGLE_CRITICAL_USB SHOWTRAK_TOGGLE_CRITICAL_AUDIO bulk-item-toggle bulk-kiosk-toggle">
          <i class="bi"></i>
          <span></span>
        </button>
      </div>
      <table class="SHOWTRAK_AUDIO_CONDITIONS FREEKIOSK_CONDITIONS bulk-item-conditions">
        <tbody>${Section.Rows.map((Row) => RowHtml(Catalogue, Row)).join('')}</tbody>
      </table>
      <small class="bulk-item-error st-condition-failing text-start d-none"></small>
      <div class="bulk-field-note bulk-item-note d-none">
        <span class="bulk-field-note-text">Changed</span>
        <button type="button" class="bulk-field-link bulk-kiosk-undo">Undo</button>
      </div>
    </div>`;
}

/** The tab's cards. Follow with SyncKioskPane, which fills them in. */
export function KioskPaneHtml(Host: KioskPaneHost): string {
  const Catalogue = Host.Catalogue();
  if (!Catalogue) return '';
  return KioskMonitorSections(Catalogue, Host.Fields())
    .map((Section) => CardHtml(Catalogue, Section))
    .join('');
}

// --- Keeping the cards in step -------------------------------------------------------

function SyncControl($Row: JQuery, Part: KioskPart, Value: string | null): void {
  const $Control = $Row.find(`[data-field="${Part}"]`);
  const Differs = Value === null;
  if ($Control.is('select')) {
    $Control.find('option[value=""]').remove();
    if (Differs) $Control.prepend(new Option('Differs', ''));
  } else {
    const Usual = String($Control.attr('data-default') || '');
    $Control.attr('placeholder', Differs ? 'Differs' : Usual);
  }
  $Control.val(Value ?? '');
}

function SyncRow($Row: JQuery, State: KioskRowState): void {
  $Row
    .toggleClass('d-none', !State.Shown)
    .toggleClass('is-off', State.Checked === false)
    .toggleClass('is-changed', State.Changed);
  $Row
    .find('[data-field="On"]')
    .prop('checked', State.Checked === true)
    .prop('indeterminate', State.Checked === 'some');
  for (const Part of ['Op', 'V', 'V2'] as const) {
    const Value = State.Values[Part];
    if (Value !== undefined) SyncControl($Row, Part, Value);
  }
  $Row.find('.fk-cond-value').toggleClass('d-none', !State.ShowLimit);
  $Row.find('.fk-cond-value2').toggleClass('d-none', !State.ShowUpper);
}

function SummaryText(MonitoredOn: number, Total: number): string {
  if (!MonitoredOn) return 'Not monitored';
  return `Monitored on ${MonitoredOn} of ${Total} terminal${Total === 1 ? '' : 's'}`;
}

/** Bring every card in line with the draft. */
export function SyncKioskPane($Pane: JQuery, Host: KioskPaneHost): void {
  const Draft = Host.Draft();
  const Lookup = FieldLookup(Host.Fields(), Draft);
  for (const Section of KioskMonitorSections(Host.Catalogue(), Host.Fields())) {
    const $Card = $Pane.find(`.bulk-kiosk-card[data-section="${Section.Key}"]`);
    const { State, MonitoredOn, Total, Changed } = SummariseKioskSection(Section, Draft);
    SyncMonitorToggle($Card.find('.bulk-kiosk-toggle'), State, Section.Title, {
      Everywhere: 'Monitor on every terminal',
      Locked: !Section.Toggle,
    });
    $Card.find('.bulk-item-summary').text(SummaryText(MonitoredOn, Total));
    let Error: string | null = null;
    for (const Row of Section.Rows) {
      const RowState = SummariseKioskRow(Row, Draft, Lookup);
      SyncRow($Card.find(`tr[data-metric="${Row.Metric.Key}"]`), RowState);
      if (RowState.Shown) Error ??= RowState.Error;
    }
    $Card.find('.bulk-item-conditions').toggleClass('d-none', State === 'off');
    $Card
      .find('.bulk-item-error')
      .toggleClass('d-none', !Error || State === 'off')
      .text(Error ? `${Error}.` : '');
    $Card
      .toggleClass('is-changed', Changed)
      .find('.bulk-item-note')
      .toggleClass('d-none', !Changed);
  }
}

// --- Handlers ---------------------------------------------------------------------------

/** Wire the tab. Once: everything is delegated from the pane container. */
export function BindKioskPane($Root: JQuery, Host: KioskPaneHost): void {
  const Find = (Element: HTMLElement) => {
    const Key = String($(Element).closest('.bulk-kiosk-card').attr('data-section') || '');
    return KioskMonitorSections(Host.Catalogue(), Host.Fields()).find((S) => S.Key === Key);
  };
  $Root
    .on('click.bulkKiosk', '.bulk-kiosk-toggle:not(:disabled)', function (this: HTMLElement) {
      const Section = Find(this);
      if (!Section) return;
      CycleKioskSection(Section, Host.Draft());
      Host.Changed();
    })
    .on('click.bulkKiosk', '.bulk-kiosk-undo', function (this: HTMLElement) {
      const Section = Find(this);
      if (!Section) return;
      ResetKioskSection(Section, Host.Draft());
      Host.Changed();
    })
    .on('input.bulkKiosk', '.bulk-kiosk-card input[data-field^="V"]', () => Host.Typing())
    .on('focusout.bulkKiosk', '.bulk-kiosk-card input[data-field^="V"]', () => Host.Changed())
    .on('change.bulkKiosk', '.bulk-kiosk-card [data-field]', function (this: HTMLElement) {
      const Key = String($(this).closest('tr').attr('data-metric') || '');
      const Row = Find(this)?.Rows.find((Candidate) => Candidate.Metric.Key === Key);
      const Part = String($(this).attr('data-field')) as KioskPart;
      if (!Row) return;
      const Value = Part === 'On' ? $(this).is(':checked') : String($(this).val() ?? '');
      SetKioskCondition(Row, Part, Host.Draft(), Value);
      Host.Changed();
    });
}
