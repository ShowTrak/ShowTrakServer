// The Script Manager's editor view (one script's fields, its executable per
// platform, its folder's files and its whitelist) and the switching between
// the manager's views. Split out of script-manager.ts, which keeps the list,
// the templates and saving, and re-exports everything here it exported before.
import type { GroupView, ScriptConfirmationLevel, ScriptEditable } from '@showtrak/protocol';
import { ReadPowerAction } from '../../../common/power-action';
import type { PowerActionField } from '../../../common/power-action';
import { Safe } from './utils';
import { ConfirmationDialog, Notify } from './selection-init';
import { NormalizeIconName } from './icon-picker';
import { RenderColourSwatches, SelectedColourIndex } from './lib/colour-swatches';
import { buildScopeModel, scopeToSelectedValues } from './lib/scope-model';
import { renderScopeButton } from './scope-picker';
import type { ScopePickerConfig } from './scope-picker';
import { Tags as AllTags } from './state';
import { RenderScriptEditorVariableList } from './variable-manager';
import {
  GetScriptManagerPlatformKey,
  NormalizeScriptManagerPath,
  SCRIPT_MANAGER_PLATFORMS,
  ScriptManagerFileIcon,
} from './script-manager-platforms';

export let ScriptManagerEditingId: string | null = null;
export let ScriptManagerOriginal: ScriptEditable | null = null;
export let ScriptManagerEditingFiles: string[] = [];
// Currently-selected icon in the editor (bare Bootstrap Icons name, no "bi-").
export let ScriptManagerEditingIcon: string = 'terminal';

// --- Script whitelist editor state -----------------------------------------
// The per-script whitelist reuses the shared scope picker, restricted to real
// remote clients (scripts never run on integrated/dummy/monitoring targets).
// Selection is the flat value list; groups are cached at editor-open so
// BuildModel stays synchronous for the render/change handlers.
export let ScriptWhitelistSelected: string[] = [];
let ScriptWhitelistOriginal: string[] = [];
let ScriptWhitelistGroups: GroupView[] = [];

export const ScriptWhitelistConfig: ScopePickerConfig = {
  ButtonSelector: '#SCRIPT_WHITELIST_TOGGLE',
  Namespace: 'scriptWhitelist',
  Title: 'Script Whitelist',
  // Shown only when nothing is selected. The genuine "all clients" state is
  // Workspace:true, which renders "All Clients" via its own branch; an empty
  // selection instead means no client may run the script.
  Placeholder: 'No clients',
  Hint: 'Only these machines may run the script. Groups and tags are resolved at dispatch, so machines added to them later are covered too.',
  GetSelected: () => ScriptWhitelistSelected,
  SetSelected: (values) => {
    ScriptWhitelistSelected = values;
  },
  GetTags: () => AllTags,
  // Only real (non-integrated) clients, their groups and tags are valid script
  // targets, so that is all the picker offers.
  BuildModel: () =>
    buildScopeModel({
      Groups: ScriptWhitelistGroups,
      Tags: AllTags,
      IncludeKinds: ['showtrak'],
      ExcludeIntegrated: true,
    }),
  ToggleRender: 'html',
};

// Follow the script to the ID a save settled on (its folder may be renamed).
export function SetScriptManagerEditingId(ID: string | null) {
  ScriptManagerEditingId = ID;
}

// Reflect the given icon name into the editor's preview swatch + label, and
// track it as the pending value collected on save.
export function SetScriptManagerEditorIcon(Icon: unknown) {
  const Name = NormalizeIconName(Icon) || 'terminal';
  ScriptManagerEditingIcon = Name;
  const Preview = document.querySelector('#SCRIPT_MANAGER_ICON_PREVIEW i');
  if (Preview) Preview.className = `bi bi-${Name}`;
  const PreviewButton = document.getElementById('SCRIPT_MANAGER_ICON_PREVIEW');
  if (PreviewButton) PreviewButton.title = `Icon: ${Name} (click to change)`;
}

export function GetMappedExecutableForCurrentPlatform() {
  const PlatformKey = GetScriptManagerPlatformKey();
  const Row = document.querySelector<HTMLElement>(
    `#SCRIPT_MANAGER_PLATFORMS .script-manager-platform-row[data-platform="${PlatformKey}"]`
  );
  if (!Row) return '';
  const Select = Row.querySelector<HTMLSelectElement>('.script-manager-platform-select');
  if (!Select) return '';
  return NormalizeScriptManagerPath(Select.value || '');
}

