// Edit several things at once: the window behind "Edit N Targets" in the
// right-click menu, in Edit mode.
//
// It offers what the selected things' own editors offer, minus what only makes
// sense for one (names, addresses, keys). A setting they do not share starts out
// empty and says what the values are; only what the operator touches is saved.
// Nothing is sent before Save, which then updates each thing over its editor's
// own channel (./lib/bulk-edit-plan, ./lib/bulk-edit-save).
import type { ClientServiceView, ClientVariableView } from '@showtrak/protocol';
import { ConfirmationDialog, Notify } from './selection-init';
import { LoadGroups, LoadInheritedGrace, LoadVariables } from './client-info-edit-state';
import { CloseAllModals } from './modals';
import { LoadFreeKioskCatalogues } from './freekiosk';
import { EffectiveFreeKioskSettings } from './freekiosk-monitoring';
import { LoadGlobalFailureThreshold } from './monitoring-editor/failure-threshold';
import {
  DisposeMonitoringNotePopovers,
  EnsureMonitoringMethodsLoaded,
  InitMonitoringNotePopovers,
  RefreshMonitoringChannelPickerNames,
} from './monitoring-editor/method-fields';
import {
  AllClients,
  AppMode,
  Capabilities,
  DummyClients,
  FreeKioskMetricCatalogCache,
  FreeKioskTerminals,
  MonitoringMethodsCache,
  MonitoringTargets,
  ScriptList,
  Tags,
} from './state';
import { HandleNonFatalError, Safe } from './utils';
import { BindBulkFields, BulkSectionHtml, FillBulkFields, SyncBulkFields } from './bulk-edit-form';
import {
  BindKioskPane,
  KioskPaneHtml,
  SyncKioskPane,
  type KioskPaneHost,
} from './bulk-edit-kiosk-pane';
import {
  BindMonitoringPane,
  RenderMonitoringPane,
  ResetMonitoringPane,
  type MonitoringPaneHost,
} from './bulk-edit-monitoring-pane';
import type { BulkField } from './lib/bulk-edit-fields';
import { CollectBulkItems, type BulkItem } from './lib/bulk-edit-items';
import {
  BulkEditError,
  DropDoneEdits,
  PlanBulkEdit,
  TagEntities,
  type BulkEdits,
  type BulkPlanInput,
} from './lib/bulk-edit-plan';
import { SaveBulkJobs, type BulkFailure } from './lib/bulk-edit-save';
import {
  BulkEditTitle,
  IsSingleMonitor,
  ResolveBulkTargets,
  type BulkTargets,
} from './lib/bulk-edit-selection';
import {
  CheckSections,
  CheckTypes,
  ClientSections,
  DummySections,
  GroupField,
  KioskMonitoringSections,
  KioskSections,
  MonitorSections,
  VariableSections,
  type BulkCatalogues,
  type BulkSection,
} from './lib/bulk-edit-settings';
import { LostItems, type LostItem } from './lib/bulk-edit-monitoring';
import { CycleTag, SummariseTag } from './lib/bulk-edit-tags';
import { closeModal, openModal } from './lib/modal';
import { CancelConfirmation } from './lib/toasts';
import { ScriptColourHex } from './lib/script-colours';
import { TagBadgeLabel } from './lib/tag-badges';
import { Wait } from './lib/wait';
import { buildModalHeader } from '@showtrak/protocol/ui/modal-header';

const MODAL_ID = 'SHOWTRAK_MODAL_BULK_EDIT';
const CONTENT = '#BULK_EDIT_CONTENT';

interface Tab {
  Key: string;
  Title: string;
  Sections: BulkSection[];
}

interface Session {
  Selection: string[];
  Title: string;
  Targets: BulkTargets;
  From: BulkCatalogues;
  Services: Map<string, ClientServiceView[]>;
  /** The one kind of check shown, or null for all of them. */
  CheckType: string | null;
  Edits: BulkEdits;
  Tabs: Tab[];
  ActiveTab: string;
  Fields: BulkField[];
  Items: BulkItem[];
  Saving: boolean;
}

