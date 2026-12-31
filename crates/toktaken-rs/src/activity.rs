//! How long an agent actually worked during a turn: the union of observed work, minus the time
//! spent waiting for a human. A port of upstream's `turn-activity.ts`, so both report the same
//! durations (docs/telemetry-duration.md).

use std::collections::{HashMap, HashSet};

/// Upper bound for a single observation; anything longer is a broken clock.
pub const MAX_TIMING_MS: i64 = 366 * 86_400_000;
const MAX_UNOBSERVED_GAP_MS: i64 = 30_000;

type Time = Option<i64>;

pub fn is_timing(ms: i64) -> bool {
    (0..=MAX_TIMING_MS).contains(&ms)
}

/// A JSON number that is usable as a duration. Fractions are not.
pub fn timing(ms: Option<f64>) -> Option<i64> {
    ms.filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n <= MAX_TIMING_MS as f64).map(|n| n as i64)
}

/// `to - from`, or 0 when that is unknown or implausible.
pub fn elapsed(from: Time, to: Time) -> i64 {
    from.zip(to).map(|(from, to)| to - from).filter(|d| is_timing(*d)).unwrap_or(0)
}

/// For adjacent observations without a measured start or end; long gaps prove nothing.
pub fn estimate_gap(from: Time, to: Time) -> i64 {
    Some(elapsed(from, to)).filter(|d| *d <= MAX_UNOBSERVED_GAP_MS).unwrap_or(0)
}

#[derive(Clone)]
struct Span {
    /// `None` is unbounded.
    start: Time,
    end: Time,
    /// Independent branches overlap. A wait without a branch stops all of them.
    branch: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Work,
    Estimate,
    Wait,
}

#[derive(Clone, Default)]
pub struct Activity {
    spans: Vec<(Kind, Span)>,
    /// Running tools: when they started and whether they wait for a human.
    tools: HashMap<String, (Time, bool)>,
    completed: HashSet<String>,
    paused: HashMap<Option<String>, Time>,
    incomplete: bool,
}

impl Activity {
    /// Something is still running or waiting for an answer.
    pub fn pending(&self) -> bool {
        !self.tools.is_empty() || !self.paused.is_empty()
    }

    pub fn mark_incomplete(&mut self) {
        self.incomplete = true;
    }

    pub fn work(&mut self, from: Time, to: Time, branch: &str) {
        self.observe(Kind::Work, from, to, branch);
    }

    /// Work inferred from two adjacent timestamps.
    pub fn estimate(&mut self, from: Time, to: Time, branch: &str) {
        self.observe(Kind::Estimate, from, to, branch);
    }

    fn observe(&mut self, kind: Kind, from: Time, to: Time, branch: &str) {
        let length = from.zip(to).map(|(from, to)| to - from);
        match length.filter(|d| is_timing(*d) && (kind == Kind::Work || *d <= MAX_UNOBSERVED_GAP_MS)) {
            Some(0) => {}
            Some(_) => self.spans.push((kind, Span { start: from, end: to, branch: Some(branch.to_owned()) })),
            None => self.incomplete = true,
        }
    }

    pub fn pause(&mut self, from: Time, branch: Option<&str>) {
        self.paused.entry(branch.map(str::to_owned)).or_insert(from);
    }

    pub fn resume(&mut self, to: Time, branch: Option<&str>) {
        let branch = branch.map(str::to_owned);
        let start = self.paused.get(&branch).copied().flatten();
        self.incomplete |= start.is_none();
        if to.is_none() || start > to {
            self.incomplete = true;
            return; // Missing time or clock reversal: leave the pause open.
        }
        self.paused.remove(&branch);
        self.spans.push((Kind::Wait, Span { start, end: to, branch }));
    }

    pub fn resume_if_paused(&mut self, to: Time, branch: &str) {
        if self.paused.contains_key(&Some(branch.to_owned())) {
            self.resume(to, Some(branch));
        }
    }

    pub fn start_tool(&mut self, id: &str, at: Time, human: bool) {
        self.tools.entry(id.to_owned()).or_insert((at, human));
    }

    /// `duration` is the tool's own measurement, `human` marks an answer given by a person.
    pub fn end_tool(&mut self, id: &str, at: Time, duration: Option<i64>, human: bool) {
        let tool = self.tools.remove(id);
        // A host may record both the end of the execution and its result.
        if !self.completed.insert(id.to_owned()) && tool.is_none() {
            return;
        }
        let started = tool.and_then(|(start, _)| start);
        if human || tool.is_some_and(|(_, human)| human) {
            self.pause(started, Some(id));
            self.resume(at, Some(id));
        } else if let Some(d) = duration {
            let measured = at.map(|at| at - d);
            // A tool that started at an unknown time makes the measurement unusable too.
            self.work(if tool.is_some() { started.and(started.max(measured)) } else { measured }, at, id);
        } else if tool.is_some() {
            self.work(started, at, id);
        } else {
            self.incomplete = true;
        }
        self.resume_if_paused(at, id);
    }

