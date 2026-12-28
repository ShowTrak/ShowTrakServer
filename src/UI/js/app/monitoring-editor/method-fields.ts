// Monitoring method schema → form fields.
//
// Everything about turning a monitoring method's server-declared setting schema
// into DOM: the method picker, one input per setting field (including the chip
// list and conditional-visibility rules), per-field validation, and the "how to
// set this up" info panel. The markup for each field type is built in
// ./field-markup; this module puts it on screen and reads it back.
//
// Extracted from the 1581-line monitoring-editor.ts. This module is a LEAF: it
// knows about the method catalogue and the DOM, and nothing about the editor's
// working state or its save cycle. The one place that needed to reach back (a
// chip input has to push its edit into the editor's working state) is inverted
// through setFieldEditedHandler below rather than imported, so there is no
// import cycle with ../monitoring-editor.
import type { MonitoringSettingOptions } from '@showtrak/protocol';
import { MonitoringMethodsCache, setMonitoringMethodsCache } from '../state';
import { Safe } from '../utils';
import { IsArray } from '@showtrak/protocol/common';
import { BuildMonitoringCheckFieldHtml, BuildMonitoringListChipHtml } from './field-markup';

// Re-exported for the editors that build fields from a schema themselves.
export { BuildMonitoringCheckFieldHtml };

// Called after an edit that this module makes on the user's behalf (adding or
// removing a list chip), so the editor can pull the value into its working
// state and schedule a save. The editor registers its own committer at load;
// until then this is a no-op, which keeps the module usable in isolation.
let onFieldEdited: () => void = () => {};

/** Register the editor's commit function. See the note above. */
// The monitoring editor's two field hosts. Exposed as the default for the
// helpers below so another editor can reuse this renderer by passing its own
// hosts; the emitted HTML and every existing call site are unchanged.
export const MONITORING_FIELD_HOSTS =
  '#MONITORING_CHECK_DYNAMIC_SETTINGS, #MONITORING_CHECK_ADVANCED_SETTINGS';

export function setFieldEditedHandler(handler: () => void): void {
  onFieldEdited = handler;
}

export async function EnsureMonitoringMethodsLoaded() {
  if (Array.isArray(MonitoringMethodsCache) && MonitoringMethodsCache.length) return;
  try {
    setMonitoringMethodsCache((await window.API.GetMonitoringMethods()) || []);
  } catch {
    setMonitoringMethodsCache([]);
  }
}

// Preferred display order for the method-picker <optgroup>s. Groups the server
// reports that aren't listed here are appended in first-seen order, so a new
// group still shows up without a client change.
// Keep in sync with GroupOrder in src/Modules/MonitoringMethods/groups.ts. Groups
// the server reports that aren't listed here are appended in first-seen order.
const METHOD_GROUP_ORDER = [
  'Show Control',
  'Lighting',
  'Sound',
  'Video',
  'Power',
  'Web Services',
  'Other',
];

// Populate the method <select> with methods grouped into <optgroup>s by their
// server-declared Group, ordered by METHOD_GROUP_ORDER. Methods keep their
// registration order within each group.
export function RenderMonitoringMethodOptions($select: JQuery) {
  const Grouped = new Map<string, typeof MonitoringMethodsCache>();
  for (const M of MonitoringMethodsCache) {
    const Group = (M as { Group?: string }).Group || 'Other';
    if (!Grouped.has(Group)) Grouped.set(Group, []);
    Grouped.get(Group)!.push(M);
  }
  const Ordered = [
    ...METHOD_GROUP_ORDER.filter((g) => Grouped.has(g)),
    ...Array.from(Grouped.keys()).filter((g) => !METHOD_GROUP_ORDER.includes(g)),
  ];
  for (const Group of Ordered) {
    const Methods = Grouped.get(Group) || [];
    const Options = Methods.map(
      (M) => `<option value="${Safe(M.ID)}">${Safe(M.Name)}</option>`
    ).join('');
    // A single ungrouped bucket ("Other") renders flat, without an optgroup.
    if (Group === 'Other' && Ordered.length === 1) {
      $select.append(Options);
    } else {
      $select.append(`<optgroup label="${Safe(Group)}">${Options}</optgroup>`);
    }
  }
}

