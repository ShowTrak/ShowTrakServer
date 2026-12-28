// Check-editor help for the Web Services methods (see ./groups). ./info assembles
// every group's entries into MethodInfo, in its own order, and sets out the
// style rules for this copy.
import type { MonitoringMethodInfo } from './types';

export const WebServicesInfo = {
  ping: {
    Summary:
      'Sends a single ICMP echo request to the address and reports round-trip latency. Online when a reply is received; Offline when it times out.',
    Setup: [
      'Enter the target IP or hostname in the Address field.',
      'The host and every hop in between must permit ICMP echo. Networks that block ICMP will report the host as Offline even when it is up.',
    ],
  },
  'tcp-port': {
    Summary:
      'Opens a TCP connection to a host and port and succeeds when the handshake completes. No data is sent.',
    Setup: [
      'Set the port of the service you want to confirm is listening.',
      'Online = connection accepted. Degraded = actively refused (ECONNREFUSED / RESET). Offline = no response or host unreachable.',
    ],
  },
  http: {
    Summary:
      'Makes an HTTP or HTTPS request and confirms the response status code falls in the expected range.',
    Setup: [
      'Choose HTTP or HTTPS and set the request path.',
      'Leave Port at 0 to use the protocol default (80 for HTTP, 443 for HTTPS).',
      'A full URL also works as the Address, e.g. http://10.0.0.5:8080/health. Its scheme and port are used, and its path unless Path is set to something else.',
    ],
  },
  'http-json': {
    Summary:
      'HTTP or HTTPS request that also asserts the response body: either a JSON path equals a value, or the body contains a substring. The response body is read up to 1 MiB.',
    Setup: [
      'Set a JSON path (e.g. data.status) and an expected value, or leave the path empty for a plain substring match.',
      'A full URL also works as the Address, e.g. http://10.0.0.5:8080/health. Its scheme and port are used, and its path unless Path is set to something else.',
    ],
  },
  dns: {
    Summary:
      'Resolves a hostname and confirms it answers, optionally via a specific resolver and record type.',
    Setup: ['Enter the hostname to resolve in the Address field.'],
  },
  'snmp-oid': {
    Summary:
      'Reads one or more OIDs from any SNMP agent over v1, v2c or v3 and shows each value with its type. Each OID can carry a check: equals, not equals, greater than, less than, contains or present. Offline when the agent does not answer; Degraded when an OID is missing (noSuchObject, noSuchInstance, endOfMibView) or a check fails, naming the OID and its value. For switches, PDUs, amplifiers and other devices without a dedicated ShowTrak method.',
    Setup: [
      'Enable SNMP on the device. For v1/v2c match the community string (default "public"); for v3 enter the username and the auth/priv protocols and passwords exactly as configured on the device.',
      'Add one OID per entry, in numeric form (e.g. 1.3.6.1.2.1.1.5.0). A leading dot is ignored. Names such as sysName.0 are not accepted; look the number up in the device MIB.',
      'To check a value, follow the OID with a comparison: 1.3.6.1.2.1.1.5.0 = Stage Left, 1.3.6.1.2.1.2.2.1.8.1 != 2, an OID > 20 or < 50, contains Text, or present. A bare OID only has to exist. Give the same OID twice to check a range.',
      'Numbers (Integer, Counter, Gauge, TimeTicks, Counter64) compare numerically. Text compares without regard to case; write "" to match an empty value. Binary values are shown as hex and compare as hex, so a MAC address can be written 00:1a:2b:3c:4d:5e.',
      'A credential mismatch is reported as Offline, because an agent silently drops a request it will not authenticate.',
    ],
    Links: [
      {
        Label: 'RFC 3416 - SNMPv2 protocol operations',
        Url: 'https://datatracker.ietf.org/doc/html/rfc3416',
      },
      {
        Label: 'RFC 3414 - SNMPv3 User-based Security Model',
        Url: 'https://datatracker.ietf.org/doc/html/rfc3414',
      },
      {
        Label: 'RFC 1213 - MIB-II',
        Url: 'https://datatracker.ietf.org/doc/html/rfc1213',
      },
    ],
  },
} satisfies Record<string, MonitoringMethodInfo>;
