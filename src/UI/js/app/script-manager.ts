import type { ScriptManagerEntry } from '@showtrak/protocol';
import { closeModal, openModal } from './lib/modal';
import { buildModalHeader } from '@showtrak/protocol/ui/modal-header';
import { HELP_PAGES } from './lib/help-links';
import { OpenHelp } from './help';
import { HandleNonFatalError, Safe } from './utils';
import { CloseAllModals } from './modals';
import { ConfirmationDialog, Notify } from './selection-init';
import { NormalizeIconName, OpenIconPicker } from './icon-picker';
import { SCRIPT_COLOURS, ScriptColourHex } from './lib/script-colours';
import { EnableDragReorder } from './lib/drag-reorder';
import { parseScopeSelection } from './lib/scope-model';
import { bindScopeButton } from './scope-picker';
import { RenderScriptManagerOSChips, SCRIPT_MANAGER_PLATFORMS } from './script-manager-platforms';
import {
  CollectScriptManagerFields,
  OpenScriptManagerEditor,
  RenderScriptManagerIssues,
  RevertScriptManagerEditor,
  ScriptManagerEditingIcon,
  ScriptManagerEditingId,
  ScriptWhitelistConfig,
  ScriptWhitelistSelected,
  SetScriptManagerEditorIcon,
  ShowScriptManagerList,
  ShowScriptManagerTemplates,
  SetScriptManagerEditingId,
} from './script-manager-editor';
// Script Manager (desktop UI)
// - Lists every script discovered in the scripts folder, showing its ID,
//   validity, and the operating systems it has scripts configured for.
// - Supports drag-and-drop reordering of scripts (persisted as Weight).
// - Lets the operator edit each script's configuration via structured fields.
//   Missing/invalid keys are repaired automatically on save by the backend.

// The platform and file helpers live in script-manager-platforms and the editor
// view in script-manager-editor. Re-exported so everything this module exported
// before still resolves from it.
export {
  SCRIPT_MANAGER_PLATFORMS,
  GetScriptManagerPlatformKey,
  NormalizeScriptManagerPath,
  ScriptManagerFileIcon,
  RenderScriptManagerOSChips,
} from './script-manager-platforms';
export {
  ScriptManagerEditingId,
  ScriptManagerOriginal,
  ScriptManagerEditingFiles,
  ScriptManagerEditingIcon,
  SetScriptManagerEditorIcon,
  GetMappedExecutableForCurrentPlatform,
  ShowScriptManagerList,
  ShowScriptManagerEditor,
  ShowScriptManagerTemplates,
  OpenScriptManagerEditor,
  PopulateScriptManagerEditor,
  RenderScriptManagerPlatforms,
  RenderScriptManagerFileList,
  CollectScriptManagerFields,
  RenderScriptManagerIssues,
  HideScriptManagerIssues,
} from './script-manager-editor';

// The colour palette moved to ./lib/script-colours so leaf modules (the tile tag
// badges) can resolve a colour without importing this module. Re-exported here
// because the rest of the renderer imports both names from script-manager.
export { SCRIPT_COLOURS, ScriptColourHex };

// Sample script manifest entry as returned by GetSampleScripts /
// RefreshSampleScripts (opaque `unknown[]` on the wire; narrowed here).
interface SampleScriptEntry {
  id: string;
  name?: string;
  description?: string;
  colour?: number;
  platforms?: Record<string, string>;
}

export let ScriptManagerCache: ScriptManagerEntry[] = [];
export let ScriptManagerSampleCache: SampleScriptEntry[] = [];

export async function OpenScriptManager() {
  await CloseAllModals();
  ShowScriptManagerList();
  await RefreshScriptManagerList();
  openModal('SHOWTRAK_MODAL_SCRIPTMANAGER');
}

export async function RefreshScriptManagerList() {
  try {
    ScriptManagerCache = (await window.API.GetScriptManagerList()) || [];
  } catch (Err) {
    HandleNonFatalError('ScriptManager:List', Err);
    ScriptManagerCache = [];
  }
  RenderScriptManagerList();
}

