//! Windows: IcmpSendEcho, which needs no rights and waits for the reply itself.

use std::io::Error;
use std::net::SocketAddr;
use std::ptr::{null, null_mut};
use std::time::Duration;

use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    ICMP_ECHO_REPLY, ICMPV6_ECHO_REPLY_LH, IP_OPTION_INFORMATION, Icmp6CreateFile, Icmp6SendEcho2,
    IcmpCreateFile, IcmpSendEcho2,
};
use windows_sys::Win32::Networking::WinSock::{AF_INET6, SOCKADDR_IN6};

use crate::board::Board;

/// The same as ping.exe sends.
const PAYLOAD: &[u8; 32] = b"abcdefghijklmnopqrstuvwabcdefghi";

pub struct Pinger {
    board: &'static Board,
    old: HANDLE,
    new: HANDLE,
}

// Handles, which any thread may use.
unsafe impl Send for Pinger {}
unsafe impl Sync for Pinger {}

/// Windows' number for what came back, by the name .NET has for it: the ones the Server
/// has words for.
fn name_of(status: u32) -> Option<&'static str> {
    Some(match status {
        11002 => "DestinationNetworkUnreachable",
        11003 => "DestinationHostUnreachable",
        11004 => "DestinationProtocolUnreachable",
        11005 => "DestinationPortUnreachable",
        11008 => "HardwareError",
        11010 => "TimedOut",
        11013 => "TtlExpired",
        11014 => "TtlReassemblyTimeExceeded",
        11001..=11050 => "Unknown",
        _ => return None,
    })
}

fn answer(replies: u32, status: u32, took: u32) -> String {
    // Nothing came back: what is wrong is then the error of the call.
    let status = if replies == 0 {
        Error::last_os_error().raw_os_error().unwrap_or(0) as u32
    } else {
        status
    };
    match (status, name_of(status)) {
        (0, _) if replies > 0 => format!("OK {took}"),
        (_, Some(name)) => format!("FAIL {name}"),
        _ => format!("ERR Windows error {status}"),
    }
}

impl Pinger {
    /// Each ping holds a thread for as long as it takes.
    pub const WAITS: bool = true;

    pub fn start(board: &'static Board) -> Result<Pinger, Error> {
        let (old, new) = unsafe { (IcmpCreateFile(), Icmp6CreateFile()) };
        if old == INVALID_HANDLE_VALUE {
            return Err(Error::last_os_error());
        }
        Ok(Pinger { board, old, new })
    }

    pub fn ping(&self, ticket: u16, to: SocketAddr, timeout: Duration) {
        self.board.settle(ticket, &self.ask(to, timeout));
    }

    fn ask(&self, to: SocketAddr, timeout: Duration) -> String {
        let timeout = timeout.as_millis() as u32;
        let options = IP_OPTION_INFORMATION {
            Ttl: 128,
            Tos: 0,
            Flags: 0,
            OptionsSize: 0,
            OptionsData: null_mut(),
        };
        let (data, size) = (PAYLOAD.as_ptr().cast(), PAYLOAD.len() as u16);
        // Room for the reply with what was sent, an error and what the driver adds; of
        // numbers this wide, so that it is where it may be.
        let mut room = [0u64; 32];
        let (into, length) = (room.as_mut_ptr().cast(), size_of_val(&room) as u32);
        match to {
            SocketAddr::V4(to) => unsafe {
                let address = u32::from_ne_bytes(to.ip().octets());
                let replies = IcmpSendEcho2(
                    self.old,
                    null_mut(),
                    None,
                    null(),
                    address,
                    data,
                    size,
                    &options,
                    into,
                    length,
                    timeout,
                );
                let reply = &*room.as_ptr().cast::<ICMP_ECHO_REPLY>();
                answer(replies, reply.Status, reply.RoundTripTime)
            },
            SocketAddr::V6(to) => unsafe {
                let from = SOCKADDR_IN6 {
                    sin6_family: AF_INET6,
                    ..Default::default()
                };
                let mut address = from;
                address.sin6_addr.u.Byte = to.ip().octets();
                address.Anonymous.sin6_scope_id = to.scope_id();
                let replies = Icmp6SendEcho2(
                    self.new,
                    null_mut(),
                    None,
                    null(),
                    &from,
                    &address,
                    data,
                    size,
                    &options,
                    into,
                    length,
                    timeout,
                );
                let reply = &*room.as_ptr().cast::<ICMPV6_ECHO_REPLY_LH>();
                answer(replies, reply.Status, reply.RoundTripTime)
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_the_server_reads() {
        assert_eq!(answer(1, 0, 3), "OK 3");
        assert_eq!(answer(1, 11003, 0), "FAIL DestinationHostUnreachable");
        assert_eq!(answer(1, 11020, 0), "FAIL Unknown");
        assert_eq!(answer(1, 87, 0), "ERR Windows error 87");
    }
}