let Open: Session | null = null;
let Bound = false;

/** How long to wait for the lists that show what a save did. */
const SETTLE_MS = 1000;
const MONITORING_TAB = 'monitoring';
const KIOSK_MONITORING_TAB = 'freekiosk-monitoring';

function CurrentTargets(Selection: readonly string[]): BulkTargets {
  return ResolveBulkTargets(
    Selection,
    {
      Clients: AllClients,
      Monitors: MonitoringTargets,
      Dummies: DummyClients,
      Kiosks: FreeKioskTerminals,
    },
    Capabilities
  );
}

/** The menu row's title for a selection, or null when it cannot be edited together. */
export function BulkEditTitleFor(Selection: readonly string[]): string | null {
  return AppMode === 'EDIT' ? BulkEditTitle(CurrentTargets(Selection)) : null;
}

// --- Loading ------------------------------------------------------------------------

async function LoadAllVariables(
  Targets: BulkTargets
): Promise<Map<string, readonly ClientVariableView[]>> {
  const Lists = await Promise.all(Targets.Clients.map((Client) => LoadVariables(Client.UUID)));
  return new Map(Targets.Clients.map((Client, Index) => [Client.UUID, Lists[Index]!]));
}

async function LoadCatalogues(Targets: BulkTargets): Promise<BulkCatalogues> {
  const [Groups, InheritedGrace, GlobalFailureThreshold, Variables] = await Promise.all([
    LoadGroups(),
    LoadInheritedGrace(),
    LoadGlobalFailureThreshold(),
    LoadAllVariables(Targets),
    EnsureMonitoringMethodsLoaded(),
    Targets.Kiosks.length && !FreeKioskMetricCatalogCache ? LoadFreeKioskCatalogues() : null,
  ]);
  return {
    Groups,
    Scripts: ScriptList,
    InheritedGrace,
    GlobalFailureThreshold,
    Variables,
    Methods: MonitoringMethodsCache,
    FreeKiosk: FreeKioskMetricCatalogCache,
  };
}

/** The tabs that have something for these targets, with their fields. */
function BuildTabs(Targets: BulkTargets, From: BulkCatalogues, CheckType: string | null): Tab[] {
  // One monitor on its own was opened for its checks.
  if (IsSingleMonitor(Targets)) {
    return [{ Key: 'checks', Title: 'Checks', Sections: CheckSections(Targets, From, CheckType) }];
  }
  const Group = GroupField(Targets, From.Groups);
  const Tabs: Tab[] = [
    {
      Key: 'general',
      Title: 'General',
      Sections: [{ Title: 'General', Fields: Group ? [Group] : [] }],
    },
    { Key: 'clients', Title: 'Clients', Sections: ClientSections(Targets, From) },
    { Key: 'variables', Title: 'Variables', Sections: VariableSections(Targets, From) },
    // Beside monitors, "Monitoring" alone would not say whose.
    {
      Key: MONITORING_TAB,
      Title: Targets.Clients.length === Targets.Count ? 'Monitoring' : 'Client Monitoring',
      Sections: [],
    },
    { Key: 'monitors', Title: 'Monitors', Sections: MonitorSections(Targets, From) },
    { Key: 'checks', Title: 'Checks', Sections: CheckSections(Targets, From, CheckType) },
    { Key: 'dummies', Title: 'Dummy Clients', Sections: DummySections(Targets) },
    { Key: 'freekiosk', Title: 'FreeKiosk', Sections: KioskSections(Targets, From) },
    {
      Key: KIOSK_MONITORING_TAB,
      Title: 'FreeKiosk Monitoring',
      Sections: KioskMonitoringSections(Targets, From),
    },
  ];
  return Tabs.filter((Tab) =>
    Tab.Key === MONITORING_TAB
      ? Targets.Clients.length > 0
      : Tab.Sections.some((Section) => Section.Fields.length > 0)
  );
}