// Validate a candidate script ID against the schema rules + existing scripts.
// Returns null when valid, otherwise a human-readable reason.
export function ScriptManagerIDError(ID: unknown) {
  const Trimmed = String(ID || '').trim();
  if (!Trimmed) return 'ID is required';
  if (/\s/.test(Trimmed)) return 'ID cannot contain spaces';
  if (!/^[A-Za-z0-9_-]+$/.test(Trimmed))
    return 'ID can only contain letters, numbers, hyphens and underscores';
  const Taken = ScriptManagerCache.some(
    (s) => String(s.id).toLowerCase() === Trimmed.toLowerCase()
  );
  if (Taken) return 'A script with this ID already exists';
  return null;
}

// Create a brand new blank script and open it in the editor.
export async function CreateBlankScript() {
  const Btn = $('#SCRIPT_MANAGER_CREATE');
  Btn.prop('disabled', true);
  const [Err, Result] = await window.API.CreateScript();
  Btn.prop('disabled', false);
  if (Err || !Result || !Result.id) {
    Notify(`Failed to create script: ${Err || 'unknown error'}`, 'error');
    return;
  }
  await RefreshScriptManagerList();
  Notify('Blank script created.', 'success');
  OpenScriptManagerEditor(Result.id);
}

export async function OpenScriptManagerTemplates() {
  ShowScriptManagerTemplates();
  const Container = document.getElementById('SCRIPT_MANAGER_TEMPLATES_LIST') as HTMLElement;
  Container.innerHTML =
    '<div class="p-3 rounded bg-ghost text-center text-muted">Loading sample scripts...</div>';
  await RefreshScriptManagerTemplates(false);
}

export async function RefreshScriptManagerTemplates(Force: boolean) {
  try {
    const [Err, List] = Force
      ? await window.API.RefreshSampleScripts()
      : await window.API.GetSampleScripts();
    if (Err) {
      Notify(`Failed to load sample scripts: ${Err}`, 'error');
      ScriptManagerSampleCache = ScriptManagerSampleCache || [];
    } else {
      ScriptManagerSampleCache = (List || []) as SampleScriptEntry[];
    }
  } catch (Err) {
    HandleNonFatalError('ScriptManager:Templates', Err);
    ScriptManagerSampleCache = [];
  }
  RenderScriptManagerTemplates();
}

export function GenerateTemplatePlaceholderID() {
  const Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let Candidate = '';
  do {
    Candidate = 'Script';
    for (let Index = 0; Index < 6; Index += 1) {
      Candidate += Alphabet[Math.floor(Math.random() * Alphabet.length)];
    }
  } while (ScriptManagerIDError(Candidate));
  return Candidate;
}

export async function CreateScriptFromTemplateWithGeneratedID(
  SampleID: string
): Promise<
  [string | null, { id?: string; conflict?: boolean; ok?: boolean; errors?: string[] } | null]
> {
  const MaxAttempts = 10;
  for (let Attempt = 0; Attempt < MaxAttempts; Attempt += 1) {
    const DesiredID = GenerateTemplatePlaceholderID();
    const [Err, Result] = await window.API.CreateScriptFromTemplate(SampleID, DesiredID);
    if (!Err) return [null, Result];
    if (!(Result && Result.conflict)) {
      return [Err, Result];
    }
  }
  return ['Failed to generate a unique script ID', null];
}

