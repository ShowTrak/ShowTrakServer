// The Files tab: what is known of files and paths, and how it is put. No page here.
//
// Paths are the client's: it says which separator it uses, and they are only ever cut
// and joined at that.
import type { FileDrive, FileEntry, FilePlaces, FilePlatform } from '@showtrak/protocol';
import { FormatFileSize } from '../../../../common/file-transfer';

export interface FileItem {
  Name: string;
  /** Can be looked into. A macOS app is a folder too, and is shown as one thing. */
  IsFolder: boolean;
  Size: number;
  Modified: number;
  Hidden: boolean;
  Link: boolean;
  Package: boolean;
  /** Nobody here may look into it. */
  Blocked: boolean;
  /** Only the client's administrator helper may. */
  Admin: boolean;
  /** Its name cannot be written as text: it can be seen, and that is all. */
  Unusable: boolean;
}

export function ReadEntry([Name, Kind, Size, Modified, Flags]: FileEntry): FileItem {
  const Is = (Flag: string) => Flags.includes(Flag);
  const Package = Is('p');
  return {
    Name,
    IsFolder: Kind === 'd' && !Package,
    Size,
    Modified,
    Hidden: Is('h'),
    Link: Is('l'),
    Package,
    Blocked: Is('x'),
    Admin: Is('a'),
    Unusable: Is('u'),
  };
}

// --- Kinds of file ----------------------------------------------------------------------

type Look = 'audio' | 'video' | 'image' | 'text' | 'code' | 'archive' | 'app' | 'show' | 'other';

const ICONS: Record<Look, string> = {
  audio: 'bi-file-earmark-music',
  video: 'bi-file-earmark-play',
  image: 'bi-file-earmark-image',
  text: 'bi-file-earmark-text',
  code: 'bi-file-earmark-code',
  archive: 'bi-file-earmark-zip',
  app: 'bi-window',
  show: 'bi-collection-play',
  other: 'bi-file-earmark',
};

// Those with more of a name than their extension.
const KINDS: Record<string, [Look, string]> = {
  pdf: ['text', 'PDF Document'],
  txt: ['text', 'Text Document'],
  md: ['text', 'Markdown Document'],
  log: ['text', 'Log File'],
  rtf: ['text', 'Rich Text Document'],
  doc: ['text', 'Word Document'],
  docx: ['text', 'Word Document'],
  pages: ['text', 'Pages Document'],
  xls: ['text', 'Excel Spreadsheet'],
  xlsx: ['text', 'Excel Spreadsheet'],
  csv: ['text', 'CSV Table'],
  ppt: ['text', 'PowerPoint Presentation'],
  pptx: ['text', 'PowerPoint Presentation'],
  key: ['text', 'Keynote Presentation'],
  exe: ['app', 'Application'],
  app: ['app', 'Application'],
  appimage: ['app', 'Application'],
  msi: ['app', 'Installer'],
  pkg: ['app', 'Installer'],
  deb: ['app', 'Installer'],
  rpm: ['app', 'Installer'],
  dmg: ['archive', 'Disk Image'],
  iso: ['archive', 'Disk Image'],
  lnk: ['other', 'Shortcut'],
  dll: ['code', 'Library'],
  sys: ['code', 'System File'],
  qlab3: ['show', 'QLab Workspace'],
  qlab4: ['show', 'QLab Workspace'],
  qlab5: ['show', 'QLab Workspace'],
  showtrak: ['show', 'ShowTrak Show'],
  showtraktimers: ['show', 'ShowTrak Timers Show'],
  showtrakflow: ['show', 'ShowTrak Flow Show'],
};

const GROUPS: [Look, string, string][] = [
  ['audio', 'Audio', 'wav mp3 aif aiff aac m4a flac ogg opus wma caf mid midi'],
  ['video', 'Video', 'mp4 mov mkv avi m4v webm mxf mpg mpeg wmv ts'],
  ['image', 'Image', 'png jpg jpeg gif bmp tif tiff webp heic svg psd ai ico tga exr dds'],
  ['archive', 'Archive', 'zip 7z rar tar gz tgz bz2 xz cab'],
  ['code', 'Script', 'ps1 bat cmd sh zsh py js mjs vbs applescript scpt command'],
  ['code', 'File', 'json xml yaml yml ini cfg conf plist html css toml'],
];
for (const [Look, Kind, Extensions] of GROUPS) {
  for (const Extension of Extensions.split(' ')) {
    KINDS[Extension] = [Look, `${Extension.toUpperCase()} ${Kind}`];
  }
}

/** `wav` of `Rain.wav`. A name that starts with its only dot has none. */
export function ExtensionOf(Name: string): string {
  const At = Name.lastIndexOf('.');
  return At > 0 ? Name.slice(At + 1).toLowerCase() : '';
}

