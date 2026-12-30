# showtrak-ping

Sends the pings of ShowTrak Server: one small process for all of them, however many are
under way. It needs no administrator rights and never shows anything on the screen.

It reads a line for each ping and answers each with one, in whatever order they are done.
It ends with its standard input.

```text
to it:    <id> <timeoutMs> <address or name>
from it:  READY 1                 once, when it can be asked
          UNAVAILABLE <reason>    instead: this system does not let it ping
          <id> OK <milliseconds>
          <id> FAIL <reason>      no answer, or no such name
          <id> ERR <reason>       it could not even ask: use the system's `ping`
```

- **Linux and macOS:** one ICMP socket of the kind any account may open, and a second one
  for IPv6. On Linux `net.ipv4.ping_group_range` says which accounts those are.
- **Windows:** `IcmpSendEcho2`, on a thread for each ping under way. Its times are whole
  milliseconds.

`src/Modules/MonitoringMethods/_ping-helper.ts` starts it and has the other side of this.

```sh
cargo test
cargo clippy --all-targets -- -D warnings
printf '1 1000 127.0.0.1\n' | cat - <(sleep 1) | cargo run
```

`../../scripts/build-native.js` builds it while packaging, or takes it from
`prebuilt/<platform>-<arch>/`.
