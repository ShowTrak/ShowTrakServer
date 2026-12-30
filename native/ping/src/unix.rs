//! Linux and macOS: one socket for all pings, of the kind that needs no rights. The
//! kernel lets it send echo requests and nothing else.

use std::io::{Error, Result};
use std::net::SocketAddr;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use crate::board::Board;

/// What a `ping` sends as well.
const PAYLOAD: usize = 56;
const HEADER: usize = 8;

#[derive(Clone, Copy, PartialEq)]
enum Family {
    V4,
    V6,
}

impl Family {
    /// The kinds of message: a request, and a reply to one.
    fn request(self) -> u8 {
        if self == Family::V4 { 8 } else { 128 }
    }

    fn reply(self) -> u8 {
        if self == Family::V4 { 0 } else { 129 }
    }

    fn open(self) -> Result<OwnedFd> {
        let (domain, protocol) = match self {
            Family::V4 => (libc::AF_INET, libc::IPPROTO_ICMP),
            Family::V6 => (libc::AF_INET6, libc::IPPROTO_ICMPV6),
        };
        let socket = unsafe { libc::socket(domain, libc::SOCK_DGRAM, protocol) };
        if socket < 0 {
            return Err(Error::last_os_error());
        }
        // Room for the replies to a burst of pings: macOS gives 8 KB, which is full after
        // some ninety of them, and what does not fit is lost. Failing is no reason to stop.
        let room: libc::c_int = 1024 * 1024;
        unsafe {
            libc::setsockopt(
                socket,
                libc::SOL_SOCKET,
                libc::SO_RCVBUF,
                (&raw const room).cast(),
                size_of_val(&room) as u32,
            )
        };
        Ok(unsafe { OwnedFd::from_raw_fd(socket) })
    }
}

pub struct Pinger {
    board: &'static Board,
    /// Tells our replies from those to others, where the kernel does not (macOS).
    mark: u16,
    old: OwnedFd,
    /// Opened with the first address that needs it.
    new: OnceLock<Option<OwnedFd>>,
}

