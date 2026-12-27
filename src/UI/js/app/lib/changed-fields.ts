// What an editor sends when it saves. An editor is filled once and stays open
// while other surfaces (the desktop, a browser, the Remote app) can change the
// same item, so sending every box back would undo their changes. It sends only
// what differs from the form as it was filled.

export function SameValue(A: unknown, B: unknown): boolean {
  return JSON.stringify(A) === JSON.stringify(B);
}

/**
 * The fields of `After` that differ from `Before`. Fields named together in
 * `Together` are one setting: when one of them changed, all of them travel.
 */
export function ChangedFields<T extends object>(
  Before: T,
  After: T,
  Together: ReadonlyArray<ReadonlyArray<string>> = []
): Partial<T> {
  const Old = Before as Record<string, unknown>;
  const New = After as Record<string, unknown>;
  const Changed = new Set(Object.keys(New).filter((Key) => !SameValue(Old[Key], New[Key])));
  for (const Set of Together) {
    if (Set.some((Key) => Changed.has(Key))) for (const Key of Set) Changed.add(Key);
  }
  return Object.fromEntries(Object.entries(New).filter(([Key]) => Changed.has(Key))) as Partial<T>;
}
