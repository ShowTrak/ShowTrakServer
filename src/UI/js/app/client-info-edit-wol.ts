// The client editor's Wake on LAN pane: the client's MAC addresses, and adding
// them by hand, from the client's own network interfaces or from its FOG host.
// One operation at a time; each ends with a fresh copy of the client.
import { HandleNonFatalError, Safe } from './utils';
import { ShowFieldError } from './autosave-fields';
import { Notify } from './selection-init';
import {
  CollectClientMacCandidates,
  MissingMacAddresses,
  NormalizeMac,
} from './lib/client-info-edit';
import { Busy, Editing, Mounted, ReloadClient, setBusy } from './client-info-edit-state';

export function RenderMacList(): void {
  if (!Mounted) return;
  const Client = Mounted.Client;
  const Entries = Array.isArray(Client.MacAddresses) ? Client.MacAddresses : [];
  const ActiveMac = String(Client.MacAddress || '')
    .toUpperCase()
    .replace(/-/g, ':');

  if (!Entries.length) {
    $('#CLIENT_INFO_MAC_LIST').html(
      '<div class="mac-address-empty">No MAC addresses on record.</div>'
    );
  } else {
    let Html = '';
    for (const Entry of Entries) {
      const Mac = String(Entry.MacAddress || '');
      const IsActive = !!ActiveMac && Mac === ActiveMac;
      // Manual entries are labelled so typed addresses can be told from reported
      // ones: the two behave differently on removal (a reported address the
      // client still has comes back on its next report).
      const Tag = IsActive
        ? '<span class="mac-address-tag is-active">Active</span>'
        : Entry.Source === 'Manual'
          ? '<span class="mac-address-tag">Manual</span>'
          : '';
      const Interface = Entry.InterfaceName
        ? `<span class="mac-address-iface">${Safe(Entry.InterfaceName)}</span>`
        : '';
      const Remove = Editing
        ? `<button type="button" class="mac-address-remove" data-mac="${Safe(Mac)}" title="Remove ${Safe(Mac)}" ${Busy ? 'disabled' : ''}><i class="bi bi-x-lg"></i></button>`
        : '';
      Html += `
        <div class="mac-address-item">
          <span class="mac-address-value">${Safe(Mac)}</span>
          ${Interface}
          ${Tag}
          ${Remove}
        </div>`;
    }
    $('#CLIENT_INFO_MAC_LIST').html(Html);
  }

  $('#CLIENT_INFO_MAC_ADD, #CLIENT_INFO_MAC_FROM_CLIENT').prop('disabled', Busy);
}

export function RenderFogMacButton(): void {
  if (!Mounted) return;
  const { Fog } = Mounted;
  const $Button = $('#CLIENT_INFO_MAC_FROM_FOG').toggleClass('d-none', !Fog.Available);
  const $Hint = $('#CLIENT_INFO_MAC_FOG_HINT');
  if (!Fog.Available) {
    $Hint.addClass('d-none');
    return;
  }
  $Button.prop('disabled', Busy || !Fog.LinkedID);
  $Hint
    .toggleClass('d-none', !!Fog.LinkedID)
    .text('Link this client to a FOG host on the Info tab to fetch its addresses.');
}

async function WithBusy(Work: () => Promise<void>): Promise<void> {
  if (Busy || !Mounted || !Editing) return;
  setBusy(true);
  RenderMacList();
  RenderFogMacButton();
  try {
    await Work();
  } catch (err) {
    HandleNonFatalError('ClientInfoEdit:MacAddresses', err);
    await Notify('Failed to update MAC addresses.', 'error');
  } finally {
    setBusy(false);
    await ReloadClient();
    RenderMacList();
    RenderFogMacButton();
  }
}

export async function RemoveMac(Mac: string): Promise<void> {
  if (!Mac) return;
  await WithBusy(async () => {
    const [Err] = await window.API.RemoveClientMacAddress(Mounted!.UUID, Mac);
    if (Err) await Notify(String(Err), 'error');
  });
}

export async function AddTypedMac(): Promise<void> {
  const $Input = $('#CLIENT_INFO_MAC_INPUT');
  const Raw = String($Input.val() || '').trim();
  if (!Raw) return;
  if (!NormalizeMac(Raw)) {
    ShowFieldError('#CLIENT_INFO_MAC_INPUT', 'Enter a MAC address, like AA:BB:CC:DD:EE:FF.');
    return;
  }
  await WithBusy(async () => {
    const [Err] = await window.API.AddClientMacAddress(Mounted!.UUID, Raw);
    if (Err) {
      ShowFieldError('#CLIENT_INFO_MAC_INPUT', String(Err));
      return;
    }
    ShowFieldError('#CLIENT_INFO_MAC_INPUT', null);
    $Input.val('');
  });
  // The box was disabled meanwhile, which took the cursor out of it: back, to fix
  // what was refused or to type the next one.
  if (Mounted && Editing && document.activeElement === document.body) $Input.trigger('focus');
}

// Add each address one by one, through the same channel as a typed address, and
// report how many landed. Returns early on the first refusal.
async function AddMacs(Macs: string[], Source: string): Promise<void> {
  let Added = 0;
  for (const Mac of Macs) {
    const [Err] = await window.API.AddClientMacAddress(Mounted!.UUID, Mac);
    if (Err) {
      await Notify(`Failed to add ${Mac}: ${Err}`, 'error');
      break;
    }
    Added += 1;
  }
  if (Added) {
    await Notify(`Added ${Added} MAC address${Added === 1 ? '' : 'es'} from ${Source}.`, 'success');
  }
}

export async function AddMacsFromClient(): Promise<void> {
  await WithBusy(async () => {
    const Client = (await ReloadClient()) || Mounted!.Client;
    const Interfaces = Array.isArray(Client.NetworkInterfaces) ? Client.NetworkInterfaces : [];
    if (!Interfaces.length) {
      await Notify('This client has not reported its network interfaces yet.', 'info');
      return;
    }
    const Candidates = CollectClientMacCandidates(Interfaces).map((Entry) => Entry.MacAddress);
    const Missing = MissingMacAddresses(Candidates, Client.MacAddresses);
    if (!Missing.length) {
      await Notify('Every address this client reports is already listed.', 'info');
      return;
    }
    await AddMacs(Missing, 'the client');
  });
}

export async function AddMacsFromFog(): Promise<void> {
  await WithBusy(async () => {
    const LinkedID = Mounted!.Fog.LinkedID;
    if (!LinkedID) return;
    // Asked fresh, not from the list loaded when the modal opened: the point is
    // to pick up whatever FOG holds now.
    const [Err, Hosts] = await window.API.GetFogHosts();
    if (Err) {
      await Notify(String(Err), 'error');
      return;
    }
    const Host = (Array.isArray(Hosts) ? Hosts : []).find((Entry) => Entry.FogHostID === LinkedID);
    if (!Host) {
      await Notify('The linked FOG host is unavailable.', 'error');
      return;
    }
    const FromFog =
      Array.isArray(Host.MacAddresses) && Host.MacAddresses.length
        ? Host.MacAddresses
        : Host.MacAddress
          ? [Host.MacAddress]
          : [];
    if (!FromFog.length) {
      await Notify('FOG holds no MAC addresses for this host.', 'info');
      return;
    }
    const Missing = MissingMacAddresses(FromFog, Mounted!.Client.MacAddresses);
    if (!Missing.length) {
      await Notify('Every address FOG holds for this host is already listed.', 'info');
      return;
    }
    await AddMacs(Missing, 'FOG');
  });
}
