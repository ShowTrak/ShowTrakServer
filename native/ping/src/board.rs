//! The pings that have no answer yet. Each gets one, and only one: whatever comes first,
//! the reply or the end of its time.

use std::collections::HashMap;
use std::io::Write;
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

struct Waiting {
    id: String,
    until: Instant,
    /// When it went out, once it has.
    sent: Option<Instant>,
}

#[derive(Default)]
struct State {
    waiting: HashMap<u16, Waiting>,
    last: u16,
}

#[derive(Default)]
pub struct Board {
    state: Mutex<State>,
    sooner: Condvar,
}

pub fn say(line: &str) {
    let mut out = std::io::stdout().lock();
    // The Server has gone; so will the standard input, and then this program.
    let _ = out
        .write_all(format!("{line}\n").as_bytes())
        .and_then(|()| out.flush());
}

impl Board {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    /// The number of a new ping, which is also the one it carries over the network.
    /// `None` when every number is in use.
    pub fn add(&self, id: &str, until: Instant) -> Option<u16> {
        let mut state = self.state();
        if state.waiting.len() > usize::from(u16::MAX) {
            return None;
        }
        let mut ticket = state.last.wrapping_add(1);
        while state.waiting.contains_key(&ticket) {
            ticket = ticket.wrapping_add(1);
        }
        state.last = ticket;
        let waiting = Waiting {
            id: id.to_owned(),
            until,
            sent: None,
        };
        state.waiting.insert(ticket, waiting);
        self.sooner.notify_one();
        Some(ticket)
    }

    /// It goes out now, and may take this long. False when its time had already run out.
    #[cfg_attr(windows, allow(dead_code))]
    pub fn sent(&self, ticket: u16, timeout: Duration) -> bool {
        let mut state = self.state();
        let Some(waiting) = state.waiting.get_mut(&ticket) else {
            return false;
        };
        let now = Instant::now();
        waiting.sent = Some(now);
        waiting.until = waiting.until.min(now + timeout);
        self.sooner.notify_one();
        true
    }

    /// Its reply is there.
    #[cfg_attr(windows, allow(dead_code))]
    pub fn replied(&self, ticket: u16, at: Instant) {
        let mut state = self.state();
        let sent = state.waiting.get(&ticket).and_then(|waiting| waiting.sent);
        let Some(sent) = sent else { return };
        let waiting = state.waiting.remove(&ticket).unwrap();
        drop(state);
        let took = at.saturating_duration_since(sent).as_secs_f64() * 1000.0;
        say(&format!("{} OK {took:.3}", waiting.id));
    }

    pub fn settle(&self, ticket: u16, answer: &str) {
        let waiting = self.state().waiting.remove(&ticket);
        if let Some(waiting) = waiting {
            say(&format!("{} {answer}", waiting.id));
        }
    }

    /// Answers those whose time has run out. Never returns.
    pub fn watch(&self) {
        let mut state = self.state();
        loop {
            let now = Instant::now();
            let is_over = |_: &u16, waiting: &mut Waiting| waiting.until <= now;
            for (_, waiting) in state.waiting.extract_if(is_over) {
                say(&format!("{} FAIL TimedOut", waiting.id));
            }
            let next = state.waiting.values().map(|waiting| waiting.until).min();
            state = match next {
                Some(until) => self.sooner.wait_timeout(state, until - now).unwrap().0,
                None => self.sooner.wait(state).unwrap(),
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_number_in_use_is_not_given_out_again() {
        let board = Board::default();
        let later = Instant::now() + Duration::from_secs(60);
        let first = board.add("a", later).unwrap();
        for _ in 0..u16::MAX {
            let ticket = board.add("b", later).unwrap();
            assert_ne!(ticket, first);
        }
        assert_eq!(board.add("c", later), None);
        board.settle(first, "FAIL Test");
        assert_eq!(board.add("c", later), Some(first));
    }

    #[test]
    fn a_reply_to_nothing_is_nothing() {
        let board = Board::default();
        let ticket = board.add("a", Instant::now()).unwrap();
        board.replied(ticket, Instant::now());
        assert_eq!(board.state().waiting.len(), 1, "it never went out");
        assert!(board.sent(ticket, Duration::from_secs(1)));
        board.replied(ticket, Instant::now());
        assert!(board.state().waiting.is_empty());
        assert!(!board.sent(ticket, Duration::from_secs(1)));
    }
}