export function RenderScriptManagerTemplates() {
  const Container = document.getElementById('SCRIPT_MANAGER_TEMPLATES_LIST') as HTMLElement;
  Container.innerHTML = '';

  if (!ScriptManagerSampleCache.length) {
    Container.innerHTML =
      '<div class="p-3 rounded bg-ghost text-center text-muted">No sample scripts available. Check your internet connection and try refreshing.</div>';
    return;
  }

  for (const Sample of ScriptManagerSampleCache) {
    const OSChips = RenderScriptManagerOSChips({
      platforms: Sample.platforms || {},
      compatiblePlatforms: SCRIPT_MANAGER_PLATFORMS.filter(
        (p) => Sample.platforms && String(Sample.platforms[p.key] || '').trim()
      ).map((p) => p.key),
    });
    const DescriptionLine = Sample.description
      ? `<div class="script-manager-item-desc">${Safe(Sample.description)}</div>`
      : '';
    const AccentColour = ScriptColourHex(Sample.colour);

    const Item = document.createElement('div');
    Item.className = 'script-manager-item p-3 rounded bg-ghost';
    Item.style.setProperty('--script-accent', AccentColour);
    Item.innerHTML = `
      <div class="script-manager-accent-strip"></div>
      <div class="d-flex align-items-center gap-2">
        <div class="flex-grow-1 min-w-0">
          <div class="d-flex align-items-center">
            <span class="text-bold script-manager-item-name">${Safe(Sample.name || Sample.id)}</span>
          </div>
          ${DescriptionLine}
        </div>
        <div class="d-flex align-items-center gap-2 flex-shrink-0">
          <div class="script-manager-os-list">${OSChips}</div>
          <button type="button" class="btn btn-sm script-manager-folder-btn script-manager-template-create flex-shrink-0">
            <i class="bi bi-plus-lg"></i> Create
          </button>
        </div>
      </div>
      <div class="script-manager-template-hint text-sm text-muted mt-1"></div>
    `;

    const CreateBtn = Item.querySelector('.script-manager-template-create') as HTMLButtonElement;
    const Hint = Item.querySelector('.script-manager-template-hint') as HTMLElement;

    CreateBtn.addEventListener('click', async () => {
      CreateBtn.disabled = true;
      Hint.textContent = '';
      Hint.classList.remove('text-danger');
      Hint.classList.add('text-muted');
      const [Err, Result] = await CreateScriptFromTemplateWithGeneratedID(Sample.id);
      if (Err) {
        Hint.textContent = Err;
        Hint.classList.add('text-danger');
        Hint.classList.remove('text-muted');
        CreateBtn.disabled = false;
        Notify(`Failed to create script: ${Err}`, 'error');
        return;
      }
      const NewID = (Result && Result.id) || '';
      await RefreshScriptManagerList();
      Notify(`Script "${NewID}" created from template.`, 'success');
      OpenScriptManagerEditor(NewID);
    });

    Container.appendChild(Item);
  }
}

