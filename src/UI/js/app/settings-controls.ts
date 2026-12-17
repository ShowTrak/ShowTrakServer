// The Preferences controls: one row per setting, drawn by its type (a switch, a
// text or password field, a whole number, a slider, a dropdown), each saving
// its own value as it changes. RenderSettingsSections in ./settings appends
// them to each group's section.
import { SettingDebounceTimers, Settings } from './state';
import { Safe } from './utils';
import { Notify } from './selection-init';
import { FormatSettingValue } from '@showtrak/protocol/ui/settings-tabs';
import type { SettingValue, SettingView } from '@showtrak/protocol';

// An OPTION setting whose every choice is at most this long renders its
// dropdown beside the label rather than under it.
const SHORT_OPTION_LENGTH = 20;

// The muted line under a setting's title. Settings whose title says it all have
// no description, and get no empty line either.
function DescriptionLine(Description: string | null | undefined): string {
  return Description ? `<span class="text-sm mb-0">${Description}</span>` : '';
}

/**
 * Append the row for one setting and bind its control. Each renderer appends
 * exactly one row. RefreshSettingDependencies runs after a switch changes, so
 * the settings that depend on it follow without waiting for the push.
 */
export function RenderSettingControl(
  $target: JQuery,
  Setting: SettingView,
  RefreshSettingDependencies: () => void
): void {
  if (Setting.Type === 'BOOLEAN') {
    RenderBooleanSetting($target, Setting, RefreshSettingDependencies);
  } else if (Setting.Type === 'STRING' || Setting.Type === 'PASSWORD') {
    RenderTextSetting($target, Setting);
  } else if (Setting.Type === 'INTEGER') {
    RenderIntegerSetting($target, Setting);
  } else if (Setting.Type === 'SLIDER') {
    RenderSliderSetting($target, Setting);
  } else if (Setting.Type === 'OPTION') {
    RenderOptionSetting($target, Setting);
  }
}

// Apply a value locally as it is saved: to the shared Settings cache (which
// DependenciesMet reads) and to the object the control's handlers closed over.
function StoreSettingValue(Setting: SettingView, Value: SettingValue): void {
  const Set = Settings.find((s) => s.Key === Setting.Key);
  if (Set) Set.Value = Value;
  Setting.Value = Value;
}

// Run Save once the control has been left alone for DelayMs; every change
// starts the wait again.
function DebounceSettingSave(Key: string, DelayMs: number, Save: () => Promise<void>): void {
  if (SettingDebounceTimers.has(Key)) clearTimeout(SettingDebounceTimers.get(Key));
  SettingDebounceTimers.set(
    Key,
    setTimeout(() => {
      // Clear the pending marker first: SyncRenderedSettingValues treats
      // a live timer as "the user is mid-edit, leave this field alone".
      SettingDebounceTimers.delete(Key);
      void Save();
    }, DelayMs)
  );
}

function RenderBooleanSetting(
  $target: JQuery,
  Setting: SettingView,
  RefreshSettingDependencies: () => void
): void {
  $target.append(`<div class="bg-ghost p-2 rounded d-flex justify-content-between text-start${
    Setting.Description ? '' : ' align-items-center'
  }">
					<div class="d-grid">
						<span>${Setting.Title}</span>
						${DescriptionLine(Setting.Description)}
					</div>
					<div class="form-check form-switch">
						<input class="form-check-input" type="checkbox" id="SETTING_${Setting.Key}" ${
              Setting.Value ? 'checked' : ''
            }>
					</div>
				</div>`);
  $(`#SETTING_${Setting.Key}`)
    .off('change')
    .on('change', async function () {
      const NewValue = $(this).is(':checked');
      if (NewValue === Setting.Value) return;
      StoreSettingValue(Setting, NewValue);
      RefreshSettingDependencies();
      const [Err] = await window.API.SetSetting(Setting.Key, NewValue);
      if (Err) Notify(`[${Setting.Title}] ${Err}`, 'error', 2200);
    });
}