/** Work everything out again from what the server holds now. The edits stay. */
function Rebuild(Of: Session): void {
  Of.Targets = CurrentTargets(Of.Selection);
  Of.Tabs = BuildTabs(Of.Targets, Of.From, Of.CheckType);
  Of.Fields = Of.Tabs.flatMap((Tab) => Tab.Sections.flatMap((Section) => Section.Fields));
  Of.Items = CollectBulkItems(Of.Targets.Clients, Of.Services);
  if (!Of.Tabs.some((Tab) => Tab.Key === Of.ActiveTab)) Of.ActiveTab = Of.Tabs[0]?.Key ?? '';
}

function PlanInput(Of: Session): BulkPlanInput {
  const { Targets, Fields, Items, Edits } = Of;
  return { Targets, Fields, Items, Tags, Edits };
}

/** Open the window for a selection. */
export async function OpenBulkEdit(Selection: readonly string[]): Promise<void> {
  EnsureBound();
  const Targets = CurrentTargets(Selection);
  const Title = BulkEditTitle(Targets);
  if (!Title || AppMode !== 'EDIT') return;
  await CloseAllModals();
  const From = await LoadCatalogues(Targets);
  // The mode may have changed, or another window opened, while that loaded.
  if (AppMode !== 'EDIT') return;
  ResetMonitoringPane();
  const Next: Session = {
    Selection: [...Selection],
    Title,
    Targets,
    From,
    Services: new Map(),
    CheckType: null,
    Edits: { Settings: new Map(), Tags: new Map(), Items: new Map() },
    Tabs: [],
    ActiveTab: 'general',
    Fields: [],
    Items: [],
    Saving: false,
  };
  Rebuild(Next);
  Open = Next;
  ShowFailures([]);
  RenderWindow();
  openModal(MODAL_ID);
}

/**
 * Leaving Edit mode closes the window: everything in it is an edit. Called on
 * every mode change. A save under way finishes.
 */
export function ApplyBulkEditMode(): void {
  if (!Open || AppMode === 'EDIT') return;
  if (!Open.Saving && HasChanges(Open)) {
    void Notify('Discarded unsaved changes to the selected targets.', 'warning');
  }
  // Its question goes with it.
  CancelConfirmation();
  closeModal(MODAL_ID);
}

/** The close button, Escape or a click beside the window: ask before edits are lost. */
async function RequestClose(): Promise<void> {
  // After Escape the focus is still in the box that was typed in, its value not yet taken.
  document.getElementById(MODAL_ID)?.focus();
  const Of = Open;
  if (Of && !Of.Saving && HasChanges(Of)) {
    const Confirmed = await ConfirmationDialog(
      'Closing discards your unsaved changes to the selected targets. Continue?',
      { ConfirmLabel: 'Discard and Close' }
    );
    if (!Confirmed || Open !== Of) return;
  }
  closeModal(MODAL_ID);
}

// --- Drawing ------------------------------------------------------------------------

function CheckTypeHtml(Of: Session): string {
  const Types = CheckTypes(Of.Targets, Of.From);
  if (Types.length < 2) return '';
  const Options = [
    `<option value="">All types (${Of.Targets.Checks.length})</option>`,
    ...Types.map(
      (Type) =>
        `<option value="${Safe(Type.Method)}" ${Type.Method === Of.CheckType ? 'selected' : ''}>${Safe(Type.Name)} (${Type.Count})</option>`
    ),
  ];
  return `
    <div class="form-floating">
      <select class="form-select" id="BULK_EDIT_CHECK_TYPE">${Options.join('')}</select>
      <label for="BULK_EDIT_CHECK_TYPE">Check Type</label>
    </div>
    ${Of.CheckType ? '' : '<div class="text-sm text-secondary text-start">Choose a type to edit its own settings.</div>'}`;
}

