// The Variables tab of a client's view modal: one row per variable defined in the
// show. ./client-info-edit saves what is typed into them with its other fields.
import type { ClientVariableView } from '@showtrak/protocol';
import { Safe } from './utils';
import { Editing, Mounted } from './client-info-edit-state';

const LIST_ID = 'CLIENT_INFO_VARIABLES_LIST';

function RenderHint(): void {
  $('#CLIENT_INFO_VARIABLES_HINT').text(
    !Mounted?.Variables.length
      ? 'No variables are defined. Create them in the Variable Manager.'
      : Editing
        ? 'Leave a field empty to use the default.'
        : "Available to this client's scripts."
  );
}

function BuildRow(Variable: ClientVariableView): HTMLElement {
  const ID = String(Variable.VariableID);
  const Row = document.createElement('div');
  Row.className = 'client-info-variable';
  Row.setAttribute('data-variable-row', ID);
  // Edit mode floats a reset button where the Info fields carry their copy
  // button: it empties the field, which is what "use the default" means.
  Row.innerHTML = `
      <div class="form-floating ${Editing ? 'has-copy' : ''}">
        <input
          type="text"
          class="form-control ${Editing ? 'ci-draft ci-variable' : 'disabled'}"
          id="CLIENT_INFO_VARIABLE_${Safe(ID)}"
          data-variableid="${Safe(ID)}"
          autocomplete="off"
          spellcheck="false"
          ${Editing ? '' : 'disabled'}
        />
        <label for="CLIENT_INFO_VARIABLE_${Safe(ID)}"></label>
        ${
          Editing
            ? `<button type="button" class="field-reset-btn" data-target="#CLIENT_INFO_VARIABLE_${Safe(ID)}" title="Reset to Default"><i class="bi bi-arrow-counterclockwise"></i></button>`
            : ''
        }
      </div>
      <div class="client-info-variable-note"></div>`;
  const Input = Row.querySelector('input') as HTMLInputElement;
  // Values go in through properties, never the markup, so quotes in a value
  // cannot break out of an attribute.
  if (Variable.Value != null) Input.value = String(Variable.Value);
  else Input.value = Editing ? '' : Variable.DefaultValue || '';
  DescribeRow(Row, Variable);
  SyncResetButton(Input);
  return Row;
}

// Everything in a row but the value: its name and what its default is.
function DescribeRow(Row: HTMLElement, Variable: ClientVariableView): void {
  const Default = Variable.DefaultValue || '';
  const Note = Row.querySelector('.client-info-variable-note') as HTMLElement;
  (Row.querySelector('label') as HTMLElement).textContent = Variable.EnvironmentKey;
  Row.querySelector('.field-reset-btn')?.setAttribute(
    'aria-label',
    `Reset ${Variable.EnvironmentKey} to default`
  );
  if (Editing) {
    (Row.querySelector('input') as HTMLInputElement).placeholder = Default;
    Note.textContent = Default ? `Default: ${Default}` : 'No default value';
  } else if (Variable.Value != null) {
    Note.textContent = 'Set for this client';
  } else {
    Note.textContent = Default ? 'Default value' : 'Not set';
  }
}

/**
 * Draw every row. Editable rows hold this client's own value; empty means "use
 * the default", and the default is named underneath so an empty box never reads as
 * an unexplained blank. Read-only rows show the value the client's scripts
 * actually get.
 */
export function RenderVariables(): void {
  const List = document.getElementById(LIST_ID);
  if (!List || !Mounted) return;
  RenderHint();
  List.innerHTML = '';
  for (const Variable of Mounted.Variables) List.appendChild(BuildRow(Variable));
}

/**
 * Bring the editable rows up to date without redrawing them: a row that stays
 * keeps its box, with the cursor and whatever is being typed in it. Values are
 * the caller's (AutosaveForm.Sync), which knows which boxes are being edited.
 */
export function SyncVariableRows(): void {
  const List = document.getElementById(LIST_ID);
  if (!List || !Mounted) return;
  RenderHint();
  const Rows = new Map<string, HTMLElement>();
  List.querySelectorAll<HTMLElement>('[data-variable-row]').forEach((Row) => {
    Rows.set(String(Row.getAttribute('data-variable-row')), Row);
  });
  const Kept = new Set(Mounted.Variables.map((Variable) => String(Variable.VariableID)));
  for (const [ID, Row] of Rows) if (!Kept.has(ID)) Row.remove();

  let Place = List.firstElementChild;
  for (const Variable of Mounted.Variables) {
    const Existing = Rows.get(String(Variable.VariableID));
    if (Existing) DescribeRow(Existing, Variable);
    const Row = Existing || BuildRow(Variable);
    // Moved only when out of place: moving a box takes the cursor out of it.
    if (Place === Row) Place = Row.nextElementSibling;
    else List.insertBefore(Row, Place);
  }
}

/** A reset button has nothing to do while its field is already empty. */
export function SyncResetButton(Input: HTMLInputElement): void {
  const Button = Input.parentElement?.querySelector<HTMLButtonElement>('.field-reset-btn');
  if (Button) Button.disabled = Input.value === '';
}

export function ResetVariable(Button: HTMLElement): void {
  if (!Editing) return;
  const Input = document.querySelector<HTMLInputElement>(Button.getAttribute('data-target') || '');
  if (!Input) return;
  Input.value = '';
  // The events a keystroke and leaving the field send: the second one saves it.
  Input.dispatchEvent(new Event('input', { bubbles: true }));
  Input.dispatchEvent(new Event('change', { bubbles: true }));
  Input.focus();
}