function RenderTextSetting($target: JQuery, Setting: SettingView): void {
  const isWebUiPassword = Setting.Key === 'WEBUI_PASSWORD';
  // PASSWORD only changes how the field is rendered; it is a plain string
  // everywhere else, so it shares the whole STRING code path below.
  const isMasked = Setting.Type === 'PASSWORD';
  const inputType = isMasked ? 'password' : 'text';
  const inputMode = isWebUiPassword ? 'numeric' : 'text';
  const inputPattern = isWebUiPassword
    ? 'pattern="[0-9]{4}" maxlength="4"'
    : isMasked
      ? 'autocomplete="off" spellcheck="false"'
      : '';
  const inputPlaceholder = isWebUiPassword
    ? '4 digit code'
    : isMasked
      ? 'Paste token...'
      : 'Enter text...';
  const initialValue = isWebUiPassword
    ? String(Setting.Value == null ? '' : Setting.Value)
        .replace(/\D/g, '')
        .slice(0, 4)
    : Safe(Setting.Value);

  const inputHtml = `<input type="${inputType}" inputmode="${inputMode}" class="form-control form-control-sm bg-ghost-light text-light border-0" id="SETTING_${
    Setting.Key
  }" value="${initialValue}" placeholder="${inputPlaceholder}" ${inputPattern} />`;
  // The 4-digit PIN is short enough to sit beside its label; free text
  // and tokens keep the full width under it.
  $target.append(`<div class="bg-ghost p-2 rounded text-start ${
    isWebUiPassword ? 'setting-inline' : 'd-grid gap-1'
  }">
					<div class="d-grid${isWebUiPassword ? ' setting-inline-label' : ''}">
						<span>${Setting.Title}</span>
						${DescriptionLine(Setting.Description)}
					</div>
					${isWebUiPassword ? `<div class="setting-inline-control">${inputHtml}</div>` : inputHtml}
					<div class="invalid-feedback" id="SETTING_${Setting.Key}_ERROR">Must be exactly 4 digits (0-9).</div>
				</div>`);

  const inputEl = $(`#SETTING_${Setting.Key}`);
  const errorEl = $(`#SETTING_${Setting.Key}_ERROR`);

  const applyWebUiPasswordValidation = (value: string | number | string[] | undefined) => {
    if (!isWebUiPassword) return { normalized: value, valid: true, saveable: true };
    const normalized = String(value == null ? '' : value)
      .replace(/\D/g, '')
      .slice(0, 4);
    const isEmpty = normalized.length === 0;
    const isValid = isEmpty || /^\d{4}$/.test(normalized);
    return { normalized, valid: isValid, saveable: isEmpty || normalized.length === 4 };
  };

  const initialValidation = applyWebUiPasswordValidation(inputEl.val());
  if (isWebUiPassword) {
    inputEl.val(initialValidation.normalized ?? '');
    inputEl.toggleClass('is-invalid', !initialValidation.valid);
    errorEl.toggle(!initialValidation.valid);
  } else {
    errorEl.hide();
  }

  inputEl.off('input').on('input', function () {
    const el = $(this);
    let NewValue = el.val();
    const validation = applyWebUiPasswordValidation(NewValue);

    if (isWebUiPassword) {
      if (validation.normalized !== NewValue) {
        el.val(validation.normalized ?? '');
      }
      NewValue = validation.normalized;
      el.toggleClass('is-invalid', !validation.valid);
      errorEl.toggle(!validation.valid);
    }

    DebounceSettingSave(Setting.Key, 600, async () => {
      if (isWebUiPassword && !validation.saveable) return;
      if (NewValue === Setting.Value) return;
      StoreSettingValue(Setting, String(NewValue ?? ''));
      const [Err] = await window.API.SetSetting(Setting.Key, NewValue);
      if (Err) {
        if (isWebUiPassword) {
          el.addClass('is-invalid');
          errorEl.text('Must be exactly 4 digits (0-9).').show();
        }
        Notify(`[${Setting.Title}] ${Err}`, 'error', 2200);
      }
    });
  });
}