/** What it is, for the Type column. */
export function DescribeType(Item: FileItem): string {
  if (Item.IsFolder) return 'Folder';
  const Extension = ExtensionOf(Item.Name);
  if (Item.Package) return KINDS[Extension]?.[1] ?? 'Application';
  if (!Extension) return 'File';
  // More than that is part of a name rather than a kind of file.
  return (
    KINDS[Extension]?.[1] ??
    (Extension.length <= 10 && !Extension.includes(' ')
      ? `${Extension.toUpperCase()} File`
      : 'File')
  );
}

/** Its picture: an icon, and what colours it. */
export function PictureOf(Item: FileItem): { Icon: string; Look: Look | 'folder' } {
  if (Item.IsFolder) return { Icon: 'bi-folder-fill', Look: 'folder' };
  const Look = KINDS[ExtensionOf(Item.Name)]?.[0] ?? (Item.Package ? 'app' : 'other');
  return { Icon: ICONS[Look], Look };
}

const DRIVE_ICONS: Record<FileDrive['Kind'], string> = {
  fixed: 'bi-device-hdd',
  removable: 'bi-usb-drive',
  network: 'bi-hdd-network',
  optical: 'bi-disc',
};
const PLACE_ICONS: Record<string, string> = {
  home: 'bi-house',
  desktop: 'bi-display',
  documents: 'bi-file-earmark-text',
  downloads: 'bi-download',
  pictures: 'bi-image',
  music: 'bi-music-note-beamed',
  videos: 'bi-film',
};

export interface PlaceRow {
  Name: string;
  Path: string;
  Icon: string;
  Group: 'starred' | 'folders' | 'drives';
  /** How much of it is used, 0 to 1. Null for a folder, and a drive that does not say. */
  Used: number | null;
  /** What is free of a drive. */
  Detail: string;
  IsGone: boolean;
}

export function PlaceRows({ Folders, Drives }: FilePlaces): PlaceRow[] {
  return [
    ...Folders.map(({ Kind, Name, Path }) => ({
      Name,
      Path,
      Icon: PLACE_ICONS[Kind] ?? 'bi-folder',
      Group: 'folders' as const,
      Used: null,
      Detail: '',
      IsGone: false,
    })),
    ...Drives.map(({ Kind, Name, Path, Total, Free }) => ({
      Name: Name || Path,
      Path,
      Icon: DRIVE_ICONS[Kind],
      Group: 'drives' as const,
      Used: Total && Free !== null ? 1 - Free / Total : null,
      Detail: Free !== null ? `${FormatFileSize(Free)} free` : '',
      IsGone: false,
    })),
  ];
}

// --- Order ------------------------------------------------------------------------------

export type SortKey = 'name' | 'type' | 'size' | 'modified';
export interface SortOrder {
  Key: SortKey;
  Down: boolean;
}

const Names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Folders first, whichever way it goes. What is the same goes by name. */
export function SortItems(Items: readonly FileItem[], { Key, Down }: SortOrder): FileItem[] {
  const Way = Down ? -1 : 1;
  const Types = new Map<FileItem, string>();
  if (Key === 'type') for (const Item of Items) Types.set(Item, DescribeType(Item));
  const Compare = (A: FileItem, B: FileItem): number => {
    if (Key === 'type') return Names.compare(Types.get(A)!, Types.get(B)!);
    // The size of a folder is not known, so it cannot count.
    if (Key === 'size') return A.IsFolder ? 0 : A.Size - B.Size;
    return Key === 'modified' ? A.Modified - B.Modified : 0;
  };
  return [...Items].sort(
    (A, B) =>
      Number(B.IsFolder) - Number(A.IsFolder) ||
      Way * Compare(A, B) ||
      (Key === 'name' ? Way : 1) * (Names.compare(A.Name, B.Name) || (A.Name < B.Name ? -1 : 1))
  );
}

// --- Paths ------------------------------------------------------------------------------

export type Separator = '/' | '\\';

export function JoinPath(Folder: string, Name: string, Separator: Separator): string {
  return Folder.endsWith(Separator) ? Folder + Name : Folder + Separator + Name;
}

/** The same path or not, as far as this system can tell apart. */
export function IsSamePath(A: string, B: string, Separator: Separator): boolean {
  return Separator === '\\' ? A.toLowerCase() === B.toLowerCase() : A === B;
}

export const IsInside = (Path: string, Folder: string, Separator: Separator): boolean =>
  IsSamePath(
    Path.slice(0, JoinPath(Folder, '', Separator).length),
    JoinPath(Folder, '', Separator),
    Separator
  );

