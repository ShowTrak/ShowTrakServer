//! Threads for what has to be waited for. One that is free is used again.

use std::collections::VecDeque;
use std::sync::{Condvar, Mutex};

type Work = Box<dyn FnOnce() + Send>;

#[derive(Default)]
struct State {
    waiting: VecDeque<Work>,
    free: usize,
}

#[derive(Default)]
pub struct Pool {
    state: Mutex<State>,
    more: Condvar,
}

/// Hardly anything is kept there, and there can be hundreds.
const STACK: usize = 128 * 1024;

impl Pool {
    pub fn run(&'static self, work: impl FnOnce() + Send + 'static) {
        let mut state = self.state.lock().unwrap();
        state.waiting.push_back(Box::new(work));
        if state.waiting.len() <= state.free {
            self.more.notify_one();
            return;
        }
        drop(state);
        let thread = std::thread::Builder::new().stack_size(STACK);
        // Without another thread, the next that is free takes it, or its time runs out.
        let _ = thread.spawn(|| self.work());
    }

    fn work(&self) {
        let mut state = self.state.lock().unwrap();
        loop {
            while let Some(work) = state.waiting.pop_front() {
                drop(state);
                work();
                state = self.state.lock().unwrap();
            }
            state.free += 1;
            state = self.more.wait(state).unwrap();
            state.free -= 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn one_that_waits_holds_up_no_other() {
        let pool: &'static Pool = Box::leak(Box::default());
        let (say, hear) = mpsc::channel();
        for round in 0..3 {
            let (release, held) = mpsc::channel::<()>();
            let first = say.clone();
            pool.run(move || {
                let _ = held.recv();
                first.send(100).unwrap();
            });
            for index in 0..50 {
                let say = say.clone();
                pool.run(move || say.send(index).unwrap());
            }
            let long = Duration::from_secs(10);
            let mut heard: Vec<i32> = (0..50).map(|_| hear.recv_timeout(long).unwrap()).collect();
            heard.sort_unstable();
            assert_eq!(heard, (0..50).collect::<Vec<_>>(), "round {round}");
            drop(release);
            assert_eq!(hear.recv_timeout(long), Ok(100));
        }
    }
}