// Append the current text-input value to a 'list' field as a chip: validate
// against the field's item type, dedupe, then re-run conditional visibility +
// commit so the change auto-saves. Called from the Add button / Enter handlers.
export function AddMonitoringListChip($list: JQuery) {
  const $input = $list.find('.monitoring-list-input');
  let value = String($input.val() ?? '').trim();
  if (!value) return;
  if ($list.attr('data-item-type') === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) return;
    value = String(n);
  }
  // Typing a device the checklist already offers ticks its box instead.
  const $pick = FindMonitoringListPick($list, value);
  if ($pick) {
    $pick.prop('checked', true);
    $input.val('');
    ApplyMonitoringConditionalVisibility();
    ValidateMonitoringRequiredFields();
    onFieldEdited();
    return;
  }
  const exists = $list
    .find('[data-chip-value]')
    .map((_, e) => $(e).attr('data-chip-value') || '')
    .get()
    .includes(value);
  if (!exists) $list.find('.monitoring-list-chips').append(BuildMonitoringListChipHtml(value));
  $input.val('');
  ApplyMonitoringConditionalVisibility();
  ValidateMonitoringRequiredFields();
  onFieldEdited();
}

// Attach a Bootstrap popover to every note icon in the settings area. Idempotent
// (getOrCreateInstance) so it is safe to call after each re-render.
export function InitMonitoringNotePopovers(HostSelector = MONITORING_FIELD_HOSTS) {
  if (typeof bootstrap === 'undefined' || !bootstrap.Popover) return;
  $(HostSelector)
    .find('.monitoring-note')
    .each(function () {
      bootstrap.Popover.getOrCreateInstance(this, {
        container: 'body',
        html: false,
        customClass: 'SHOWTRAK_MON_POPOVER',
      });
    });
}

// Let go of the note popovers under `Root`. Bootstrap 5.0 keeps every popover
// it creates (and, inside a modal, a hide handler on that modal) until it is
// disposed, and disposal has to happen while the element is still in the modal
// for that handler to come off. Call before replacing the markup they sit in.
export function DisposeMonitoringNotePopovers(Root: Element | null | undefined) {
  if (!Root || typeof bootstrap === 'undefined' || !bootstrap.Popover) return;
  for (const El of Array.from(Root.querySelectorAll('.monitoring-note'))) {
    const Instance = bootstrap.Popover.getInstance(El);
    if (Instance) Instance.dispose();
  }
}