export function ShowScriptManagerList() {
  ScriptManagerEditingId = null;
  $('#SCRIPT_MANAGER_LIST_VIEW').removeClass('d-none');
  $('#SCRIPT_MANAGER_EDITOR_VIEW').addClass('d-none');
  $('#SCRIPT_MANAGER_TEMPLATES_VIEW').addClass('d-none');
}

export function ShowScriptManagerEditor() {
  $('#SCRIPT_MANAGER_LIST_VIEW').addClass('d-none');
  $('#SCRIPT_MANAGER_EDITOR_VIEW').removeClass('d-none');
  $('#SCRIPT_MANAGER_TEMPLATES_VIEW').addClass('d-none');
}

export function ShowScriptManagerTemplates() {
  $('#SCRIPT_MANAGER_LIST_VIEW').addClass('d-none');
  $('#SCRIPT_MANAGER_EDITOR_VIEW').addClass('d-none');
  $('#SCRIPT_MANAGER_TEMPLATES_VIEW').removeClass('d-none');
}

export async function OpenScriptManagerEditor(ID: string) {
  ScriptManagerEditingId = ID;
  HideScriptManagerIssues();
  ShowScriptManagerEditor();

  const [Err, Data] = await window.API.GetScriptConfig(ID);
  if (ScriptManagerEditingId !== ID) return;
  if (Err || !Data) {
    Notify(`Failed to load script config: ${Err || 'unknown error'}`, 'error');
    ShowScriptManagerList();
    return;
  }

  ScriptManagerOriginal = Data;
  ScriptManagerEditingFiles = Array.isArray(Data.files) ? Data.files : [];

  // Load the whitelist picker's data: the current group list (for the tree) and
  // this script's stored scope. A null scope means unrestricted → "All Clients".
  const Groups = await window.API.GetAllGroups();
  ScriptWhitelistGroups = Array.isArray(Groups) ? Groups : [];
  const [WhitelistErr, Scope] = await window.API.GetScriptWhitelist(ID);
  if (ScriptManagerEditingId !== ID) return;
  ScriptWhitelistSelected = !WhitelistErr && Scope ? scopeToSelectedValues(Scope) : ['workspace:*'];
  ScriptWhitelistOriginal = ScriptWhitelistSelected.slice();

  PopulateScriptManagerEditor(Data);
}

export function PopulateScriptManagerEditor(Data: ScriptEditable) {
  $('#SCRIPT_MANAGER_FIELD_ID').val(Data.id || '');
  // Read-only reference: the exact environment variable names this script can
  // read. Rendered on every open so a variable added since the last open shows
  // up without reloading the app.
  RenderScriptEditorVariableList();
  $('#SCRIPT_MANAGER_FIELD_NAME').val(Data.name || '');
  $('#SCRIPT_MANAGER_FIELD_DESCRIPTION').val(Data.description || '');

  // Colour swatch picker.
  RenderColourSwatches(
    document.getElementById('SCRIPT_MANAGER_COLOUR_SWATCHES') as HTMLElement,
    Data.colour
  );

  // Icon field.
  SetScriptManagerEditorIcon(Data.icon);

  $('#SCRIPT_MANAGER_FIELD_CONFIRM').val(Data.confirmation || 'None');
  $('#SCRIPT_MANAGER_FIELD_ENABLED').prop('checked', !!Data.enabled);
  $('#SCRIPT_MANAGER_FIELD_ELEVATED').prop('checked', Data.elevated === true);
  const { powerAction } = Data as Partial<PowerActionField>;
  $('#SCRIPT_MANAGER_FIELD_POWER_ACTION').val(powerAction || 'None');
  const timeoutMs =
    typeof Data.timeoutMs === 'number' && Number.isFinite(Data.timeoutMs) && Data.timeoutMs > 0
      ? Data.timeoutMs
      : 15000;
  const timeoutSeconds = Math.max(5, Math.round(timeoutMs / 1000));
  $('#SCRIPT_MANAGER_FIELD_TIMEOUT_SECONDS').val(timeoutSeconds);

  const ConsoleFilter = Data.consoleFilter || { Mode: 'none', Pattern: '', Strip: false };
  const FilterMode = ['none', 'startsWith', 'includes', 'regex'].includes(ConsoleFilter.Mode)
    ? ConsoleFilter.Mode
    : 'none';
  $('#SCRIPT_MANAGER_FIELD_CONSOLE_FILTER_MODE').val(FilterMode);
  $('#SCRIPT_MANAGER_FIELD_CONSOLE_FILTER_PATTERN').val(ConsoleFilter.Pattern || '');
  $('#SCRIPT_MANAGER_FIELD_CONSOLE_FILTER_STRIP').prop('checked', !!ConsoleFilter.Strip);

  RenderScriptManagerPlatforms(Data.platforms || {}, Data.arguments || {});
  RenderScriptManagerFileList(Data.files || []);
  renderScopeButton(ScriptWhitelistConfig);
}

