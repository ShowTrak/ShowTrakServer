// The MAC addresses a client is known by (its Wake-on-LAN targets): adding or
// removing one, and merging the addresses a client reports.
import { CreateLogger } from '../Logger';
import { Manager as DB } from '../DB';
import { CreateClientMacAddressesRepository } from '../DB/repositories/client-mac-addresses';
import { NormalizeMacAddress, IsExternalMacAddress } from '../MacAddress';
import { Manager as BroadcastManager } from '../Broadcast';
import { Ok, Fail } from '../Utils';
import type { Result } from '@showtrak/protocol';
import { RecordEdit } from '../AuditLog/edits';
import { Line, Value } from '../AuditLog/message';
import { AuditStep } from '../Shared/audit-names';
import { Manager } from './manager-cache';
import { MacAddresses } from './manager-monitored';
import { ClientAuditBase } from './manager-audit';

const Logger = CreateLogger('ClientManager');

const MacAddressesRepo = CreateClientMacAddressesRepository(DB);

// How stale a MAC's LastSeen must be before a client re-reporting it is worth a
// DB write. SystemInfo arrives every 20s per client; LastSeen is only ever read
// at minute granularity, so refreshing it on every report would be write
// amplification for no observable gain.
const MAC_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

// Record one MAC against a client, or refresh it if already on file.
//
// 'Reported' addresses come from the client's own NIC enumeration and are
// filtered to physical, externally-reachable interfaces; loopback, virtual
// adapters and randomized Wi-Fi addresses cannot wake a machine and would only
// bloat the table. 'Manual' addresses skip that filter: an operator typing an
// address has context we don't (a NIC we have never seen, an unusual adapter),
// so only syntactic validity is enforced.
//
// Returns Ok(false) when a reported address was legitimately filtered out, so
// ingest can tell "rejected" from "stored" without treating it as an error.
export async function AddMacAddress(
  UUID: string,
  MacAddress: unknown,
  {
    Source = 'Manual',
    InterfaceName = null,
    markUnsaved = Source === 'Manual',
  }: {
    Source?: 'Reported' | 'Manual';
    InterfaceName?: string | null;
    markUnsaved?: boolean;
  } = {}
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  const Normalized = NormalizeMacAddress(MacAddress);
  if (!Normalized) return Fail('Invalid MAC address');
  if (Source === 'Reported' && !IsExternalMacAddress(Normalized)) return Ok(false);

  const Now = Date.now();
  const Existing = MacAddresses.getForClient(UUID, false)?.get(Normalized) || null;
  if (Existing) {
    // Already on file: refresh liveness only. Notably this does NOT relabel a
    // manual entry as 'Reported' once the client reports it, so the editor keeps
    // showing how the address got there.
    //
    // Throttled: SystemInfo arrives every 20s per client, and LastSeen is only
    // ever read at minute granularity, so writing on every report would be pure
    // write amplification (one UPDATE per MAC per client per 20s) for no gain.
    // The interface-name check is the exception: if the address has moved to a
    // different adapter that IS worth recording immediately.
    const InterfaceUnchanged = !InterfaceName || InterfaceName === Existing.InterfaceName;
    if (Now - (Existing.LastSeen || 0) < MAC_TOUCH_INTERVAL_MS && InterfaceUnchanged) {
      return Ok(false);
    }
    const [TouchErr] = await MacAddressesRepo.Touch(UUID, Normalized, InterfaceName, Now, {
      markUnsaved,
    });
    if (TouchErr) return Fail('Failed to update MAC address');
    MacAddresses.setForClient(UUID, Normalized, {
      ...Existing,
      InterfaceName: InterfaceName || Existing.InterfaceName,
      LastSeen: Now,
    });
    MacAddresses.applyState(Target);
    return Ok(false);
  }

  const [WriteErr] = await MacAddressesRepo.Add(
    UUID,
    Normalized,
    Source,
    InterfaceName || null,
    Now,
    { markUnsaved }
  );
  if (WriteErr) return Fail('Failed to save MAC address');

  MacAddresses.setForClient(UUID, Normalized, {
    MacAddress: Normalized,
    Source,
    InterfaceName: InterfaceName || null,
    FirstSeen: Now,
    LastSeen: Now,
  });
  MacAddresses.applyState(Target);
  BroadcastManager.emit('ClientUpdated', Target);
  Logger.log(`Client ${UUID} gained ${Source.toLowerCase()} MAC address ${Normalized}`);
  // A reported address is telemetry, not an edit.
  if (Source === 'Manual') {
    await AuditStep(() =>
      RecordEdit({
        ...ClientAuditBase(Target),
        Summary: Line('Added MAC address ', Value(Normalized)),
      })
    );
  }
  return Ok(true);
}

