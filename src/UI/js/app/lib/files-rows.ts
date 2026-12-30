// The Files tab: where the rows of a list or a grid are. Those of a list are all as high
// as each other. One of a grid is as high as the longest name in it needs, and no more.

export interface FileRows {
  readonly Count: number;
  /** Of all of them, without the gutter after the last. */
  readonly Height: number;
  TopOf(Row: number): number;
  HeightOf(Row: number): number;
  /** The row there, or whose gutter it is. The first or the last beyond either end. */
  RowAt(Y: number): number;
}

export function EvenRows(Count: number, Height: number): FileRows {
  return {
    Count,
    Height: Count * Height,
    TopOf: (Row) => Row * Height,
    HeightOf: () => Height,
    RowAt: (Y) => Math.max(0, Math.min(Count - 1, Math.floor(Y / Height))),
  };
}

export function UnevenRows(Heights: readonly number[], Gutter: number): FileRows {
  const Tops: number[] = [];
  let Top = 0;
  for (const Height of Heights) {
    Tops.push(Top);
    Top += Height + Gutter;
  }
  return {
    Count: Heights.length,
    Height: Math.max(0, Top - Gutter),
    TopOf: (Row) => Tops[Row] ?? Top,
    HeightOf: (Row) => Heights[Row] ?? 0,
    RowAt(Y) {
      let [First, Last] = [0, Math.max(0, Tops.length - 1)];
      while (First < Last) {
        const Middle = Math.ceil((First + Last) / 2);
        if (Tops[Middle]! <= Y) First = Middle;
        else Last = Middle - 1;
      }
      return First;
    },
  };
}

/** The first and the last row that a stretch touches: not one of which it is in the gutter. */
export function RowsTouched(Rows: FileRows, From: number, To: number): [number, number] {
  const First = Rows.RowAt(From);
  const IsPast = From > Rows.TopOf(First) + Rows.HeightOf(First);
  return [IsPast ? First + 1 : First, Rows.RowAt(To)];
}

/** Rows of so many beside each other, each as high as the highest in it. */
export function RowsOf<T>(
  Items: readonly T[],
  Columns: number,
  HeightOf: (Item: T) => number,
  Gutter: number
): FileRows {
  const Heights: number[] = [];
  Items.forEach((Item, At) => {
    const Row = Math.floor(At / Columns);
    Heights[Row] = Math.max(Heights[Row] ?? 0, HeightOf(Item));
  });
  return UnevenRows(Heights, Gutter);
}

/** Longer than this it takes two lines, whatever the letters. */
const SURELY_LONG = 60;

/** How wide a name is as text. Each is measured once: a folder can have very many. */
export function NameMeasure(Font: () => string): (Name: string) => number {
  const Known = new Map<string, number>();
  let Context: CanvasRenderingContext2D | null = null;
  return (Name) => {
    if (Name.length > SURELY_LONG || Name.includes('\n')) return Infinity;
    let Width = Known.get(Name);
    if (Width === undefined) {
      if (!Context) {
        Context = document.createElement('canvas').getContext('2d');
        if (Context) Context.font = Font();
      }
      Width = Context?.measureText(Name).width ?? Infinity;
      if (Known.size > 50_000) Known.clear();
      Known.set(Name, Width);
    }
    return Width;
  };
}