export function RenderScriptManagerList() {
  // Preserve the saved order (Weight), tie-breaking on ID for stability.
  const List = ScriptManagerCache.slice().sort((a, b) => {
    const wa = a.weight || 0;
    const wb = b.weight || 0;
    if (wa !== wb) return wa - wb;
    return String(a.id).localeCompare(String(b.id));
  });
  const Container = document.getElementById('SCRIPT_MANAGER_LIST') as HTMLElement;
  Container.innerHTML = '';

  if (!List.length) {
    Container.innerHTML =
      '<div class="p-3 rounded bg-ghost text-center text-muted">No scripts found in the scripts folder.</div>';
    return;
  }

  for (const Script of List) {
    const InvalidBadge = Script.valid
      ? ''
      : '<span class="badge bg-danger text-light ms-2">Invalid</span>';
    // Said in the list, so nobody has to open a script to find out it runs
    // with administrator rights.
    const AdministratorBadge =
      Script.valid && Script.elevated
        ? '<span class="badge bg-warning text-dark ms-2 flex-shrink-0" title="Runs as administrator on clients"><i class="bi bi-shield-lock"></i> Administrator</span>'
        : '';

    const RightContent = Script.valid
      ? `<div class="script-manager-os-list">${RenderScriptManagerOSChips(Script)}</div>`
      : `<div class="script-manager-os-empty">${Safe(Script.parseError || 'Failed to parse Script.json')}</div>`;

    const DescriptionLine = Script.description
      ? `<div class="script-manager-item-desc">${Safe(Script.description)}</div>`
      : '';

    // What the clients do not get of the script, and why.
    const Problem = (Script as { problem?: string | null }).problem;
    const ProblemLine = Problem
      ? `<div class="script-manager-item-problem"><i class="bi bi-exclamation-triangle"></i> ${Safe(Problem)}</div>`
      : '';

    const DisabledClass = Script.valid && !Script.enabled ? ' script-manager-item-disabled' : '';

    const IconName = NormalizeIconName(Script.icon) || 'terminal';

    const Item = document.createElement('div');
    Item.className = `script-manager-item p-3 rounded bg-ghost${Script.valid ? '' : ' script-manager-item-invalid'}${DisabledClass}`;
    Item.setAttribute('draggable', 'true');
    Item.setAttribute('data-scriptid', Script.id);
    const AccentColour = ScriptColourHex(Script.colour);
    Item.style.setProperty('--script-accent', AccentColour);
    Item.innerHTML = `
      <div class="d-flex align-items-center gap-2">
        <span class="script-manager-grip" title="Drag to reorder"><i class="bi bi-grip-vertical"></i></span>
        <span class="script-manager-item-icon"><i class="bi bi-${Safe(IconName)}"></i></span>
        <div class="flex-grow-1 min-w-0">
          <div class="d-flex align-items-center">
            <span class="text-bold script-manager-item-name">${Safe(Script.name || Script.id)}</span>
            ${InvalidBadge}
            ${AdministratorBadge}
          </div>
          ${DescriptionLine}
          ${ProblemLine}
        </div>
        <div class="d-flex align-items-center gap-2 flex-shrink-0">
          ${RightContent}
          <i class="bi bi-chevron-right script-manager-chevron"></i>
        </div>
      </div>
    `;

    Item.addEventListener('click', () => {
      // Ignore the click that can follow a drag operation.
      if (Item.dataset.dragged === '1') {
        Item.dataset.dragged = '';
        return;
      }
      OpenScriptManagerEditor(Script.id);
    });

    Item.addEventListener('dragstart', (e) => {
      Item.classList.add('dragging');
      try {
        e.dataTransfer!.effectAllowed = 'move';
        e.dataTransfer!.setData('text/plain', Script.id);
      } catch {
        // Some platforms require setData; ignore failures.
      }
    });

    Item.addEventListener('dragend', async () => {
      Item.classList.remove('dragging');
      Item.dataset.dragged = '1';
      await PersistScriptManagerOrder();
    });

    Container.appendChild(Item);
  }
}

export async function PersistScriptManagerOrder() {
  const Container = document.getElementById('SCRIPT_MANAGER_LIST') as HTMLElement;
  const OrderedIDs = [...Container.querySelectorAll('.script-manager-item')].map(
    (el) => el.getAttribute('data-scriptid') || ''
  );
  const [Err] = await window.API.SetScriptOrder(OrderedIDs);
  if (Err) {
    Notify(`Failed to reorder scripts: ${Err}`, 'error');
  }
  await RefreshScriptManagerList();
}

export async function SaveScriptManagerConfig() {
  if (!ScriptManagerEditingId) return;
  const ID = ScriptManagerEditingId;
  const Fields = CollectScriptManagerFields();
  const SaveBtn = $('#SCRIPT_MANAGER_SAVE');
  SaveBtn.prop('disabled', true);

  const [Err, Result] = await window.API.SaveScriptConfig(ID, Fields);
  SaveBtn.prop('disabled', false);
  if (ScriptManagerEditingId !== ID) return;

  if (Err) {
    const Issues = Result && Result.errors && Result.errors.length ? Result.errors : [Err];
    RenderScriptManagerIssues('Failed to save. Please fix the following:', Issues, 'error');
    Notify('Failed to save script.', 'error');
    return;
  }

  // The folder may have been renamed; track the final ID for further edits.
  // (The backend has already carried any existing whitelist across the rename,
  // so persisting the edited scope under FinalID below is correct.)
  const FinalID = (Result && Result.id) || ID;
  SetScriptManagerEditingId(FinalID);

  // Persist the whitelist scope. parseScopeSelection collapses "All Clients"
  // (workspace) to Workspace:true, which the backend stores as the unrestricted
  // (no-row) default so new clients keep inheriting access.
  const [WhitelistErr] = await window.API.SetScriptWhitelist(
    FinalID,
    parseScopeSelection(ScriptWhitelistSelected)
  );
  if (WhitelistErr) {
    Notify(`Script saved, but failed to save the whitelist: ${WhitelistErr}`, 'error');
  } else {
    Notify('Script saved.', 'success');
  }

  await RefreshScriptManagerList();

  ShowScriptManagerList();
}

