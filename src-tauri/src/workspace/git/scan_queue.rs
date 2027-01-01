//! Limits how many storage scans run, shares one scan between callers asking for the
//! same project, and lets scans the user asked for go ahead of background ones.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use serde::Deserialize;

use super::sizes::{ScanControl, CANCELLED};
use crate::error::{Error, Result};

pub const MAX_RUNNING: usize = 2;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScanMode {
    /// A periodic check. Runs alone, at low priority, and only when the user waits for nothing.
    Background,
    /// The storage page is open. Reuses cached parts.
    #[default]
    Auto,
    /// The user pressed Refresh. Walks everything again.
    Force,
}

type Outcome<T> = std::result::Result<T, String>;

enum Phase<T> {
    Queued,
    Running,
    Done(Outcome<T>),
}

struct Job<T> {
    id: u64,
    key: String,
    control: Arc<ScanControl>,
    phase: Phase<T>,
    waiters: usize,
}

impl<T> Job<T> {
    fn queued(&self) -> bool {
        matches!(self.phase, Phase::Queued)
    }
    fn running(&self) -> bool {
        matches!(self.phase, Phase::Running)
    }
    fn live(&self) -> bool {
        !matches!(self.phase, Phase::Done(_)) && !self.control.cancelled()
    }
}

struct State<T> {
    jobs: Vec<Job<T>>,
    next: u64,
}

impl<T: Clone> State<T> {
    fn job(&mut self, id: u64) -> &mut Job<T> {
        self.jobs
            .iter_mut()
            .find(|j| j.id == id)
            .expect("job is held by a waiter")
    }

    fn busy(&self, key: &str) -> bool {
        self.jobs.iter().any(|j| j.running() && j.key == key)
    }

    /// The queued job that may start now.
    fn next_up(&self) -> Option<u64> {
        let running = self.jobs.iter().filter(|j| j.running()).count();
        if running >= MAX_RUNNING {
            return None;
        }
        let mut user = self
            .jobs
            .iter()
            .filter(|j| j.queued() && !j.control.in_background())
            .peekable();
        if user.peek().is_some() {
            return user.find(|j| !self.busy(&j.key)).map(|j| j.id);
        }
        if running > 0 {
            return None;
        }
        self.jobs.iter().find(|j| j.queued()).map(|j| j.id)
    }

    fn stop(&mut self, index: usize) {
        let job = &mut self.jobs[index];
        job.control.cancel();
        if job.queued() {
            job.phase = Phase::Done(Err(CANCELLED.into()));
        }
    }

    /// Free a slot for a waiting user scan by stopping a background one.
    fn preempt(&mut self) {
        let waiting = self
            .jobs
            .iter()
            .any(|j| j.queued() && !j.control.in_background() && !self.busy(&j.key));
        let running = self.jobs.iter().filter(|j| j.running()).count();
        let freeing = self
            .jobs
            .iter()
            .any(|j| j.running() && j.control.cancelled());
        if !waiting || running < MAX_RUNNING || freeing {
            return;
        }
        if let Some(index) = self
            .jobs
            .iter()
            .position(|j| j.running() && j.control.in_background())
        {
            self.stop(index);
        }
    }
}

pub struct ScanQueue<T> {
    state: Mutex<State<T>>,
    changed: Condvar,
}

impl<T> Default for ScanQueue<T> {
    fn default() -> Self {
        Self {
            state: Mutex::new(State {
                jobs: Vec::new(),
                next: 0,
            }),
            changed: Condvar::new(),
        }
    }
}

