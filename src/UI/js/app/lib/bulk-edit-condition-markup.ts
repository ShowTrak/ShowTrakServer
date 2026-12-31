// The value cell of one condition in a bulk edit: what the clients have now, and
// the boxes a limit is typed into. Filled in afterwards, by the pane.
import type { ConditionField } from './bulk-edit-items';
import { Safe } from '../utils';

function LimitHtml(Field: ConditionField, Label: string): string {
  const Attributes = `data-bulk-limit aria-label="${Safe(Label)}"`;
  if (Field.Input === 'select') {
    const Options = (Field.Options ?? []).map(
      (Option) => `<option value="${Safe(Option.Value)}">${Safe(Option.Label)}</option>`
    );
    return `<select ${Attributes}><option value="" hidden>-</option>${Options.join('')}</select>`;
  }
  if (Field.Input === 'number') {
    const Bounds = `min="${Field.Min ?? 0}" ${Field.Max === undefined ? '' : `max="${Field.Max}"`}`;
    return `<input type="number" step="1" ${Bounds} ${Attributes} />`;
  }
  return `<input type="text" autocomplete="off" spellcheck="false" ${Attributes} />`;
}

export function CreateConditionInputs(Field: ConditionField): string {
  const Reading = '<span class="SHOWTRAK_AUDIO_COND_VALUE"></span>';
  switch (Field.Input) {
    case 'tick':
      return Reading;
    case 'select':
      return `${Reading}<span class="bulk-cond-inputs SHOWTRAK_AUDIO_COND_BOUND SHOWTRAK_SYSTEM_COND_SELECT">${LimitHtml(Field, Field.Label)}</span>`;
    case 'number':
      return `${Reading}<span class="bulk-cond-inputs SHOWTRAK_AUDIO_COND_BOUND">${LimitHtml(Field, Field.Label)}<span>${Safe(Field.Unit || '')}</span></span>`;
    case 'range':
      return `${Reading}<span class="bulk-cond-inputs SHOWTRAK_NET_COND_ADDRESS is-range">${LimitHtml(Field, `${Field.Label} start`)}<span>to</span>${LimitHtml(Field, `${Field.Label} end`)}</span>`;
    case 'text':
      return `${Reading}<span class="bulk-cond-inputs SHOWTRAK_NET_COND_ADDRESS">${LimitHtml(Field, Field.Label)}</span>`;
  }
}