const TAGS_HTML = `
  <div class="d-grid gap-2 bulk-tags">
    <div class="rounded-3 p-2 bg-ghost-light"><h6 class="mb-0">Tags</h6></div>
    <div class="tag-picker-list" id="BULK_EDIT_TAGS"></div>
  </div>`;

/** Tags are client management, whatever carries them. */
const CanTag = (Of: Session) => Capabilities.canManageClients && TagEntities(Of.Targets).length > 0;

function PaneHtml(Of: Session, Tab: Tab): string {
  const Sections =
    Tab.Key === KIOSK_MONITORING_TAB
      ? [KioskPaneHtml(KioskHost)]
      : Tab.Sections.map((Section) => BulkSectionHtml(Section, Of.Edits.Settings));
  return `
    <div class="bulk-pane d-grid gap-2" data-bulk-tab="${Safe(Tab.Key)}" role="tabpanel">
      ${Tab.Key === 'checks' ? CheckTypeHtml(Of) : ''}
      ${Sections.join('')}
      ${Tab.Key === 'general' && CanTag(Of) ? TAGS_HTML : ''}
    </div>`;
}

const Pane = (Key: string) => $(`${CONTENT} .bulk-pane[data-bulk-tab="${Key}"]`);

function RenderTags(Of: Session): void {
  const Entities = TagEntities(Of.Targets);
  const Html = Tags.map((Tag) => {
    const Summary = SummariseTag(Tag, Entities, Tags, Of.Edits.Tags);
    const Label = TagBadgeLabel(Tag);
    const Changed = Of.Edits.Tags.has(Tag.TagID);
    const Classes = [
      'tag-picker-chip',
      Summary.State === 'on' ? 'is-on' : '',
      Summary.State === 'some' ? 'is-some' : '',
      Summary.Locked ? 'is-locked' : '',
      Changed ? 'is-changed' : '',
    ];
    const Title = Summary.Locked
      ? `${Label} applies through a group, another tag or all clients; edit it in the Tag Manager`
      : `${Label}: on ${Summary.Count} of ${Summary.Total}`;
    const Pressed = Summary.State === 'some' ? 'mixed' : String(Summary.State === 'on');
    return `
      <button type="button" class="${Classes.filter(Boolean).join(' ')}" data-tagid="${Safe(Tag.TagID)}"
        aria-pressed="${Pressed}" title="${Safe(Title)}" ${Summary.Locked ? 'disabled' : ''}
        style="--tag-colour: ${Safe(ScriptColourHex(Tag.Colour))}">
        <i class="bi bi-${Safe(Tag.Icon || 'tag')}" aria-hidden="true"></i>
        <span class="tag-picker-chip-label">${Safe(Label)}</span>
        ${Summary.State === 'some' ? `<span class="tag-picker-chip-via">${Summary.Count} OF ${Summary.Total}</span>` : ''}
      </button>`;
  });
  $('#BULK_EDIT_TAGS').html(
    Html.join('') ||
      '<div class="tag-picker-empty">No tags yet. Create one in the Tag Manager.</div>'
  );
}

/** Draw the rail and every pane from scratch. */
function RenderWindow(): void {
  if (!Open) return;
  const Of = Open;
  $('#BULK_EDIT_HEADER')
    .empty()
    .append(
      buildModalHeader({
        title: Of.Title,
        titleId: `${MODAL_ID}_Label`,
        onClose: () => void RequestClose(),
      }).$el
    );
  $('#BULK_EDIT_NAV')
    .toggleClass('d-none', Of.Tabs.length < 2)
    .html(
      Of.Tabs.map(
        (Tab) =>
          `<button type="button" class="settings-nav-item" role="tab" data-bulk-tab-target="${Safe(Tab.Key)}"><span class="settings-nav-item-title">${Safe(Tab.Title)}</span></button>`
      ).join('')
    );
  DisposeMonitoringNotePopovers($(CONTENT)[0]);
  $(CONTENT).html(Of.Tabs.map((Tab) => PaneHtml(Of, Tab)).join(''));
  FillBulkFields($(CONTENT), Of.Fields, Of.Edits.Settings);
  InitMonitoringNotePopovers(CONTENT);
  RenderTags(Of);
  ShowTab(Of.ActiveTab);
  Sync();
}