// Read a settings field's current value from the DOM as a comparable string.
// Booleans normalise to 'true' / 'false' to match how VisibleWhen values are
// serialised into the wrapper's data attribute.
//
// Looked up inside the hosts being evaluated first: the monitoring editor and
// a FreeKiosk terminal's form both draw schema fields with MON_DYN_ ids, and a
// document-wide lookup would read whichever copy of a shared key came first.
function ReadMonitoringFieldValue(Key: string, $Scope?: JQuery<HTMLElement>): string | null {
  const Escaped = Key.replace(/"/g, '\\"');
  const $scoped = $Scope ? $Scope.find(`[id="MON_DYN_${Escaped}"]`) : $();
  const $el = $scoped.length ? $scoped.first() : $(`#MON_DYN_${Escaped}`);
  if (!$el.length) {
    // 'list' fields aren't keyed by MON_DYN_ id; locate the container by data-key.
    const $scopedList = $Scope ? $Scope.find(`.monitoring-list[data-key="${Escaped}"]`) : $();
    const $list = $scopedList.length
      ? $scopedList.first()
      : $(`.monitoring-list[data-key="${Escaped}"]`);
    if ($list.length) {
      return $list
        .find('[data-chip-value]')
        .map((_, e) => $(e).attr('data-chip-value') || '')
        .get()
        .join(',');
    }
    return null;
  }
  if ($el.attr('data-type') === 'boolean') return $el.is(':checked') ? 'true' : 'false';
  return String($el.val());
}

// Validate a single required field: flag it invalid (red outline) only once the
// user has touched it (standard practice: never outline a pristine field) and it
// is empty. Non-required fields, and hidden conditional fields, are left alone.
export function ValidateMonitoringField(El: HTMLElement) {
  const $el = $(El);
  if ($el.attr('data-required') == null) return;
  // A conditionally-hidden field is not currently in play, so never flag it.
  if ($el.closest('.monitoring-field-wrap').hasClass('d-none')) {
    $el.removeClass('is-invalid');
    return;
  }
  const Touched = $el.hasClass('mon-touched');
  const Empty = String($el.val() ?? '').trim() === '';
  $el.toggleClass('is-invalid', Touched && Empty);
}

// Re-validate every required field currently rendered (used after a change so a
// field that gates another's visibility can settle first).
export function ValidateMonitoringRequiredFields(HostSelector = MONITORING_FIELD_HOSTS) {
  $(HostSelector)
    .find('[data-required]')
    .each(function () {
      ValidateMonitoringField(this);
    });
}

// Show/hide conditional fields based on the current value of the field each one
// depends on. Called after render and on every settings change so gated inputs
// (e.g. a threshold behind an "enable" toggle) appear and disappear live.
// Name each channel checkbox after its 'names' field: what is typed there, or
// the box's default (e.g. Channel 3). Runs on every edit, alongside visibility.
export function RefreshMonitoringChannelPickerNames(HostSelector = MONITORING_FIELD_HOSTS) {
  const $hosts = $(HostSelector);
  $hosts.find('.monitoring-channels-name').each(function () {
    const El = this as HTMLElement;
    const NamesKey = El.dataset.namesKey || '';
    const Typed = NamesKey
      ? String(
          $hosts
            .find(
              `.monitoring-names[data-key="${NamesKey.replace(/"/g, '\\"')}"] .monitoring-names-input`
            )
            .eq(Number(El.dataset.index))
            .val() || ''
        ).trim()
      : '';
    const Name = Typed || El.dataset.default || '';
    if (El.textContent !== Name) El.textContent = Name;
  });
}

export function ApplyMonitoringConditionalVisibility(HostSelector = MONITORING_FIELD_HOSTS) {
  const $hosts = $(HostSelector);
  RefreshMonitoringChannelPickerNames(HostSelector);

  $hosts.find('.monitoring-field-wrap[data-visible-when-key]').each(function () {
    const $wrap = $(this);
    const Key = $wrap.attr('data-visible-when-key') || '';
    const Expected = $wrap.attr('data-visible-when-value');
    const Actual = ReadMonitoringFieldValue(Key, $hosts);
    $wrap.toggleClass('d-none', String(Expected) !== String(Actual));
  });

  // The multi-condition form: every condition must hold for the field to show.
  $hosts.find('.monitoring-field-wrap[data-visible-when]').each(function () {
    const $wrap = $(this);
    let Conditions: Array<{ Key?: string; Equals?: unknown; In?: unknown[] }> = [];
    try {
      const Parsed: unknown = JSON.parse($wrap.attr('data-visible-when') || '[]');
      // The attribute is this editor's own markup (the field's VisibleWhen).
      if (IsArray(Parsed)) Conditions = Parsed as typeof Conditions;
    } catch {
      // A malformed attribute should leave the field visible rather than hide a
      // control the operator needs with no way to get it back.
      return;
    }
    const Visible = Conditions.every((Condition) => {
      if (!Condition || !Condition.Key) return true;
      const Actual = String(ReadMonitoringFieldValue(Condition.Key, $hosts));
      if (Array.isArray(Condition.In)) {
        return Condition.In.some((Candidate) => String(Candidate) === Actual);
      }
      return String(Condition.Equals) === Actual;
    });
    $wrap.toggleClass('d-none', !Visible);
  });
}

export function RenderMonitoringCheckDynamicSettings(
  MethodID: unknown,
  CurrentSettings: Record<string, unknown>
) {
  const Method = MonitoringMethodsCache.find((m) => m.ID === MethodID);
  const $host = $('#MONITORING_CHECK_DYNAMIC_SETTINGS');
  const $advHost = $('#MONITORING_CHECK_ADVANCED_SETTINGS');
  $host.empty();
  $advHost.empty();
  if (!Method || !Array.isArray(Method.Settings) || !Method.Settings.length) return;
  const Cur: Record<string, unknown> = CurrentSettings || {};
  for (const Field of Method.Settings) {
    const Val = Cur[Field.Key] !== undefined ? Cur[Field.Key] : Field.Default;
    const Html = BuildMonitoringCheckFieldHtml(Field, Val);
    // Fields flagged Advanced live in the collapsed "Advanced" section; the rest
    // render inline under the address.
    if (Field.Advanced) {
      $advHost.append(Html);
    } else {
      $host.append(Html);
    }
  }
  InitMonitoringNotePopovers();
  ApplyMonitoringConditionalVisibility();
}

// The settings to carry over when a check's type is changed from `From` to `To`:
// all of them, but a port that is still the old type's default becomes the new
// type's default. A port the operator typed stays.
export function SettingsForNewMethod(
  From: unknown,
  To: unknown,
  Settings: Record<string, unknown>
): Record<string, unknown> {
  const DefaultPort = (MethodID: unknown) =>
    MonitoringMethodsCache.find((m) => m.ID === MethodID)?.Settings?.find((f) => f.Key === 'Port')
      ?.Default ?? null;
  if (!('Port' in Settings) || (Settings.Port ?? null) !== DefaultPort(From)) return Settings;
  return { ...Settings, Port: DefaultPort(To) ?? undefined };
}

// Show or hide the static Address and Degraded Threshold fields based on the
// selected method's declared capabilities (server-defined on each method module).
// Methods that ignore the target Address (e.g. network-wide NDI discovery) hide
// the Address input; passive presence checks with no round-trip latency hide the
// latency-based Degraded Threshold. Both default to shown for unknown methods.
export function ApplyMonitoringMethodCapabilities(MethodID: unknown) {
  const Method = MonitoringMethodsCache.find((m) => m.ID === MethodID);
  const UsesAddress = !Method || Method.UsesAddress !== false;
  const SupportsLatency = !Method || Method.SupportsLatencyThreshold !== false;
  $('#MONITORING_CHECK_ADDRESS_FIELD').toggleClass('d-none', !UsesAddress);
  $('#MONITORING_CHECK_DEGRADED_THRESHOLD_FIELD').toggleClass('d-none', !SupportsLatency);
}

// Render the "how to set this up" panel below the method picker for the selected
// check type. Content comes from the method's public Info shape (server-defined);
// every value is escaped before display. Hidden when the method has no Info.
export function RenderMonitoringCheckInfo(MethodID: unknown) {
  const $host = $('#MONITORING_CHECK_INFO');
  if (!$host.length) return;
  const Method = MonitoringMethodsCache.find((m) => m.ID === MethodID);
  const Info = Method && Method.Info;
  if (!Info || !Info.Summary) {
    $host.addClass('d-none').empty();
    return;
  }

  const Title = (Method && Method.Name) || 'About this check';
  let html =
    `<div class="monitoring-check-info-title">${Safe(Title)}</div>` +
    `<div class="text-light small mt-1">${Safe(Info.Summary)}</div>`;

  if (Array.isArray(Info.Setup) && Info.Setup.length) {
    html +=
      '<ul class="text-muted small mb-0 mt-2 ps-3 d-grid gap-1">' +
      Info.Setup.map((step) => `<li>${Safe(step)}</li>`).join('') +
      '</ul>';
  }

  // Documentation / reference links render as buttons that open in the default
  // browser (via the OpenExternalUrl IPC handler, which enforces http/https).
  if (Array.isArray(Info.Links) && Info.Links.length) {
    html +=
      '<div class="monitoring-check-info-links d-flex flex-wrap gap-2 mt-3">' +
      Info.Links.map(
        (link) =>
          `<button type="button" class="btn btn-sm btn-ghost text-light MONITORING_INFO_LINK" data-url="${Safe(
            link.Url
          )}"><i class="bi bi-box-arrow-up-right me-1"></i>${Safe(link.Label)}</button>`
      ).join('') +
      '</div>';
  }

  $host.html(html).removeClass('d-none');
}

export function CollectMonitoringCheckDynamicSettings(
  HostSelector = MONITORING_FIELD_HOSTS
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  $(HostSelector)
    .find('[data-key]')
    .each(function () {
      const $el = $(this);
      const key = $el.attr('data-key') || '';
      const type = $el.attr('data-type');
      if (type === 'boolean') {
        out[key] = $el.is(':checked');
      } else if (type === 'number') {
        // A cleared box is not a zero: the server puts the default back for null.
        const text = String($el.val() ?? '').trim();
        const n = Number(text);
        out[key] = text && Number.isFinite(n) ? n : null;
      } else if (type === 'channels') {
        out[key] = $el
          .find('.monitoring-channels-box:checked')
          .map((_, e) => String($(e).val() || ''))
          .get();
      } else if (type === 'names') {
        out[key] = $el
          .find('.monitoring-names-input')
          .map((_, e) => String($(e).val() || '').trim())
          .get();
      } else if (type === 'list') {
        out[key] = ReadMonitoringListValues($el);
      } else {
        out[key] = $el.val();
      }
    });
  return out;
}

export function ResolveMonitoringMethodHint(Hint: unknown) {
  const normalized = String(Hint || '')
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  const preferred = [normalized];
  if (normalized === 'web') preferred.push('http', 'https');
  if (normalized === 'http' || normalized === 'https') preferred.push('http-json', 'http', 'https');
  if (normalized === 'tcp') preferred.push('tcp-port');
  for (const candidate of preferred) {
    const match = MonitoringMethodsCache.find((m) => String(m.ID).toLowerCase() === candidate);
    if (match) return match.ID;
  }
  return null;
}

// --- Device checklists ('list' fields with FromDevice) ------------------------
// The device's own items (a UniFi site's switches and access points) as a
// checkbox each, above the chips. A ticked box stores its value exactly as a
// typed chip would, so the setting stays a string[]; values the device did not
// report stay as chips, so nothing typed is ever lost.

// Case and separators ignored, so 'AA-BB-…' matches 'aa:bb:…'.
function MatchKey(Value: unknown): string {
  return String(Value == null ? '' : Value)
    .trim()
    .toLowerCase()
    .replace(/[\s:._-]/g, '');
}

// The values a 'list' field holds: ticked device boxes, then typed chips.
function ReadMonitoringListValues($list: JQuery): string[] {
  const Picked = $list
    .find('.monitoring-list-pick:checked')
    .map((_, e) => String($(e).val() || ''))
    .get();
  const Chips = $list
    .find('[data-chip-value]')
    .map((_, e) => $(e).attr('data-chip-value') || '')
    .get();
  return Array.from(new Set([...Picked, ...Chips])).filter((v) => v !== '');
}

// The checkbox for the item a typed or stored value names (its value or an
// alias such as the device name), or null.
function FindMonitoringListPick($list: JQuery, Value: string): JQuery | null {
  const Key = MatchKey(Value);
  if (!Key) return null;
  let Found: JQuery | null = null;
  $list.find('.monitoring-list-pick').each(function () {
    // The aliases are this editor's own markup: a JSON array of strings.
    const Aliases = JSON.parse($(this).attr('data-aliases') || '[]') as unknown[];
    const Keys = [String($(this).val() || ''), ...Aliases];
    if (Keys.some((K) => MatchKey(K) === Key)) {
      Found = $(this);
      return false;
    }
    return undefined;
  });
  return Found;
}

const PICK_FILTER_MIN = 8;

// Fill each device checklist from the check's latest SettingOptions. A key the
// payload does not carry leaves its list alone (the check has not run yet, or
// the last run failed); an unchanged set is skipped so a background refresh
// never disturbs someone mid-edit.
export function ApplyMonitoringSettingOptions(
  Options: MonitoringSettingOptions | null | undefined,
  HostSelector = MONITORING_FIELD_HOSTS
) {
  if (!Options || typeof Options !== 'object') return;
  $(HostSelector)
    .find('.monitoring-list[data-from-device]')
    .each(function () {
      const $list = $(this);
      const Key = $list.attr('data-key') || '';
      const Items = Options[Key];
      if (!Array.isArray(Items)) return;
      const Sig = JSON.stringify(Items);
      if ($list.attr('data-options-sig') === Sig) return;
      $list.attr('data-options-sig', Sig);

      const Current = ReadMonitoringListValues($list);
      const Claimed = new Set<string>();
      const Boxes = Items.map((Item) => {
        const Keys = [Item.value, ...(Item.aliases || [])].map(MatchKey);
        const Ticked = Current.filter((V) => Keys.includes(MatchKey(V)));
        Ticked.forEach((V) => Claimed.add(V));
        return `<label class="monitoring-list-pick-item" data-filter="${Safe(
          [Item.label, Item.value, Item.detail || ''].join(' ').toLowerCase()
        )}">
            <input type="checkbox" class="form-check-input monitoring-list-pick" value="${Safe(
              Item.value
            )}" data-aliases="${Safe(JSON.stringify(Item.aliases || []))}" ${Ticked.length ? 'checked' : ''} />
            <span class="monitoring-list-pick-text">
              <span class="monitoring-list-pick-label">${Safe(Item.label)}</span>
              ${Item.detail ? `<span class="monitoring-list-pick-detail">${Safe(Item.detail)}</span>` : ''}
            </span>
          </label>`;
      }).join('');

      const Filter =
        Items.length >= PICK_FILTER_MIN
          ? `<input type="search" class="form-control form-control-sm monitoring-list-pick-filter mb-1" placeholder="Filter…" aria-label="Filter" />`
          : '';
      const Body = Items.length
        ? `${Filter}<div class="monitoring-list-pick-grid">${Boxes}</div>`
        : '<div class="text-muted small fst-italic">The device reported none.</div>';
      $list.find('.monitoring-list-picks').html(Body);

      // Stored values the device did not report stay as removable chips.
      const Rest = Current.filter((V) => !Claimed.has(V));
      $list
        .find('.monitoring-list-chips')
        .html(Rest.map((V) => BuildMonitoringListChipHtml(V)).join(''));
    });
}

// Narrow a device checklist to the items whose name, value or detail contains
// the filter text. Display only; nothing is saved.
export function FilterMonitoringListPicks($filter: JQuery) {
  const Text = String($filter.val() || '')
    .trim()
    .toLowerCase();
  $filter
    .closest('.monitoring-list')
    .find('.monitoring-list-pick-item')
    .each(function () {
      const Haystack = $(this).attr('data-filter') || '';
      $(this).toggleClass('d-none', !!Text && !Haystack.includes(Text));
    });
}
