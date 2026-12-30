// Where a window was when it was last open, by a name for the window: a small file of
// this installation's own (AppData), because it is about the screens of this computer
// and not about the show. Losing it costs nothing, so nothing here ever fails.
import fs from 'fs';
import { screen } from 'electron/main';
import { Manager as AppDataManager } from '../Modules/AppData';
import { CreateLogger } from '../Modules/Logger';

const Logger = CreateLogger('Main');

/** The ones used longest ago are forgotten. */
const MOST_PLACES = 100;
// This much of the window's top has to be on a screen, or it could not be moved back.
const GRIP_WIDTH = 120;
const GRIP_HEIGHT = 24;

export interface WindowPlace {
  x: number;
  y: number;
  width: number;
  height: number;
}

function IsPlace(Value: unknown): Value is WindowPlace {
  if (!Value || typeof Value !== 'object') return false;
  const { x, y, width, height } = Value as WindowPlace;
  return [x, y, width, height].every(Number.isInteger) && width > 0 && height > 0;
}

function ReadPlaces(): Map<string, WindowPlace> {
  try {
    const Text = fs.readFileSync(AppDataManager.GetWindowPlacesFilePath(), 'utf8');
    const Stored = JSON.parse(Text) as unknown;
    if (!Stored || typeof Stored !== 'object') return new Map();
    return new Map(
      Object.entries(Stored).filter((Entry): Entry is [string, WindowPlace] => IsPlace(Entry[1]))
    );
  } catch {
    return new Map();
  }
}

/** Whether a window there can be seen, and moved, on the screens there are now. */
export function IsReachable(Place: WindowPlace, Areas: readonly WindowPlace[]): boolean {
  return Areas.some((Area) => {
    const Across = Math.min(Place.x + Place.width, Area.x + Area.width) - Math.max(Place.x, Area.x);
    const Down = Math.min(Place.y + GRIP_HEIGHT, Area.y + Area.height) - Math.max(Place.y, Area.y);
    return Across >= Math.min(GRIP_WIDTH, Place.width) && Down >= GRIP_HEIGHT;
  });
}

const WorkAreas = () => screen.getAllDisplays().map((Display) => Display.workArea);

const Overlap = (A: WindowPlace, B: WindowPlace): number =>
  Math.max(0, Math.min(A.x + A.width, B.x + B.width) - Math.max(A.x, B.x)) *
  Math.max(0, Math.min(A.y + A.height, B.y + B.height) - Math.max(A.y, B.y));

/**
 * The place as it was, or moved in, and made smaller if it has to be, when part of it
 * is off the screens: after a change of scaling, or on a smaller monitor, a window
 * would open with its own buttons out of sight.
 */
export function OntoScreens(Place: WindowPlace): WindowPlace {
  const Areas = WorkAreas();
  const Shown = Areas.reduce((Sum, Area) => Sum + Overlap(Place, Area), 0);
  const [Area] = [...Areas].sort((A, B) => Overlap(Place, B) - Overlap(Place, A));
  if (!Area || Shown >= Place.width * Place.height) return Place;
  const width = Math.min(Place.width, Area.width);
  const height = Math.min(Place.height, Area.height);
  return {
    x: Math.min(Math.max(Place.x, Area.x), Area.x + Area.width - width),
    y: Math.min(Math.max(Place.y, Area.y), Area.y + Area.height - height),
    width,
    height,
  };
}

/** Where the window was, or only how large when that place is not there any more. */
export function RecallPlace(Name: string): WindowPlace | Omit<WindowPlace, 'x' | 'y'> | null {
  const Place = ReadPlaces().get(Name);
  if (!Place) return null;
  const Areas = WorkAreas();
  if (IsReachable(Place, Areas)) return Place;
  return { width: Place.width, height: Place.height };
}

export function StorePlace(Name: string, Place: WindowPlace): void {
  const Places = ReadPlaces();
  Places.delete(Name);
  Places.set(Name, Place);
  try {
    fs.writeFileSync(
      AppDataManager.GetWindowPlacesFilePath(),
      JSON.stringify(Object.fromEntries([...Places].slice(-MOST_PLACES)))
    );
  } catch (Err) {
    Logger.warn('Failed to remember where a window was:', Err);
  }
}
