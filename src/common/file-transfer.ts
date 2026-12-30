// File transfers: how the server and its windows put them in words. Compiled into both
// programs: no Node and no DOM here.

const UNITS = ['KB', 'MB', 'GB', 'TB'];

/** `1.2 GB`, counted as everywhere else in the app. */
export function FormatFileSize(Bytes: number): string {
  let Value = Math.max(0, Bytes) / 1024;
  let Unit = 0;
  while (Value >= 999.5 && Unit < UNITS.length - 1) {
    Value /= 1024;
    Unit += 1;
  }
  const Rounded = Value < 9.95 ? Math.round(Value * 10) / 10 : Math.round(Value);
  if (!Rounded) return Bytes > 0 ? '1 KB' : '0 KB';
  return `${Rounded} ${UNITS[Unit]}`;
}

/** What is known of a transfer when it is named. */
export interface TransferSubject {
  Name: string | null;
  Total: { Files: number; Folders: number };
}

const Counted = (Count: number, One: string) =>
  `${Count.toLocaleString('en')} ${One}${Count === 1 ? '' : 's'}`;

/** `show.wav`, or `12 files`. */
export function DescribeTransfer({ Name, Total }: TransferSubject): string {
  if (Name) return Name;
  // Several, which their client has not counted yet.
  if (!Total.Files && !Total.Folders) return 'files';
  return Total.Files ? Counted(Total.Files, 'file') : Counted(Total.Folders, 'folder');
}

/** `About 2 min left`, from what is left and how fast it goes. Null when nobody can say. */
export function DescribeTimeLeft(Bytes: number, BytesPerSecond: number): string | null {
  if (BytesPerSecond <= 0) return null;
  const Seconds = Bytes / BytesPerSecond;
  if (Seconds < 60) return `${Math.max(1, Math.ceil(Seconds))} s left`;
  if (Seconds < 90 * 60) return `${Math.round(Seconds / 60)} min left`;
  if (Seconds < 48 * 3600) return `${Math.round(Seconds / 3600)} h left`;
  return `${Math.round(Seconds / 86400)} days left`;
}