function ShowTab(Key: string): void {
  if (!Open) return;
  Open.ActiveTab = Key;
  $('#BULK_EDIT_NAV .settings-nav-item').each(function () {
    const Active = $(this).attr('data-bulk-tab-target') === Key;
    $(this).toggleClass('active', Active).attr('aria-selected', String(Active));
  });
  $(`${CONTENT} .bulk-pane`).each(function () {
    $(this).toggleClass('is-inactive-tab', $(this).attr('data-bulk-tab') !== Key);
  });
  // Drawn when first looked at: twenty clients can have hundreds of items.
  if (Key === MONITORING_TAB && !Pane(Key).children().length) {
    RenderMonitoringPane(Pane(Key), MonitoringHost);
  }
}

function HasChanges(Of: Session): boolean {
  return PlanBulkEdit(PlanInput(Of)).length > 0;
}

/** Bring everything on screen in line with the edits. */
function Sync(): void {
  if (!Open) return;
  const { Settings, Tags: TagEdits } = Open.Edits;
  SyncBulkFields($(CONTENT), Open.Fields, Settings);
  SyncKioskPane(Pane(KIOSK_MONITORING_TAB), KioskHost);
  RefreshMonitoringChannelPickerNames(CONTENT);
  const Error = BulkEditError(PlanInput(Open));
  const Ready = !Open.Saving && !Error && HasChanges(Open);
  $('#BULK_EDIT_SAVE')
    .prop('disabled', !Ready)
    .attr('title', Error ?? null);
  // Which tabs hold a change, so none is forgotten behind another.
  const Edited = new Set(
    Open.Tabs.filter((Tab) =>
      Tab.Sections.some((Section) => Section.Fields.some((Field) => Settings.has(Field.ID)))
    ).map((Tab) => Tab.Key)
  );
  if (TagEdits.size) Edited.add('general');
  if (PlanBulkEdit({ ...PlanInput(Open), Fields: [], Tags: [] }).length) Edited.add(MONITORING_TAB);
  $('#BULK_EDIT_NAV .settings-nav-item').each(function () {
    $(this).toggleClass('is-edited', Edited.has(String($(this).attr('data-bulk-tab-target'))));
  });
}

/**
 * While a limit is typed, so that pressing Save right after it takes one click:
 * leaving the box takes the limit, and Sync has the last word.
 */
function AllowSave(): void {
  if (Open && !Open.Saving) $('#BULK_EDIT_SAVE').prop('disabled', false);
}

function ShowFailures(Failures: readonly BulkFailure[]): void {
  const Shown = Failures.length > 0;
  $('#BULK_EDIT_FAILURES')
    .toggleClass('d-none', !Shown)
    .html(
      Shown
        ? `<h6 class="mb-1">Failed to save ${Failures.length === 1 ? 'one change' : `${Failures.length} changes`}</h6>
           <ul>${Failures.map((Failure) => `<li><strong>${Safe(Failure.Name)}:</strong> ${Safe(Failure.Error)}</li>`).join('')}</ul>`
        : ''
    );
}

// --- Saving --------------------------------------------------------------------------

function ShowProgress(Of: Session, Done: number, Total: number): void {
  if (Open !== Of) return;
  $('#BULK_EDIT_SAVE').text(Of.Saving ? `Saving ${Done} of ${Total}…` : 'Save');
}

