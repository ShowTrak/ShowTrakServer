// Thin, framework-agnostic wrappers over the Bootstrap modal show/hide calls
// that were previously scattered as raw `$('#id').modal('show')` sites across
// the renderer. Behaviour is intentionally identical (the jQuery plugin bridge
// is retained per REFACTOR_PLAN.md's "keep jQuery" decision); centralising the
// calls just gives one place to evolve modal handling later.

// Modals opened here that have not finished hiding yet.
const openIDs = new Set<string>();

/** Show the modal with the given element id. No-op if it isn't in the DOM. */
export function openModal(id: string): void {
  const $modal = $('#' + id);
  if ($modal.length && !openIDs.has(id)) {
    openIDs.add(id);
    $modal.one('hidden.bs.modal', () => openIDs.delete(id));
  }
  $modal.modal('show');
}

/**
 * Whether a modal opened with openModal is up, or on its way up: Bootstrap puts
 * its `show` class on only once the backdrop has faded in.
 */
export function isModalOpen(id: string): boolean {
  return openIDs.has(id);
}

/** Hide the modal with the given element id. */
export function closeModal(id: string): void {
  $('#' + id).modal('hide');
}

/** Hide every open modal (matches the legacy `$('.modal').modal('hide')`). */
export function closeAllModals(): void {
  $('.modal').modal('hide');
}

/** Run `fn` once, the next time the given modal finishes hiding. */
export function onceHidden(id: string, fn: () => void): void {
  $('#' + id).one('hidden.bs.modal', fn);
}
