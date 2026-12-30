// The cards in the bottom right corner: what goes on with the files of the clients while
// no client's window is open to show it (desktop only). A click opens that client.
//
// They leave the corner to the client's window while that is open: it has a bar of its own
// (lib/transfer-bar), and the picture of Remote Desktop comes down to there.
import type { FileJobAction } from '@showtrak/protocol';
import { IDOf, IsJob, PageActivities, type Activity } from './lib/activities';
import { CanShow, DescribeProgress } from './lib/transfer-bar';
import { __LastClients } from './state';
import { Capabilities } from './state/capabilities';
import { HandleNonFatalError } from './utils';

const MODAL_ID = 'SHOWTRAK_CLIENT_INFO';

const CARD_HTML = `
  <button type="button" class="activity-card-open" data-part="open">
    <span class="activity-card-head">
      <i class="bi" data-part="icon" aria-hidden="true"></i>
      <span class="activity-card-name" data-part="name"></span>
      <span class="activity-card-tail" data-part="tail"></span>
    </span>
    <span class="activity-card-track" data-part="track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="Progress"><span data-part="fill"></span></span>
    <span class="activity-card-detail">
      <span class="activity-card-where" data-part="where"></span>
      <span class="activity-card-state" data-part="state"></span>
    </span>
  </button>
  <button type="button" class="btn btn-sm btn-light activity-card-button" data-part="show" title="Show" aria-label="Show"><i class="bi bi-folder2-open" aria-hidden="true"></i></button>
  <button type="button" class="btn btn-sm btn-light activity-card-button" data-part="stop"><i class="bi bi-x-lg" aria-hidden="true"></i></button>`;

const JOB_ICONS: Record<FileJobAction, string> = {
  copy: 'bi-files',
  move: 'bi-folder-symlink',
  delete: 'bi-trash',
};

function IconOf(View: Activity): string {
  if (IsJob(View)) return JOB_ICONS[View.Action];
  if (View.Between) return JOB_ICONS[View.Between.Move ? 'move' : 'copy'];
  return View.Direction === 'to-server' ? 'bi-download' : 'bi-upload';
}

/** `FOH`, or `FOH to Lighting`. */
export function WhereOf(View: Activity, NameOf: (UUID: string) => string): string {
  if (IsJob(View) || !View.Between) return NameOf(View.UUID);
  return `${View.Between.From.Name} to ${View.Between.To.Name}`;
}

function ClientName(UUID: string): string {
  const Client = __LastClients.find((Each) => Each.UUID === UUID);
  return Client?.Nickname || Client?.Hostname || '';
}

interface Card {
  Root: HTMLElement;
  Part(Name: string): HTMLElement;
  View: Activity;
}

const Cards = new Map<string, Card>();
let Host: HTMLElement | null = null;
let IsModalOpen = false;

async function OpenClient({ UUID }: Activity): Promise<void> {
  const { OpenClientInfo } = await import('./client-info-modal');
  await OpenClientInfo(UUID, { Tab: 'files' });
}

function MakeCard(View: Activity): Card {
  const Root = document.createElement('div');
  Root.className = 'activity-card';
  Root.setAttribute('role', 'listitem');
  Root.innerHTML = CARD_HTML;
  const Part = (Name: string) => Root.querySelector<HTMLElement>(`[data-part="${Name}"]`)!;
  const Made: Card = { Root, Part, View };
  Part('open').addEventListener('click', () => {
    OpenClient(Made.View).catch((Err: unknown) => HandleNonFatalError('Activities:Open', Err));
  });
  Part('show').addEventListener('click', () => PageActivities().ShowDownload(Made.View));
  Part('stop').addEventListener('click', () => PageActivities().Stop(Made.View));
  return Made;
}

function DrawCard({ Root, Part, View }: Card): void {
  const Words = DescribeProgress(View);
  const IsBusy = Words.Kind === 'busy';
  const Text = { name: Words.Name, tail: Words.Tail, where: WhereOf(View, ClientName) };
  for (const [Name, Said] of Object.entries(Text)) Part(Name).textContent = Said;
  Part('icon').className = `bi ${IconOf(View)}`;
  Part('state').textContent = Words.Left || Words.Brief || Words.State;
  Part('open').title = [
    `${Words.Name}${Words.Tail}`,
    Words.State,
    ...View.Problems.map(({ Path, Error }) => `${Path}: ${Error}`),
  ]
    .filter(Boolean)
    .join('\n');
  Root.dataset.kind = Words.Kind;
  Root.classList.toggle('is-uncounted', IsBusy && Words.Percent === null);
  const Track = Part('track');
  Track.classList.toggle('d-none', Words.Percent === null && !IsBusy);
  Track.ariaValueNow = String(Words.Percent ?? 0);
  Part('fill').style.transform = `scaleX(${(Words.Percent ?? 0) / 100})`;
  Part('show').classList.toggle('d-none', !CanShow(View));
  const Stop = Part('stop');
  Stop.title = Stop.ariaLabel = IsBusy ? 'Cancel' : 'Close';
}

function Draw(): void {
  if (!Host) return;
  const Shown = IsModalOpen ? [] : PageActivities().Shown;
  Host.classList.toggle('d-none', !Shown.length);
  const IDs = new Set(Shown.map(IDOf));
  for (const [ID, { Root }] of Cards) {
    if (IDs.has(ID)) continue;
    Root.remove();
    Cards.delete(ID);
  }
  for (const View of Shown) {
    const ID = IDOf(View);
    let Card = Cards.get(ID);
    if (!Card) {
      Card = MakeCard(View);
      Cards.set(ID, Card);
      Host.append(Card.Root);
    }
    Card.View = View;
    DrawCard(Card);
  }
}

export function InitActivityFloat(): void {
  if (Capabilities.isWeb) return;
  Host = document.getElementById('ACTIVITIES_FLOAT');
  PageActivities().Listen(Draw);
  const Follow = (Open: boolean) => () => {
    IsModalOpen = Open;
    Draw();
  };
  $(`#${MODAL_ID}`)
    .on('show.bs.modal.activities', Follow(true))
    .on('hidden.bs.modal.activities', Follow(false));
}
