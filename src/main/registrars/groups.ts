// IPC registrar: client groups (create/rename/delete/order/keybind/width/colour).
// Extracted verbatim from main.ts.

import { RPC } from '../rpc';
import { createTupleHandler, validationErrorTuple } from '../ipc/create-handler';
import type { Result } from '@showtrak/protocol';
import { Manager as GroupManager } from '../../Modules/GroupManager';
import { Manager as MonitoringTargetManager } from '../../Modules/MonitoringTargetManager';
import { Manager as DummyClientManager } from '../../Modules/DummyClientManager';
import { Manager as FreeKioskManager } from '../../Modules/FreeKioskManager';
import { Manager as ClientManager } from '../../Modules/ClientManager';
import { Manager as BroadcastManager } from '../../Modules/Broadcast';
import { Manager as IPCValidation } from '../../Modules/IPCValidation';

// The shape of the per-group edits: the group's ID and one more argument,
// validated in that order, then handed to `Run` unless no group is selected.
function GroupArgHandler<T, R>(
  Validate: (Raw: unknown) => T,
  Run: (GroupID: number, Value: T) => Promise<Result<R>> | Result<R>
) {
  return createTupleHandler<[number | null, T], R>(
    (GroupID: unknown, Raw: unknown) => [IPCValidation.GroupID(GroupID), Validate(Raw)],
    (GroupID: number | null, Value: T) =>
      GroupID == null ? ['No group selected', null] : Run(GroupID, Value)
  );
}

// The groups themselves: listing, creating, renaming and deleting them, and
// their per-group settings.
function registerGroupEdits(): void {
  RPC.handle('GetAllGroups', async (_Event: unknown) => {
    const [Err, Groups] = await GroupManager.GetAll();
    if (Err) return [];
    if (!Groups) return [];
    return Groups;
  });

  RPC.handle(
    'CreateGroup',
    createTupleHandler<[string], unknown>(
      (Title: unknown) => IPCValidation.GroupTitle(Title),
      (Title: string) => GroupManager.Create(Title)
    )
  );

  RPC.handle(
    'RenameGroup',
    GroupArgHandler(
      (Title) => IPCValidation.GroupTitle(Title),
      (GroupID, Title) => GroupManager.Rename(GroupID, Title)
    )
  );

  RPC.handle(
    'DeleteGroup',
    createTupleHandler<[number | null], unknown>(
      (GroupID: unknown) => IPCValidation.GroupID(GroupID),
      (GroupID: number | null) =>
        GroupID == null ? ['No group selected', null] : GroupManager.Delete(GroupID)
    )
  );

  RPC.handle(
    'Groups:SetFullWidth',
    GroupArgHandler(
      (FullWidth) => IPCValidation.Boolean(FullWidth, 'FullWidth'),
      (GroupID, FullWidth) => GroupManager.SetFullWidth(GroupID, FullWidth)
    )
  );

  RPC.handle(
    'Groups:SetColumnSpan',
    GroupArgHandler(
      (ColumnSpan) => IPCValidation.GroupColumnSpan(ColumnSpan),
      (GroupID, ColumnSpan) => GroupManager.SetColumnSpan(GroupID, ColumnSpan)
    )
  );

  RPC.handle(
    'Groups:SetColour',
    GroupArgHandler(
      (Colour) => IPCValidation.GroupColour(Colour),
      (GroupID, Colour) => GroupManager.SetColour(GroupID, Colour)
    )
  );

  RPC.handle(
    'Groups:SetKeyBind',
    GroupArgHandler(
      (KeyBind) => IPCValidation.GroupKeyBind(KeyBind),
      (GroupID, KeyBind) => GroupManager.SetKeyBind(GroupID, KeyBind)
    )
  );

  RPC.handle(
    'Groups:SetSlug',
    GroupArgHandler(
      (Slug) => IPCValidation.Slug(Slug),
      (GroupID, Slug) => GroupManager.SetSlug(GroupID, Slug)
    )
  );
}