async function Save(): Promise<void> {
  if (!Open || Open.Saving) return;
  const Of = Open;
  if (BulkEditError(PlanInput(Of)) || !HasChanges(Of)) return Sync();
  Of.Saving = true;
  ShowFailures([]);
  $(`#${MODAL_ID}`).addClass('is-saving').find('#BULK_EDIT_LAYOUT').attr('inert', '');
  $('#BULK_EDIT_SAVE').prop('disabled', true).text('Saving…');
  let Failures: BulkFailure[] = [];
  try {
    const Asked = Of.Items;
    await RefreshSession(Of);
    const Lost = LostItems(Asked, Of.Items, Of.Edits.Items);
    Failures = await SaveBulkJobs(PlanBulkEdit(PlanInput(Of)), {
      API: window.API,
      Tags: () => Tags,
      Entities: () => TagEntities(Of.Targets),
      KioskSettings: (UUID) =>
        EffectiveFreeKioskSettings(
          UUID,
          FreeKioskTerminals.find((Kiosk) => Kiosk.UUID === UUID)?.Settings
        ),
      OnProgress: (Done, Total) => ShowProgress(Of, Done, Total),
    });
    if (Failures.length || Lost.length) await SettleSession(Of, Failures);
    Failures.push(...LostFailures(Of, Lost));
  } catch (err) {
    HandleNonFatalError('BulkEdit:Save', err);
    Failures = [{ Name: Of.Title, Error: err instanceof Error ? err.message : String(err) }];
  }
  Of.Saving = false;
  FinishSave(Of, Failures);
}

/** In words, for the clients that are still there. */
function LostFailures(Of: Session, Lost: readonly LostItem[]): BulkFailure[] {
  const Clients = new Map(Of.Targets.Clients.map((Client) => [Client.UUID, Client]));
  return Lost.filter(({ UUID }) => Clients.has(UUID)).map(({ UUID, ClientName, Title }) => ({
    Name: ClientName,
    Error: Clients.get(UUID)!.Online
      ? `${Title} is no longer connected`
      : `${Title} cannot be added while the client is offline`,
  }));
}

/** What other surfaces changed since the window opened, and what a save just did. */
async function RefreshSession(Of: Session): Promise<void> {
  if ([...Of.Edits.Settings.keys()].some((ID) => ID.startsWith('Var_'))) {
    Of.From = { ...Of.From, Variables: await LoadAllVariables(CurrentTargets(Of.Selection)) };
  }
  Rebuild(Of);
}

/**
 * After a save that did not all work: leave only what failed. The server's lists
 * arrive a moment after its answers, so until they do, saved things look undone.
 */
async function SettleSession(Of: Session, Failures: readonly BulkFailure[]): Promise<void> {
  const Failed = new Set(Failures.map((Failure) => Failure.Name)).size;
  const Deadline = Date.now() + SETTLE_MS;
  for (;;) {
    await RefreshSession(Of);
    DropDoneEdits(PlanInput(Of));
    if (PlanBulkEdit(PlanInput(Of)).length <= Failed || Date.now() > Deadline) return;
    await Wait(50);
  }
}

function FinishSave(Of: Session, Failures: BulkFailure[]): void {
  const StillOpen = Open === Of;
  if (StillOpen) {
    $(`#${MODAL_ID}`).removeClass('is-saving').find('#BULK_EDIT_LAYOUT').removeAttr('inert');
    $('#BULK_EDIT_SAVE').text('Save');
  }
  if (!Failures.length) {
    void Notify('Changes saved.', 'success');
    if (StillOpen) closeModal(MODAL_ID);
    return;
  }
  // The window was closed meanwhile: the outcome still has to be told.
  if (!StillOpen) {
    const { Name, Error } = Failures[0]!;
    const More = Failures.length > 1 ? ` (and ${Failures.length - 1} more)` : '';
    void Notify(`Failed to save ${Name}: ${Error}${More}`, 'error');
    return;
  }
  // What is left to do is what failed; Save tries that again.
  RenderWindow();
  ShowFailures(Failures);
}

// --- Handlers -------------------------------------------------------------------------