/** What every path on it starts with: `C:\`, `\\server\share\` or `/`. */
function RootOf(Path: string, Separator: Separator): string {
  if (Separator === '/') return '/';
  const [Root] = /^\\\\[^\\]+\\[^\\]+\\?|^[a-z]:\\?/i.exec(Path) ?? [Path];
  return Root.endsWith('\\') ? Root : `${Root}\\`;
}

/** The folder something is in, or null for the top of a drive. */
export function ParentOf(Path: string, Separator: Separator): string | null {
  const Root = RootOf(Path, Separator);
  if (Path.length <= Root.length) return null;
  const At = Path.lastIndexOf(Separator);
  return At < Root.length ? Root : Path.slice(0, At);
}

/** The drive it is on, of those there are. The longest wins: a stick is inside `/`. */
export function DriveOf(
  Path: string,
  Drives: readonly { Path: string; Name: string }[],
  Separator: Separator
): { Path: string; Name: string } {
  let Best: { Path: string; Name: string } | null = null;
  for (const Drive of Drives) {
    const IsOn = IsSamePath(Path, Drive.Path, Separator) || IsInside(Path, Drive.Path, Separator);
    if (IsOn && Drive.Path.length > (Best?.Path.length ?? 0)) Best = Drive;
  }
  const Root = RootOf(Path, Separator);
  return Best ?? { Path: Root, Name: Separator === '/' ? '/' : Root.slice(0, -1) };
}

export interface Crumb {
  Name: string;
  Path: string;
}

/** The way to a folder, from its drive down. */
export function CrumbsOf(
  Path: string,
  Drives: readonly { Path: string; Name: string }[],
  Separator: Separator
): Crumb[] {
  const Drive = DriveOf(Path, Drives, Separator);
  const Crumbs: Crumb[] = [{ Name: Drive.Name || Drive.Path, Path: Drive.Path }];
  let Here = Drive.Path;
  for (const Name of Path.slice(Drive.Path.length).split(Separator).filter(Boolean)) {
    Here = JoinPath(Here, Name, Separator);
    Crumbs.push({ Name, Path: Here });
  }
  return Crumbs;
}

/** `Rain` of `Rain.wav`: what is meant to be changed when it gets another name. */
export function StemLength(Item: FileItem): number {
  const Extension = Item.IsFolder ? '' : ExtensionOf(Item.Name);
  return Item.Name.length - (Extension ? Extension.length + 1 : 0);
}

/** `New Folder`, or the first `New Folder 2` that nothing is called. */
export function FreeName(Wanted: string, Taken: readonly FileItem[]): string {
  const There = new Set(Taken.map(({ Name }) => Name.toLowerCase()));
  for (let Number = 1; ; Number += 1) {
    const Name = Number === 1 ? Wanted : `${Wanted} ${Number}`;
    if (!There.has(Name.toLowerCase())) return Name;
  }
}

// --- Words ------------------------------------------------------------------------------

const Counted = (Count: number, One: string) =>
  `${Count.toLocaleString('en')} ${One}${Count === 1 ? '' : 's'}`;

const When = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export const DescribeModified = (Ms: number): string => (Ms > 0 ? When.format(Ms) : '');
export const DescribeSize = (Item: FileItem): string =>
  Item.IsFolder || Item.Package ? '' : FormatFileSize(Item.Size);

/** `1,204 items`, or `3 of 1,204 selected, 12 MB`. */
export function DescribeSelection(Items: readonly FileItem[], Chosen: readonly FileItem[]): string {
  if (!Chosen.length) return Counted(Items.length, 'item');
  const Words = `${Chosen.length.toLocaleString('en')} of ${Items.length.toLocaleString('en')} selected`;
  // What is in a folder was never counted.
  if (Chosen.some((Item) => Item.IsFolder || Item.Package)) return Words;
  return `${Words}, ${FormatFileSize(Chosen.reduce((Sum, { Size }) => Sum + Size, 0))}`;
}

/** All there is to say of one thing, for whoever keeps the mouse on it. */
export function DescribeItem(Item: FileItem): string {
  return [
    Item.Name,
    [DescribeType(Item), DescribeSize(Item)].filter(Boolean).join(', '),
    Item.Modified > 0 ? `Modified ${DescribeModified(Item.Modified)}` : '',
    Item.Blocked ? 'No permission to open it' : '',
    Item.Admin ? 'Opened as administrator' : '',
    Item.Link ? 'Link' : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** What the client's system calls its own things. */
export function SystemWords(Platform: FilePlatform | null): { Bin: string; Browser: string } {
  if (Platform === 'windows') return { Bin: 'Recycle Bin', Browser: 'File Explorer' };
  if (Platform === 'macos') return { Bin: 'Trash', Browser: 'Finder' };
  return { Bin: 'Trash', Browser: 'File Browser' };
}