impl<T: Clone + Send> ScanQueue<T> {
    fn lock(&self) -> MutexGuard<'_, State<T>> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn wait<'g>(&self, guard: MutexGuard<'g, State<T>>) -> MutexGuard<'g, State<T>> {
        self.changed.wait(guard).unwrap_or_else(|e| e.into_inner())
    }

    /// Join a scan of `key` or queue a new one. Returns the job and whether this caller owns it.
    fn enter(&self, key: &str, mode: ScanMode) -> (u64, bool) {
        let mut state = self.lock();
        let force = mode == ScanMode::Force;
        let background = mode == ScanMode::Background;
        let latest = state.jobs.iter().rposition(|j| j.key == key && j.live());
        if let Some(index) = latest {
            let job = &mut state.jobs[index];
            if !force || job.control.forced() || job.queued() {
                if force {
                    job.control.set_forced();
                }
                if !background {
                    job.control.promote();
                }
                job.waiters += 1;
                let id = job.id;
                state.preempt();
                self.changed.notify_all();
                return (id, false);
            }
            // A running scan may have reused old parts. A forced one follows it.
            if job.control.in_background() {
                state.stop(index);
            }
        }
        state.next += 1;
        let id = state.next;
        state.jobs.push(Job {
            id,
            key: key.to_string(),
            control: Arc::new(ScanControl::new(force, background)),
            phase: Phase::Queued,
            waiters: 1,
        });
        state.preempt();
        (id, true)
    }

    /// Run `work` when a slot is free, or share the result of a scan already under way.
    pub fn run(
        &self,
        key: &str,
        mode: ScanMode,
        work: impl FnOnce(&ScanControl) -> Result<T> + Send,
    ) -> Result<T> {
        let (id, owner) = self.enter(key, mode);
        let mut state = self.lock();
        if owner {
            loop {
                if !state.job(id).queued() {
                    break;
                }
                if state.next_up() == Some(id) {
                    let job = state.job(id);
                    job.phase = Phase::Running;
                    let control = job.control.clone();
                    drop(state);
                    let outcome = execute(&control, work);
                    state = self.lock();
                    state.job(id).phase = Phase::Done(outcome);
                    state.preempt();
                    self.changed.notify_all();
                    break;
                }
                state = self.wait(state);
            }
        }
        let outcome = loop {
            if let Phase::Done(outcome) = &state.job(id).phase {
                break outcome.clone();
            }
            state = self.wait(state);
        };
        let job = state.job(id);
        job.waiters -= 1;
        if job.waiters == 0 {
            state.jobs.retain(|j| j.id != id);
        }
        outcome.map_err(Error::Other)
    }

    /// Stop scans of `key`, or every scan. Returns how many were stopped.
    pub fn cancel(&self, key: Option<&str>) -> usize {
        let mut state = self.lock();
        let mut stopped = 0;
        for index in 0..state.jobs.len() {
            let job = &state.jobs[index];
            if job.live() && key.is_none_or(|k| k == job.key) {
                state.stop(index);
                stopped += 1;
            }
        }
        self.changed.notify_all();
        stopped
    }
}

fn execute<T: Send>(
    control: &ScanControl,
    work: impl FnOnce(&ScanControl) -> Result<T> + Send,
) -> Outcome<T> {
    let guarded = || {
        catch_unwind(AssertUnwindSafe(|| work(control)))
            .unwrap_or_else(|_| Err(Error::Other("storage scan failed".into())))
            .map_err(|e| e.to_string())
    };
    if !control.in_background() {
        return guarded();
    }
    // Its own thread, so a lowered priority never sticks to a pooled one.
    std::thread::scope(|scope| {
        let spawned = std::thread::Builder::new()
            .name("storage-scan".into())
            .spawn_scoped(scope, || {
                control.apply_priority();
                guarded()
            });
        match spawned {
            Ok(handle) => handle
                .join()
                .unwrap_or_else(|_| Err("storage scan failed".into())),
            Err(err) => Err(err.to_string()),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    fn until(queue: &ScanQueue<u32>, done: impl Fn(&State<u32>) -> bool) {
        let start = Instant::now();
        while !done(&queue.lock()) {
            assert!(start.elapsed() < Duration::from_secs(5), "timed out");
            thread::sleep(Duration::from_millis(2));
        }
    }

    fn waiters(s: &State<u32>) -> usize {
        s.jobs.iter().map(|j| j.waiters).sum()
    }

    fn spin(control: &ScanControl) -> Result<u32> {
        loop {
            control.check()?;
            thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn at_most_two_scans_run() {
        let queue = ScanQueue::default();
        let (now, peak) = (AtomicUsize::new(0), AtomicUsize::new(0));
        thread::scope(|s| {
            for i in 0..6 {
                let (queue, now, peak) = (&queue, &now, &peak);
                s.spawn(move || {
                    queue
                        .run(&i.to_string(), ScanMode::Auto, |_| {
                            peak.fetch_max(
                                now.fetch_add(1, Ordering::SeqCst) + 1,
                                Ordering::SeqCst,
                            );
                            thread::sleep(Duration::from_millis(20));
                            now.fetch_sub(1, Ordering::SeqCst);
                            Ok(1)
                        })
                        .unwrap();
                });
            }
        });
        assert!(peak.load(Ordering::SeqCst) <= MAX_RUNNING);
        assert!(queue.lock().jobs.is_empty());
    }

    #[test]
    fn the_same_project_shares_one_scan_and_is_promoted() {
        let queue = ScanQueue::default();
        let (tx, rx) = mpsc::channel::<()>();
        thread::scope(|s| {
            let shared = &queue;
            let first = s.spawn(move || {
                shared.run("a", ScanMode::Background, move |c| {
                    rx.recv().unwrap();
                    Ok(if c.in_background() { 0 } else { 7 })
                })
            });
            until(&queue, |s| s.jobs.iter().any(Job::running));
            let second = s.spawn(|| queue.run("a", ScanMode::Auto, |_| panic!("ran twice")));
            until(&queue, |s| waiters(s) == 2);
            tx.send(()).unwrap();
            assert_eq!(first.join().unwrap().unwrap(), 7);
            assert_eq!(second.join().unwrap().unwrap(), 7);
        });
    }

    #[test]
    fn user_scans_go_before_background_scans() {
        let queue = ScanQueue::default();
        let order = Mutex::new(Vec::new());
        let (tx1, rx1) = mpsc::channel::<()>();
        let (tx2, rx2) = mpsc::channel::<()>();
        thread::scope(|s| {
            for (key, rx) in [("a", rx1), ("b", rx2)] {
                let queue = &queue;
                s.spawn(move || {
                    queue.run(key, ScanMode::Auto, move |_| Ok(rx.recv().map(|_| 0).unwrap()))
                });
            }
            until(&queue, |s| {
                s.jobs.iter().filter(|j| j.running()).count() == 2
            });
            for (n, (key, mode)) in [("bg", ScanMode::Background), ("user", ScanMode::Auto)]
                .into_iter()
                .enumerate()
            {
                let (queue, order) = (&queue, &order);
                s.spawn(move || {
                    queue.run(key, mode, |_| {
                        order.lock().unwrap().push(key);
                        Ok(0)
                    })
                });
                until(&queue, |s| waiters(s) == 3 + n);
            }
            tx1.send(()).unwrap();
            until(&queue, |s| waiters(s) == 2);
            assert_eq!(*order.lock().unwrap(), vec!["user"]);
            tx2.send(()).unwrap();
        });
        assert_eq!(*order.lock().unwrap(), vec!["user", "bg"]);
    }

    #[test]
    fn a_forced_scan_replaces_a_background_one() {
        let queue = ScanQueue::default();
        thread::scope(|s| {
            let bg = s.spawn(|| queue.run("a", ScanMode::Background, spin));
            until(&queue, |s| s.jobs.iter().any(Job::running));
            let forced = queue.run("a", ScanMode::Force, |c| Ok(u32::from(c.forced())));
            assert_eq!(forced.unwrap(), 1);
            assert_eq!(bg.join().unwrap().unwrap_err().to_string(), CANCELLED);
        });
    }

    #[test]
    fn running_and_queued_scans_can_be_cancelled() {
        let queue = ScanQueue::default();
        thread::scope(|s| {
            let handles: Vec<_> = ["a", "b", "c"]
                .into_iter()
                .map(|key| {
                    let queue = &queue;
                    s.spawn(move || queue.run(key, ScanMode::Auto, spin))
                })
                .collect();
            until(&queue, |s| s.jobs.len() == 3);
            assert_eq!(queue.cancel(Some("a")), 1);
            assert_eq!(queue.cancel(None), 2);
            for h in handles {
                assert!(h.join().unwrap().is_err());
            }
        });
        assert!(queue.run("a", ScanMode::Auto, |_| panic!("boom")).is_err());
        assert_eq!(queue.run("a", ScanMode::Auto, |_| Ok(3)).unwrap(), 3);
    }
}