const MonitoringHost: MonitoringPaneHost = {
  Items: () => Open?.Items ?? [],
  Drafts: () => Open?.Edits.Items ?? new Map(),
  Clients: () => Open?.Targets.Clients ?? [],
  Services: () => Open?.Services ?? new Map(),
  LoadServices: async () => {
    const Of = Open;
    if (!Of) return;
    await Promise.all(
      Of.Targets.Clients.filter((Client) => Client.Online && Client.ServiceStatus).map(
        async (Client) => {
          try {
            Of.Services.set(Client.UUID, (await window.API.GetClientServices(Client.UUID)) ?? []);
          } catch (err) {
            HandleNonFatalError('BulkEdit:LoadServices', err);
            Of.Services.set(Client.UUID, []);
          }
        }
      )
    );
    Of.Items = CollectBulkItems(Of.Targets.Clients, Of.Services);
  },
  Changed: () => Sync(),
  Typing: () => AllowSave(),
};

const KioskHost: KioskPaneHost = {
  Catalogue: () => Open?.From.FreeKiosk ?? null,
  Fields: () => Open?.Fields ?? [],
  Draft: () => Open?.Edits.Settings ?? new Map(),
  Changed: () => Sync(),
  Typing: () => AllowSave(),
};

async function ChangeCheckType(Select: HTMLSelectElement): Promise<void> {
  if (!Open) return;
  const Of = Open;
  const Drafted = [...Of.Edits.Settings.keys()].filter((ID) => ID.startsWith('Check'));
  if (Drafted.length) {
    const Confirmed = await ConfirmationDialog(
      'Choosing another check type discards your unsaved changes to the checks. Continue?',
      { ConfirmLabel: 'Discard and Change' }
    );
    if (Open !== Of) return;
    if (!Confirmed) {
      Select.value = Of.CheckType ?? '';
      return;
    }
  }
  for (const ID of Drafted) Of.Edits.Settings.delete(ID);
  Of.CheckType = Select.value || null;
  Rebuild(Of);
  RenderWindow();
}

function EnsureBound(): void {
  if (Bound) return;
  Bound = true;
  const $Modal = $(`#${MODAL_ID}`);
  $Modal.on('hidden.bs.modal', (Event) => {
    if (Event.target !== $Modal[0]) return;
    Open = null;
    DisposeMonitoringNotePopovers($(CONTENT)[0]);
    $(CONTENT).empty();
    $Modal.removeClass('is-saving').find('#BULK_EDIT_LAYOUT').removeAttr('inert');
    $('#BULK_EDIT_SAVE').text('Save');
  });
  // The window is static, so Escape and a click beside it end up here.
  $Modal.on('hidePrevented.bs.modal', (Event) => {
    if (Event.target !== $Modal[0]) return;
    Event.preventDefault();
    void RequestClose();
  });
  $('#BULK_EDIT_NAV').on('click', '.settings-nav-item', function () {
    ShowTab(String($(this).attr('data-bulk-tab-target') || ''));
    $(CONTENT).scrollTop(0);
  });
  $('#BULK_EDIT_SAVE').on('click', () => void Save());
  BindBulkFields($(CONTENT), {
    Find: (ID) => Open?.Fields.find((Field) => Field.ID === ID) ?? null,
    Draft: () => Open?.Edits.Settings ?? new Map(),
    Changed: () => Sync(),
  });
  BindMonitoringPane($(CONTENT), () => Pane(MONITORING_TAB), MonitoringHost);
  BindKioskPane($(CONTENT), KioskHost);
  $(CONTENT)
    .on('click', '#BULK_EDIT_TAGS .tag-picker-chip:not(.is-locked)', function () {
      if (!Open) return;
      const Tag = Tags.find((Candidate) => Candidate.TagID === Number($(this).attr('data-tagid')));
      if (!Tag) return;
      CycleTag(Tag, TagEntities(Open.Targets), Tags, Open.Edits.Tags);
      RenderTags(Open);
      Sync();
    })
    .on('change', '#BULK_EDIT_CHECK_TYPE', function () {
      void ChangeCheckType(this as HTMLSelectElement);
    });
}