export function RenderScriptManagerPlatforms(
  Platforms: Record<string, string>,
  Arguments: Record<string, string>
) {
  const Container = $('#SCRIPT_MANAGER_PLATFORMS');
  Container.html('');
  for (const Platform of SCRIPT_MANAGER_PLATFORMS) {
    const Selected = typeof Platforms[Platform.key] === 'string' ? Platforms[Platform.key] : '';
    const ArgumentValue =
      typeof Arguments[Platform.key] === 'string' ? Arguments[Platform.key] : '';

    // Build the option set from the folder's files; always include a "None"
    // option and preserve a configured path even if the file is missing.
    const Options = [''].concat(ScriptManagerEditingFiles);
    if (Selected && !Options.includes(Selected)) Options.push(Selected);

    const OptionHtml = Options.map((File) => {
      if (File === '') {
        return `<option value=""${Selected === '' ? ' selected' : ''}>- None -</option>`;
      }
      const Missing = !ScriptManagerEditingFiles.includes(File) ? ' (missing)' : '';
      return `<option value="${Safe(File)}"${File === Selected ? ' selected' : ''}>${Safe(
        File
      )}${Missing}</option>`;
    }).join('');

    Container.append(`
      <div class="d-flex align-items-center gap-2 script-manager-platform-row" data-platform="${Platform.key}">
        <span class="script-manager-platform-label"><i class="bi ${Platform.icon}"></i> ${Platform.label}</span>
        <select class="form-select form-select-sm bg-ghost-light text-light border-0 script-manager-platform-select">
          ${OptionHtml}
        </select>
        <input
          type="text"
          class="form-control form-control-sm bg-ghost-light text-light border-0 script-manager-platform-args"
          value="${Safe(ArgumentValue)}"
          placeholder="Arguments (optional)"
        />
      </div>
    `);
  }
}

export function RenderScriptManagerFileList(Files: string[]) {
  const Container = $('#SCRIPT_MANAGER_FILE_LIST');
  Container.html('');
  if (!Files || !Files.length) {
    Container.append('<span class="text-sm text-muted">No additional files in this folder.</span>');
    return;
  }
  const PlatformKey = GetScriptManagerPlatformKey();
  const MappedExecutable = GetMappedExecutableForCurrentPlatform();
  for (const File of Files) {
    const EncodedFile = encodeURIComponent(File);
    const NormalizedFile = NormalizeScriptManagerPath(File);
    const CanRunLocally = !!MappedExecutable && NormalizedFile === MappedExecutable;
    const RunTitle = CanRunLocally
      ? `Run this ${PlatformKey} executable locally`
      : `Only the mapped ${PlatformKey} executable can be run`;
    Container.append(`
      <div class="d-flex align-items-center gap-2 script-manager-file-row">
        <i class="bi ${ScriptManagerFileIcon(File)}"></i>
        <span class="text-sm flex-grow-1 text-break">${Safe(File)}</span>
        <button
          type="button"
          class="btn btn-sm script-manager-file-edit-btn"
          data-file="${EncodedFile}"
          title="Edit in workspace editor"
        >
          <i class="bi bi-pencil-square"></i>
          Edit
        </button>
        <button
          type="button"
          class="btn btn-sm script-manager-file-run-btn"
          data-file="${EncodedFile}"
          title="${Safe(RunTitle)}"
          ${CanRunLocally ? '' : 'disabled'}
        >
          <i class="bi bi-play"></i>
          Run Locally
        </button>
      </div>
    `);
  }

  Container.find('.script-manager-file-edit-btn')
    .off('click')
    .on('click', async function (Event) {
      Event.preventDefault();
      Event.stopPropagation();
      if (!ScriptManagerEditingId) return;

      const EncodedFile = $(this).attr('data-file') || '';
      const RelativeFilePath = decodeURIComponent(EncodedFile);
      const [Err] = await window.API.OpenScriptFile(ScriptManagerEditingId, RelativeFilePath);
      if (Err) {
        Notify(`Failed to open file: ${Err}`, 'error');
        return;
      }
      Notify(`Opened ${RelativeFilePath} for editing.`, 'success', 1000);
    });

  Container.find('.script-manager-file-run-btn')
    .off('click')
    .on('click', async function (Event) {
      Event.preventDefault();
      Event.stopPropagation();
      if (!ScriptManagerEditingId) return;

      const EncodedFile = $(this).attr('data-file') || '';
      const RelativeFilePath = decodeURIComponent(EncodedFile);
      const Confirmed = await ConfirmationDialog(`Run ${RelativeFilePath} on this machine now?`, {
        ConfirmLabel: 'Run File',
      });
      if (!Confirmed) return;

      const [Err] = await window.API.RunScriptFileLocal(ScriptManagerEditingId, RelativeFilePath);
      if (Err) {
        Notify(`Failed to run file: ${Err}`, 'error');
        return;
      }
      Notify(`Completed ${RelativeFilePath}.`, 'success');
    });
}