fn checksum(bytes: &[u8]) -> u16 {
    let words = bytes.chunks(2);
    let mut sum: u32 = words
        .map(|word| u32::from(u16::from_be_bytes([word[0], *word.get(1).unwrap_or(&0)])))
        .sum();
    while sum > 0xffff {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    !(sum as u16)
}

fn message(family: Family, mark: u16, ticket: u16) -> [u8; HEADER + PAYLOAD] {
    let mut message = [0; HEADER + PAYLOAD];
    message[0] = family.request();
    message[4..6].copy_from_slice(&mark.to_be_bytes());
    message[6..8].copy_from_slice(&ticket.to_be_bytes());
    for (index, byte) in message[HEADER..].iter_mut().enumerate() {
        *byte = index as u8;
    }
    // The kernel does it for the new kind, which needs the addresses for it.
    if family == Family::V4 {
        let sum = checksum(&message);
        message[2..4].copy_from_slice(&sum.to_be_bytes());
    }
    message
}

/// The number of the ping that this is the reply to.
fn read(family: Family, mark: u16, mut bytes: &[u8]) -> Option<u16> {
    // macOS leaves the IP header in front of it.
    if family == Family::V4 && bytes.first()? >> 4 == 4 {
        bytes = bytes.get(usize::from(bytes[0] & 0xf) * 4..)?;
    }
    if bytes.len() < HEADER || bytes[0] != family.reply() || bytes[1] != 0 {
        return None;
    }
    // Linux puts a mark of its own there, and only passes on what carries it.
    if cfg!(target_os = "macos") && bytes[4..6] != mark.to_be_bytes() {
        return None;
    }
    Some(u16::from_be_bytes([bytes[6], bytes[7]]))
}

fn listen(board: &Board, family: Family, mark: u16, socket: i32) {
    let mut bytes = [0u8; 2048];
    loop {
        let read_ = unsafe { libc::recv(socket, bytes.as_mut_ptr().cast(), bytes.len(), 0) };
        let at = Instant::now();
        match usize::try_from(read_) {
            Ok(length) => {
                if let Some(ticket) = read(family, mark, &bytes[..length]) {
                    board.replied(ticket, at);
                }
            }
            // A network that went away, for one. Not worth a busy loop.
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

fn send(socket: &OwnedFd, message: &[u8], to: SocketAddr) -> Result<()> {
    let sent = unsafe {
        let send = |address: *const libc::sockaddr, length: usize| {
            let (bytes, size) = (message.as_ptr().cast(), message.len());
            libc::sendto(socket.as_raw_fd(), bytes, size, 0, address, length as u32)
        };
        match to {
            SocketAddr::V4(to) => {
                let mut address: libc::sockaddr_in = std::mem::zeroed();
                address.sin_family = libc::AF_INET as _;
                address.sin_addr.s_addr = u32::from_ne_bytes(to.ip().octets());
                send((&raw const address).cast(), size_of_val(&address))
            }
            SocketAddr::V6(to) => {
                let mut address: libc::sockaddr_in6 = std::mem::zeroed();
                address.sin6_family = libc::AF_INET6 as _;
                address.sin6_addr.s6_addr = to.ip().octets();
                address.sin6_scope_id = to.scope_id();
                send((&raw const address).cast(), size_of_val(&address))
            }
        }
    };
    if sent < 0 {
        return Err(Error::last_os_error());
    }
    Ok(())
}

impl Pinger {
    /// Sending returns at once, so nothing has to wait for it.
    pub const WAITS: bool = false;

    pub fn start(board: &'static Board) -> Result<Pinger> {
        let mark = std::process::id() as u16 ^ 0x5354;
        let old = Family::V4.open()?;
        let socket = old.as_raw_fd();
        std::thread::spawn(move || listen(board, Family::V4, mark, socket));
        Ok(Pinger {
            board,
            mark,
            old,
            new: OnceLock::new(),
        })
    }

    fn new_socket(&self) -> Option<&OwnedFd> {
        let open = || {
            let (board, mark) = (self.board, self.mark);
            let new = Family::V6.open().ok()?;
            let socket = new.as_raw_fd();
            std::thread::spawn(move || listen(board, Family::V6, mark, socket));
            Some(new)
        };
        self.new.get_or_init(open).as_ref()
    }

    pub fn ping(&self, ticket: u16, to: SocketAddr, timeout: Duration) {
        let (family, socket) = match to {
            SocketAddr::V4(_) => (Family::V4, Some(&self.old)),
            SocketAddr::V6(_) => (Family::V6, self.new_socket()),
        };
        let Some(socket) = socket else {
            return self.board.settle(ticket, "ERR no socket for this address");
        };
        let message = message(family, self.mark, ticket);
        if !self.board.sent(ticket, timeout) {
            return;
        }
        // No route, or not allowed: `ping` has the last word on it.
        if let Err(error) = send(socket, &message, to) {
            self.board.settle(ticket, &format!("ERR {error}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_adds_up() {
        let message = message(Family::V4, 0x1234, 7);
        assert_eq!(checksum(&message), 0);
        assert_eq!(checksum(&[0x00, 0x01, 0xf2]), !0xf201);
    }

    #[test]
    fn a_reply_is_read_with_and_without_its_ip_header() {
        let mut reply = message(Family::V4, 0x1234, 777);
        assert_eq!(read(Family::V4, 0x1234, &reply), None, "a request");
        reply[0] = 0;
        assert_eq!(read(Family::V4, 0x1234, &reply), Some(777));
        let mut packet = vec![0u8; 24];
        packet[0] = 0x46;
        packet.extend(reply);
        assert_eq!(read(Family::V4, 0x1234, &packet), Some(777));
        for length in 0..32 {
            assert_eq!(read(Family::V4, 0x1234, &packet[..length]), None);
        }
        reply[0] = 129;
        assert_eq!(read(Family::V6, 0x1234, &reply), Some(777));
    }
}