function RenderIntegerSetting($target: JQuery, Setting: SettingView): void {
  const hasMin = typeof Setting.Min === 'number';
  const hasMax = typeof Setting.Max === 'number';
  const minAttr = hasMin ? `min="${Setting.Min}"` : '';
  const maxAttr = hasMax ? `max="${Setting.Max}"` : '';
  // The unit sits after the range and beside the input, as a slider shows
  // it beside its readout.
  const unit = Setting.Unit ? Safe(Setting.Unit) : '';
  const rangeHint =
    hasMin && hasMax
      ? ` <span class="text-sm text-muted">(${Setting.Min}–${FormatSettingValue(Setting.Max, unit)})</span>`
      : '';
  const inputHtml = `<input type="number" class="form-control form-control-sm bg-ghost-light text-light border-0" id="SETTING_${
    Setting.Key
  }" value="${Safe(Setting.Value)}" step="1" ${minAttr} ${maxAttr} />`;
  $target.append(`<div class="bg-ghost p-2 rounded setting-inline text-start">
					<div class="d-grid setting-inline-label">
						<span>${Setting.Title}${rangeHint}</span>
						${DescriptionLine(Setting.Description)}
					</div>
					<div class="setting-inline-control">${inputHtml}${
            unit ? `<span class="text-sm text-muted text-nowrap">${unit}</span>` : ''
          }</div>
				</div>`);
  $(`#SETTING_${Setting.Key}`)
    .off('input')
    .on('input', function () {
      const el = $(this);
      const Raw = el.val();
      DebounceSettingSave(Setting.Key, 600, async () => {
        let NewValue = parseInt(String(Raw), 10);
        if (isNaN(NewValue)) NewValue = Number(Setting.Value); // keep previous until valid
        if (hasMin && NewValue < Setting.Min!) NewValue = Setting.Min!;
        if (hasMax && NewValue > Setting.Max!) NewValue = Setting.Max!;
        if (NewValue === Setting.Value) return;
        StoreSettingValue(Setting, NewValue);
        const [Err] = await window.API.SetSetting(Setting.Key, NewValue);
        if (Err) Notify(`[${Setting.Title}] ${Err}`, 'error', 2200);
      });
    });
}

function RenderSliderSetting($target: JQuery, Setting: SettingView): void {
  const min = typeof Setting.Min === 'number' ? Setting.Min : 0;
  const max = typeof Setting.Max === 'number' ? Setting.Max : 100;
  const unit = Setting.Unit ? Safe(Setting.Unit) : '';
  $target.append(`<div class="bg-ghost p-2 rounded d-grid gap-1 text-start">
					<div class="d-flex justify-content-between align-items-center">
						<span>${Setting.Title}</span>
						<span class="text-sm text-muted" id="SETTING_${Setting.Key}_VALUE">${FormatSettingValue(Safe(Setting.Value), unit)}</span>
					</div>
					${DescriptionLine(Setting.Description)}
					<input type="range" class="form-range" id="SETTING_${
            Setting.Key
          }" min="${min}" max="${max}" step="1" value="${Safe(Setting.Value)}" />
				</div>`);
  $(`#SETTING_${Setting.Key}`)
    .off('input')
    .on('input', function () {
      const el = $(this);
      let NewValue = parseInt(String(el.val()), 10);
      if (isNaN(NewValue)) NewValue = Number(Setting.Value);
      if (NewValue < min) NewValue = min;
      if (NewValue > max) NewValue = max;
      // Update the readout immediately; persistence is debounced so we
      // don't hammer the DB while the user drags the handle.
      $(`#SETTING_${Setting.Key}_VALUE`).text(FormatSettingValue(NewValue, Setting.Unit));
      DebounceSettingSave(Setting.Key, 400, async () => {
        if (NewValue === Setting.Value) return;
        StoreSettingValue(Setting, NewValue);
        await window.API.SetSetting(Setting.Key, NewValue);
      });
    });
}

function RenderOptionSetting($target: JQuery, Setting: SettingView): void {
  let optionsHtml = '';
  if (Array.isArray(Setting.Options)) {
    for (const opt of Setting.Options) {
      optionsHtml += `<option value="${Safe(opt)}" ${Setting.Value === opt ? 'selected' : ''}>${Safe(
        opt
      )}</option>`;
    }
  }
  // A dropdown of short choices sits beside its label; a long one keeps
  // the full width under it.
  const isShort =
    Array.isArray(Setting.Options) &&
    Setting.Options.every((opt) => String(opt).length <= SHORT_OPTION_LENGTH);
  const selectHtml = `<select class="form-select form-select-sm bg-ghost-light text-light border-0" id="SETTING_${Setting.Key}">${optionsHtml}</select>`;
  $target.append(`<div class="bg-ghost p-2 rounded text-start ${
    isShort ? 'setting-inline' : 'd-grid gap-1'
  }">
					<div class="d-grid${isShort ? ' setting-inline-label' : ''}">
						<span>${Setting.Title}</span>
						${DescriptionLine(Setting.Description)}
					</div>
					${isShort ? `<div class="setting-inline-control">${selectHtml}</div>` : selectHtml}
				</div>`);
  $(`#SETTING_${Setting.Key}`)
    .off('change')
    .on('change', async function () {
      const NewValue = $(this).val();
      if (NewValue === Setting.Value) return;
      StoreSettingValue(Setting, String(NewValue ?? ''));
      await window.API.SetSetting(Setting.Key, NewValue);
    });
}
