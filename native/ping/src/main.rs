//! `showtrak-ping`: every ping of ShowTrak Server, from one small process.
//!
//! Lines in both directions (src/Modules/MonitoringMethods/_ping-helper.ts):
//!
//! ```text
//! to it:    <id> <timeoutMs> <address>
//! from it:  READY 1
//!           UNAVAILABLE <reason>    instead: it is not allowed to ping here
//!           <id> OK <milliseconds>
//!           <id> FAIL <reason>      no answer, or no such name
//!           <id> ERR <reason>       it could not even ask: use `ping`
//! ```
//!
//! No administrator rights: Linux and macOS have a kind of socket for exactly this, and
//! Windows a call. It ends with its standard input.

#![cfg_attr(windows, windows_subsystem = "windows")]

mod board;
mod pool;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

use std::io::BufRead;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::time::{Duration, Instant};

use board::Board;
use pool::Pool;
#[cfg(unix)]
use unix::Pinger;
#[cfg(windows)]
use windows::Pinger;

/// Looking up a name may take this much on top of the ping itself. Less than the time
/// after which the Server gives up on this program.
const NAMES: Duration = Duration::from_millis(1500);

struct Request<'a> {
    id: &'a str,
    timeout: Duration,
    address: &'a str,
}

fn read(line: &str) -> Option<Request<'_>> {
    let mut parts = line.trim().splitn(3, ' ');
    let (id, timeout, address) = (parts.next()?, parts.next()?, parts.next()?);
    let timeout = Duration::from_millis(timeout.parse::<u32>().ok()?.into());
    (!id.is_empty() && !address.is_empty()).then_some(Request {
        id,
        timeout,
        address,
    })
}

/// The address `ping` would take: the first, and on a Mac the first of the old kind,
/// because its `ping` knows no other.
fn look_up(name: &str) -> Option<SocketAddr> {
    let found: Vec<SocketAddr> = (name, 0).to_socket_addrs().ok()?.collect();
    let old = found.iter().find(|address| address.is_ipv4());
    let first = found.first();
    if cfg!(target_os = "macos") {
        old.or(first)
    } else {
        first
    }
    .copied()
}

fn main() {
    let board: &'static Board = Box::leak(Box::default());
    let pinger: &'static Pinger = match Pinger::start(board) {
        Ok(pinger) => Box::leak(Box::new(pinger)),
        Err(reason) => return board::say(&format!("UNAVAILABLE {reason}")),
    };
    let pool: &'static Pool = Box::leak(Box::default());
    std::thread::spawn(|| board.watch());
    board::say("READY 1");

    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Some(request) = read(&line) else { continue };
        let Request { id, timeout, .. } = request;
        let Some(ticket) = board.add(id, Instant::now() + timeout + NAMES) else {
            board::say(&format!("{id} ERR too many at once"));
            continue;
        };
        let known = request.address.parse::<IpAddr>().ok();
        match known.map(|address| SocketAddr::new(address, 0)) {
            Some(address) if !Pinger::WAITS => pinger.ping(ticket, address, timeout),
            Some(address) => pool.run(move || pinger.ping(ticket, address, timeout)),
            None => {
                let name = request.address.to_owned();
                pool.run(move || match look_up(&name) {
                    Some(address) => pinger.ping(ticket, address, timeout),
                    None => board.settle(ticket, "FAIL NoSuchName"),
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_request() {
        let request = read("7 2000 qlab.local\r").unwrap();
        assert_eq!((request.id, request.address), ("7", "qlab.local"));
        assert_eq!(request.timeout, Duration::from_secs(2));
        for line in ["", "7", "7 2000", "7 soon host", "7 -1 host"] {
            assert!(read(line).is_none(), "{line}");
        }
    }

    #[test]
    fn finds_this_machine_and_no_other() {
        assert!(look_up("localhost").unwrap().ip().is_loopback());
        assert_eq!(look_up("no-such-name.invalid"), None);
    }
}
