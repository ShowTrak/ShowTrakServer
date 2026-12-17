// Whole-number parsing shared by the console, processor and amplifier methods:
// the channel and output lists in their settings, and the numbers their
// actions take as params.

// Unique whole numbers from 1 to 999, in the order given, keeping at most Cap
// of them. Anything else in the list is dropped.
export function ParseNumberList(Value: unknown, Cap = Infinity): number[] {
  const Raw = Array.isArray(Value) ? Value : Value == null || Value === '' ? [] : [Value];
  const Out: number[] = [];
  for (const Item of Raw) {
    const N = Number(String(Item == null ? '' : Item).trim());
    if (!Number.isInteger(N) || N < 1 || N > 999) continue;
    if (!Out.includes(N)) Out.push(N);
    if (Out.length >= Cap) break;
  }
  return Out;
}

// A whole number in [Min, Max], or null. Accepts numeric strings (OSC values).
export function ParseWhole(Value: unknown, Min: number, Max: number): number | null {
  if (Value == null || Value === '' || typeof Value === 'boolean') return null;
  const N = Number(typeof Value === 'string' ? Value.trim() : Value);
  return Number.isInteger(N) && N >= Min && N <= Max ? N : null;
}
