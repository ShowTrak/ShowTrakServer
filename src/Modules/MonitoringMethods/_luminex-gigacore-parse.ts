// Reading the Luminex GigaCore Gen2 REST API's replies for the GigaCore check
// (./luminex-gigacore, which lists the endpoints and fields): the device, port
// and PoE port lists, and the verdicts on the monitored ports and PoE ports.
// Pure.
import { StrOrNull } from './_switch-shared';
import { IsRecord } from '@showtrak/protocol/common';

// --- Parsing ----------------------------------------------------------------------

export interface GigaCoreDevice {
  Name: string | null;
  Description: string | null;
  Model: string | null;
  Serial: string | null;
  Mac: string | null;
}

export interface GigaCorePort {
  Port: number;
  Legend: string | null;
  Enabled: boolean | null;
  Protected: boolean | null;
  LinkState: string | null;
  LinkUp: boolean;
}

export interface GigaCorePoePort {
  Port: number;
  Enabled: boolean | null;
  Indication: string | null;
}

// GET /api/device. Null unless it looks like the GigaCore Gen2 device object.
export function ParseDevice(Json: unknown): GigaCoreDevice | null {
  if (!IsRecord(Json)) return null;
  const Device: GigaCoreDevice = {
    Name: StrOrNull(Json.name),
    Description: StrOrNull(Json.description),
    Model: StrOrNull(Json.model),
    Serial: StrOrNull(Json.serial),
    Mac: StrOrNull(Json.mac_address),
  };
  if (!Device.Model && !Device.Serial && !Device.Mac) return null;
  return Device;
}

function Bool(Value: unknown): boolean | null {
  return typeof Value === 'boolean' ? Value : null;
}

// A link is anything other than down or unknown (the rule Luminex's own Q-SYS
// plugin applies).
export function IsLinkUp(LinkState: string | null): boolean {
  if (!LinkState) return false;
  const S = LinkState.toLowerCase();
  return S !== 'down' && S !== 'unknown';
}

// GET /api/ports/port. Null when the reply is not a list of ports.
export function ParsePorts(Json: unknown): GigaCorePort[] | null {
  if (!Array.isArray(Json)) return null;
  const Ports: GigaCorePort[] = [];
  for (const Row of Json) {
    if (!IsRecord(Row)) continue;
    const Port = Number(Row.port_number);
    if (!Number.isInteger(Port) || Port < 1) continue;
    const LinkState = StrOrNull(Row.link_state);
    Ports.push({
      Port,
      Legend: StrOrNull(Row.legend),
      Enabled: Bool(Row.enabled),
      Protected: Bool(Row.protected),
      LinkState,
      LinkUp: IsLinkUp(LinkState),
    });
  }
  return Ports;
}

// GET /api/poe/ports. Null when the reply is not a list of ports.
export function ParsePoePorts(Json: unknown): GigaCorePoePort[] | null {
  if (!Array.isArray(Json)) return null;
  const Ports: GigaCorePoePort[] = [];
  for (const Row of Json) {
    if (!IsRecord(Row)) continue;
    const Port = Number(Row.port_number);
    if (!Number.isInteger(Port) || Port < 1) continue;
    Ports.push({ Port, Enabled: Bool(Row.enabled), Indication: StrOrNull(Row.indication) });
  }
  return Ports;
}

// --- Verdicts ---------------------------------------------------------------------

export interface PortState {
  Port: number;
  Found: boolean;
  Legend: string | null;
  Enabled: boolean | null;
  LinkState: string | null;
  LinkUp: boolean;
  Problem: string | null;
}

export interface PoeState {
  Port: number;
  Found: boolean;
  Enabled: boolean | null;
  Indication: string | null;
  Problem: string | null;
}

export function EvaluatePorts(Wanted: number[], Ports: GigaCorePort[]): PortState[] {
  return Wanted.map((Port) => {
    const Row = Ports.find((P) => P.Port === Port);
    if (!Row) {
      return {
        Port,
        Found: false,
        Legend: null,
        Enabled: null,
        LinkState: null,
        LinkUp: false,
        Problem: `Port ${Port} not found on the switch`,
      };
    }
    const Problem =
      Row.Enabled === false
        ? `Port ${Port} disabled`
        : !Row.LinkUp
          ? `Port ${Port} has no link`
          : null;
    return {
      Port,
      Found: true,
      Legend: Row.Legend,
      Enabled: Row.Enabled,
      LinkState: Row.LinkState,
      LinkUp: Row.LinkUp,
      Problem,
    };
  });
}

export function EvaluatePoe(Wanted: number[], Ports: GigaCorePoePort[]): PoeState[] {
  return Wanted.map((Port) => {
    const Row = Ports.find((P) => P.Port === Port);
    if (!Row) {
      return {
        Port,
        Found: false,
        Enabled: null,
        Indication: null,
        Problem: `Port ${Port} has no PoE`,
      };
    }
    const Sourcing = (Row.Indication || '').toLowerCase() === 'sourcing';
    const Problem =
      Row.Enabled === false
        ? `PoE off on port ${Port}`
        : !Sourcing
          ? `Port ${Port} not sourcing PoE${Row.Indication ? ` (${Row.Indication})` : ''}`
          : null;
    return { Port, Found: true, Enabled: Row.Enabled, Indication: Row.Indication, Problem };
  });
}