// Forget a MAC. A 'Reported' address the client still has comes back on its next
// NIC report; removal is for retiring addresses the machine no longer carries,
// not for permanently suppressing a live one.
export async function RemoveMacAddress(
  UUID: string,
  MacAddress: unknown
): Promise<Result<boolean>> {
  const [Err, Target] = await Manager.Get(UUID);
  if (Err) return Fail(Err);
  if (!Target) return Fail('Client Not Found');

  const Normalized = NormalizeMacAddress(MacAddress);
  if (!Normalized) return Fail('Invalid MAC address');
  const WasOnFile = !!MacAddresses.getForClient(UUID, false)?.get(Normalized);

  const [WriteErr] = await MacAddressesRepo.Remove(UUID, Normalized);
  if (WriteErr) return Fail('Failed to remove MAC address');

  MacAddresses.removeForClient(UUID, Normalized);
  MacAddresses.applyState(Target);
  // Clients.MacAddress is a denormalized copy of one of these rows, so clear it
  // when it is the one that just went, otherwise the editor's summary field
  // outlives the entry it mirrors. The next report repopulates it if live.
  if (NormalizeMacAddress(Target.MacAddress) === Normalized) {
    await Target.SetMacAddress(null, { markUnsaved: false });
  }
  BroadcastManager.emit('ClientUpdated', Target);
  Logger.log(`Client ${UUID} lost MAC address ${Normalized}`);
  if (WasOnFile) {
    await AuditStep(() =>
      RecordEdit({
        ...ClientAuditBase(Target),
        Summary: Line('Removed MAC address ', Value(Normalized)),
      })
    );
  }
  return Ok(true);
}

// Flatten a normalized NetworkInterfaces snapshot into (MAC, interface name)
// pairs worth storing. Addresses the OS marks `internal` (loopback, and on some
// platforms tunnel endpoints) are dropped here: they belong to no physical NIC
// and no magic packet sent to them could ever reach a sleeping machine.
export function CollectReportedMacAddresses(
  Interfaces: Array<{ name?: string; addresses?: Array<{ mac?: unknown; internal?: boolean }> }>
): Array<{ MacAddress: unknown; InterfaceName: string | null }> {
  const Collected: Array<{ MacAddress: unknown; InterfaceName: string | null }> = [];
  for (const Interface of Array.isArray(Interfaces) ? Interfaces : []) {
    const Name = Interface && Interface.name ? String(Interface.name) : null;
    const Addresses = Interface && Array.isArray(Interface.addresses) ? Interface.addresses : [];
    for (const Address of Addresses) {
      if (!Address || Address.internal) continue;
      if (!Address.mac) continue;
      Collected.push({ MacAddress: Address.mac, InterfaceName: Name });
    }
  }
  return Collected;
}

// Merge a batch of client-reported addresses. Additive by design: addresses
// absent from this report are left alone rather than pruned, because a NIC that
// is merely down (undocked laptop, disabled Wi-Fi) still wakes the machine and
// its address is worth keeping. Pruning stale entries is the operator's call.
export async function IngestReportedMacAddresses(
  UUID: string,
  Entries: Array<{ MacAddress: unknown; InterfaceName?: string | null }>
): Promise<void> {
  const Seen = new Set<string>();
  for (const Entry of Entries) {
    const Normalized = NormalizeMacAddress(Entry && Entry.MacAddress);
    if (!Normalized || Seen.has(Normalized)) continue;
    Seen.add(Normalized);
    // markUnsaved stays false: a client re-reporting the NICs it has always had
    // must not dirty the workspace, or every heartbeat would prompt a save.
    const [Err] = await Manager.AddMacAddress(UUID, Normalized, {
      Source: 'Reported',
      InterfaceName: (Entry && Entry.InterfaceName) || null,
      markUnsaved: false,
    });
    if (Err) Logger.error(`Failed to ingest MAC address ${Normalized} for ${UUID}`);
  }
}