// The order of the groups, and of everything inside one.
function registerGroupOrdering(): void {
  RPC.handle('Groups:SetOrder', async (_Event: unknown, OrderedGroupIDs: unknown) => {
    if (!Array.isArray(OrderedGroupIDs)) return ['Invalid order', null];

    let ParsedGroupIDs: (number | null)[];
    try {
      ParsedGroupIDs = OrderedGroupIDs.map((GroupID) => IPCValidation.GroupID(GroupID, 'GroupID'));
    } catch (error) {
      return validationErrorTuple(error, false);
    }

    const Result = await GroupManager.SetOrder(
      Array.from(new Set(ParsedGroupIDs.filter((GroupID) => GroupID !== null)))
    );
    if (!Result.ok) {
      return [
        Result.errors && Result.errors[0] ? Result.errors[0] : 'Failed to reorder groups',
        null,
      ];
    }
    return [null, true];
  });

  RPC.handle('SetGroupOrder', async (_Event: unknown, GroupID: unknown, OrderedUUIDs: unknown) => {
    let ParsedGroupID: number | null;
    let ParsedOrderedUUIDs: string[];
    try {
      ParsedGroupID = IPCValidation.GroupID(GroupID);
      ParsedOrderedUUIDs = IPCValidation.UUIDList(OrderedUUIDs || [], 'Ordered UUIDs');
    } catch (error) {
      return validationErrorTuple(error, false);
    }
    // Mixed list: client UUIDs plus "monitor:<TargetID>", "dummy:<UUID>" and
    // "kiosk:<UUID>" entries.
    // Walk in order assigning a single shared weight counter so visual order
    // is preserved across all entity types when rendered together.
    let Weight = 10;
    const ClientOrder = [];
    const MonitorAssignments = [];
    const DummyAssignments = [];
    const KioskAssignments = [];
    for (const ID of ParsedOrderedUUIDs) {
      if (typeof ID === 'string' && ID.startsWith('monitor:')) {
        const TargetID = parseInt(ID.slice('monitor:'.length), 10);
        if (Number.isFinite(TargetID)) {
          MonitorAssignments.push({ TargetID, Weight });
        }
      } else if (typeof ID === 'string' && ID.startsWith('dummy:')) {
        const DummyUUID = ID.slice('dummy:'.length);
        if (DummyUUID) {
          DummyAssignments.push({ UUID: DummyUUID, Weight });
        }
      } else if (typeof ID === 'string' && ID.startsWith('kiosk:')) {
        const KioskUUID = ID.slice('kiosk:'.length);
        if (KioskUUID) {
          KioskAssignments.push({ UUID: KioskUUID, Weight });
        }
      } else {
        ClientOrder.push({ UUID: ID, Weight });
      }
      Weight += 10;
    }
    // Apply monitor moves first (they don't emit per-change broadcasts here).
    for (const { TargetID, Weight: W } of MonitorAssignments) {
      await MonitoringTargetManager.SetGroupAndWeight(TargetID, ParsedGroupID, W);
    }
    // Apply dummy client moves (also silent until the coalesced refresh below).
    for (const { UUID, Weight: W } of DummyAssignments) {
      await DummyClientManager.SetGroupAndWeight(UUID, ParsedGroupID, W);
    }
    // Apply FreeKiosk terminal moves (also silent until the coalesced refresh).
    for (const { UUID, Weight: W } of KioskAssignments) {
      await FreeKioskManager.SetGroupAndWeight(UUID, ParsedGroupID, W);
    }
    // Apply client ordering. ClientManager.SetGroupOrder reassigns weights
    // sequentially starting at 10, so feed it just the UUIDs in order, but
    // we want the shared weight scale, so apply directly per-client instead.
    if (ClientOrder.length) {
      await ClientManager.SetGroupOrderWithWeights(
        ParsedGroupID,
        ClientOrder.map((c) => c.UUID),
        ClientOrder.map((c) => c.Weight)
      );
    }
    if (MonitorAssignments.length) {
      // Single coalesced refresh for monitors after batch.
      BroadcastManager.emit('MonitoringTargetListChanged');
    }
    if (DummyAssignments.length) {
      BroadcastManager.emit('DummyClientListChanged');
    }
    if (KioskAssignments.length) {
      BroadcastManager.emit('FreeKioskTerminalListChanged');
    }
    return true;
  });
}

function register(): void {
  registerGroupEdits();
  registerGroupOrdering();
}

export { register };