// Formerly a DOMContentLoaded handler; called by the bootstrap orchestrator in
// main.ts once the DOM is parsed, never at import time.
export function InitScriptManager() {
  // Each view carries the shared modal header. The list is top-level (title +
  // close); the templates and editor views add a Back to the list. Per-view
  // action buttons (New, Refresh, Open folder, Delete) live in the toolbar row
  // beneath each header and keep their own handlers below.
  MountScriptManagerHeader(
    '#SCRIPT_MANAGER_LIST_HEADER',
    'Script Manager',
    HELP_PAGES.ScriptManager,
    false
  );
  MountScriptManagerHeader(
    '#SCRIPT_MANAGER_TEMPLATES_HEADER',
    'Create from Template',
    HELP_PAGES.ScriptTemplates,
    true
  );
  MountScriptManagerHeader(
    '#SCRIPT_MANAGER_EDITOR_HEADER',
    'Script Editor',
    HELP_PAGES.ScriptEditor,
    true
  );

  $('#SCRIPT_MANAGER_CREATE')
    .off('click')
    .on('click', () => CreateBlankScript());

  $('#SCRIPT_MANAGER_CREATE_TEMPLATE')
    .off('click')
    .on('click', () => OpenScriptManagerTemplates());

  $('#SCRIPT_MANAGER_TEMPLATES_REFRESH')
    .off('click')
    .on('click', () => RefreshScriptManagerTemplates(true));

  $('#SCRIPT_MANAGER_OPEN_FOLDER')
    .off('click')
    .on('click', () => {
      if (ScriptManagerEditingId) window.API.OpenScriptFolder(ScriptManagerEditingId);
    });

  $('#SCRIPT_MANAGER_DELETE')
    .off('click')
    .on('click', async () => {
      if (!ScriptManagerEditingId) return;
      const ID = ScriptManagerEditingId;
      const Confirmed = await ConfirmationDialog(`Delete script "${ID}"? This cannot be undone.`, {
        ConfirmLabel: 'Delete Script',
      });
      if (!Confirmed) return;
      const [Err] = await window.API.DeleteScript(ID);
      if (Err) {
        Notify(`Failed to delete script: ${Err}`, 'error');
        return;
      }
      Notify(`Script "${ID}" deleted.`, 'success');
      ShowScriptManagerList();
      await RefreshScriptManagerList();
    });

  $('#SCRIPT_MANAGER_ICON_PREVIEW')
    .off('click')
    .on('click', async () => {
      // The picker records the Script Manager as the open modal and restores it
      // when it closes, so the operator returns to the editor either way.
      const Chosen = await OpenIconPicker(ScriptManagerEditingIcon);
      if (Chosen !== null) SetScriptManagerEditorIcon(Chosen);
    });

  $('#SCRIPT_MANAGER_SAVE')
    .off('click')
    .on('click', () => SaveScriptManagerConfig());

  $('#SCRIPT_MANAGER_REVERT')
    .off('click')
    .on('click', () => RevertScriptManagerEditor());

  // Wire the whitelist scope button once; it targets the always-present editor
  // markup and reads/writes the module-level selection state.
  bindScopeButton(ScriptWhitelistConfig);

  // Drag-and-drop reordering within the list container.
  const ListContainer = document.getElementById('SCRIPT_MANAGER_LIST');
  if (ListContainer) EnableDragReorder(ListContainer, '.script-manager-item');
}

// One view's shared modal header: the title, help and close, plus a Back to the
// list on the templates and editor views.
function MountScriptManagerHeader(
  Selector: string,
  Title: string,
  HelpPage: string,
  WithBack: boolean
) {
  $(Selector)
    .empty()
    .append(
      buildModalHeader({
        title: Title,
        ...(WithBack ? { onBack: () => ShowScriptManagerList() } : {}),
        onHelp: () => void OpenHelp(HelpPage),
        onClose: () => closeModal('SHOWTRAK_MODAL_SCRIPTMANAGER'),
      }).$el
    );
}