function ReadConfirmationLevel(): ScriptConfirmationLevel {
  const Value = String($('#SCRIPT_MANAGER_FIELD_CONFIRM').val() || 'None');
  return Value === 'Standard' || Value === 'Critical' ? Value : 'None';
}

export function CollectScriptManagerFields() {
  const Platforms: Record<string, string> = {};
  const Arguments: Record<string, string> = {};
  $('#SCRIPT_MANAGER_PLATFORMS .script-manager-platform-row').each(function () {
    const Key = $(this).attr('data-platform') || '';
    Platforms[Key] = String($(this).find('.script-manager-platform-select').val() || '');
    Arguments[Key] = String($(this).find('.script-manager-platform-args').val() || '').trim();
  });
  const colourIndex = SelectedColourIndex(
    document.getElementById('SCRIPT_MANAGER_COLOUR_SWATCHES')
  );
  const timeoutSecondsRaw = Number($('#SCRIPT_MANAGER_FIELD_TIMEOUT_SECONDS').val());
  const timeoutSeconds =
    Number.isFinite(timeoutSecondsRaw) &&
    Number.isInteger(timeoutSecondsRaw) &&
    timeoutSecondsRaw >= 5
      ? timeoutSecondsRaw
      : 15;
  const filterModeRaw = String($('#SCRIPT_MANAGER_FIELD_CONSOLE_FILTER_MODE').val() || 'none');
  const filterMode = (
    ['none', 'startsWith', 'includes', 'regex'].includes(filterModeRaw) ? filterModeRaw : 'none'
  ) as ScriptEditable['consoleFilter']['Mode'];
  return {
    id: String($('#SCRIPT_MANAGER_FIELD_ID').val() || '').trim(),
    name: $('#SCRIPT_MANAGER_FIELD_NAME').val(),
    description: $('#SCRIPT_MANAGER_FIELD_DESCRIPTION').val(),
    colour: colourIndex,
    icon: NormalizeIconName(ScriptManagerEditingIcon) || 'terminal',
    confirmation: ReadConfirmationLevel(),
    timeoutMs: timeoutSeconds * 1000,
    enabled: $('#SCRIPT_MANAGER_FIELD_ENABLED').is(':checked'),
    elevated: $('#SCRIPT_MANAGER_FIELD_ELEVATED').is(':checked'),
    powerAction: ReadPowerAction($('#SCRIPT_MANAGER_FIELD_POWER_ACTION').val()) ?? 'None',
    platforms: Platforms,
    arguments: Arguments,
    consoleFilter: {
      Mode: filterMode,
      Pattern: String($('#SCRIPT_MANAGER_FIELD_CONSOLE_FILTER_PATTERN').val() || '').trim(),
      Strip: $('#SCRIPT_MANAGER_FIELD_CONSOLE_FILTER_STRIP').is(':checked'),
    },
  };
}

export function RenderScriptManagerIssues(Title: string, Issues: string[], Kind: string) {
  const El = $('#SCRIPT_MANAGER_ISSUES');
  El.removeClass('d-none info error').addClass(Kind);
  const Items = (Issues || []).map((i) => `<li>${Safe(i)}</li>`).join('');
  El.html(
    `<div class="text-bold">${Safe(Title)}</div>${Items ? `<ul class="mb-0">${Items}</ul>` : ''}`
  );
}

export function HideScriptManagerIssues() {
  $('#SCRIPT_MANAGER_ISSUES').addClass('d-none').removeClass('info error').html('');
}

// Put the editor back to the script as it was opened.
export function RevertScriptManagerEditor() {
  // Reset the whitelist selection to what it was on open before re-rendering
  // (PopulateScriptManagerEditor renders the button from ScriptWhitelistSelected).
  ScriptWhitelistSelected = ScriptWhitelistOriginal.slice();
  if (ScriptManagerOriginal) PopulateScriptManagerEditor(ScriptManagerOriginal);
  HideScriptManagerIssues();
}