    /// Active milliseconds within a turn, or a cursor-bounded suffix of it, and how they are known.
    pub fn duration(&self, from: Time, to: Time) -> (u64, &'static str) {
        const UNKNOWN: (u64, &str) = (0, "unknown");
        let Some((start, end)) = from.zip(to).filter(|(from, to)| from < to) else { return UNKNOWN };

        // Sweep over all endpoints. Each branch's pauses hide only its own work, and an inferred
        // gap never fills an explicit wait, not even one on another branch.
        let mut edges: Vec<(i64, &Option<String>, Kind, i32)> = Vec::new();
        let mut add = |kind, from: Time, to: Time, branch| {
            let (left, right) = (from.map_or(start, |t| t.max(start)), to.map_or(end, |t| t.min(end)));
            if left < right {
                edges.extend([(left, branch, kind, 1), (right, branch, kind, -1)]);
            }
        };
        let human_tools: Vec<(Option<String>, Time)> =
            self.tools.iter().filter(|(_, (_, human))| *human).map(|(id, (at, _))| (Some(id.clone()), *at)).collect();
        for (kind, s) in &self.spans {
            add(*kind, s.start, s.end, &s.branch);
        }
        for (branch, at) in self.paused.iter().chain(human_tools.iter().map(|(b, at)| (b, at))) {
            add(Kind::Wait, *at, None, branch);
        }
        edges.sort_by_key(|e| e.0);

        #[derive(Default)]
        struct Branch {
            work: i32,
            wait: i32,
        }
        let mut branches: HashMap<&Option<String>, Branch> = HashMap::new();
        let (mut active, mut suspended, mut waiting, mut estimates) = (0, 0, 0, 0);
        let (mut previous, mut total) = (start, 0);
        let mut partial = self.incomplete || self.pending();
        for (at, branch, kind, delta) in edges {
            let gap = at - previous;
            if gap > 0 && suspended == 0 {
                if active > 0 {
                    total += gap;
                } else if waiting == 0 && estimates > 0 {
                    total += gap;
                    partial = true;
                } else if waiting == 0 && gap > MAX_UNOBSERVED_GAP_MS {
                    partial = true;
                }
            }
            let state = branches.entry(branch).or_default();
            let was_active = state.work > 0 && state.wait == 0;
            match kind {
                Kind::Work => state.work += delta,
                Kind::Estimate => estimates += delta,
                Kind::Wait => {
                    state.wait += delta;
                    waiting += delta;
                    suspended += if branch.is_none() { delta } else { 0 };
                }
            }
            active += i32::from(state.work > 0 && state.wait == 0) - i32::from(was_active);
            previous = at;
        }
        if !(1..=MAX_TIMING_MS).contains(&total) {
            return UNKNOWN;
        }
        partial |= end - previous > MAX_UNOBSERVED_GAP_MS;
        (total as u64, if partial { "estimated" } else { "derived" })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60_000;

    #[test]
    fn waits_do_not_count_and_parallel_work_counts_once() {
        let mut a = Activity::default();
        a.work(Some(0), Some(3 * MIN), "m1");
        a.start_tool("ask", Some(3 * MIN), true);
        assert!(a.pending());
        let answered = 3 * MIN + 35 * 86_400_000;
        a.end_tool("ask", Some(answered), None, false);
        a.work(Some(answered), Some(answered + 2 * MIN), "m2");
        for id in ["x", "y"] {
            a.start_tool(id, Some(answered), false);
            a.end_tool(id, Some(answered + 2 * MIN), None, false);
        }
        assert_eq!(a.duration(Some(0), Some(answered + 2 * MIN)), (5 * MIN as u64, "derived"));
    }

    #[test]
    fn a_wait_only_pauses_its_own_branch() {
        let mut a = Activity::default();
        a.start_tool("a", Some(0), false);
        a.pause(Some(1000), Some("a"));
        a.work(Some(0), Some(5000), "b");
        a.end_tool("a", Some(9000), None, false);
        assert_eq!(a.duration(Some(0), Some(9000)), (5000, "derived"));
        // Without a branch everything stops, until an end that was never recorded.
        a.pause(Some(2000), None);
        assert_eq!(a.duration(Some(0), Some(9000)), (2000, "estimated"));
    }

    #[test]
    fn guesses_and_gaps_are_marked() {
        let mut a = Activity::default();
        a.estimate(Some(0), Some(1000), "m");
        assert_eq!(a.duration(Some(0), Some(1000)), (1000, "estimated"));
        assert_eq!(a.duration(Some(0), None), (0, "unknown"));
        let mut b = Activity::default();
        b.work(Some(0), Some(1000), "m");
        assert_eq!(b.duration(Some(0), Some(31_000)), (1000, "derived"));
        assert_eq!(b.duration(Some(0), Some(31_001)), (1000, "estimated"));
        b.estimate(Some(0), Some(30_001), "m");
        assert_eq!(b.duration(Some(0), Some(1000)), (1000, "estimated"));
    }

    #[test]
    fn tool_measurements_and_duplicate_ends() {
        let mut a = Activity::default();
        a.start_tool("t", Some(0), false);
        a.end_tool("t", Some(10_000), Some(4000), false);
        a.end_tool("t", Some(20_000), None, false);
        assert_eq!(a.duration(Some(0), Some(10_000)), (4000, "derived"));
        a.end_tool("unseen", Some(20_000), None, false);
        assert_eq!(a.duration(Some(0), Some(10_000)), (4000, "estimated"));
    }

    #[test]
    fn implausible_values() {
        assert_eq!((elapsed(Some(5), Some(3)), elapsed(None, Some(3)), elapsed(Some(1), Some(3))), (0, 0, 2));
        assert_eq!((estimate_gap(Some(0), Some(30_000)), estimate_gap(Some(0), Some(30_001))), (30_000, 0));
        assert_eq!((timing(Some(1.5)), timing(Some(-1.0)), timing(Some(2.0))), (None, None, Some(2)));
    }
}
