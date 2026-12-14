use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

const EXPIRE_THROTTLE: Duration = Duration::from_secs(30);
const MAX_ENTRIES: usize = 10_000;

#[derive(Debug, Default)]
pub struct BudgetLedger {
    bindings: HashMap<String, (String, Instant)>,
    spend: HashMap<String, (u64, Instant)>,
    restored_keys: HashSet<String>,
    restored: HashMap<String, (u64, Instant)>,
    limits: HashMap<String, (u64, Instant)>,
    ttl: Duration,
    last_expired: Option<Instant>,
}

impl BudgetLedger {
    pub fn new(ttl: Duration) -> Self {
        Self {
            bindings: HashMap::new(),
            spend: HashMap::new(),
            restored_keys: HashSet::new(),
            restored: HashMap::new(),
            limits: HashMap::new(),
            ttl,
            last_expired: None,
        }
    }

    pub fn bind(&mut self, session_key: &str, budget_key: &str) {
        self.expire_if_due();
        let now = Instant::now();
        self.bindings
            .insert(session_key.to_string(), (budget_key.to_string(), now));
        self.spend
            .entry(budget_key.to_string())
            .or_insert((0, now))
            .1 = now;
        self.enforce_caps();
    }

    pub fn touch(&mut self, budget_key: &str) {
        self.expire_if_due();
        let now = Instant::now();
        self.spend
            .entry(budget_key.to_string())
            .or_insert((0, now))
            .1 = now;
        self.enforce_caps();
    }

    pub fn set_limit(&mut self, budget_key: &str, micros: u64) {
        self.expire_if_due();
        self.limits
            .insert(budget_key.to_string(), (micros, Instant::now()));
        self.enforce_caps();
    }

    pub fn limit(&mut self, budget_key: &str) -> Option<u64> {
        self.expire_if_due();
        self.limits
            .get(budget_key)
            .filter(|(_, seen)| seen.elapsed() < self.ttl)
            .map(|(micros, _)| *micros)
    }

    pub fn key_for(&mut self, session_key: &str) -> Option<String> {
        self.expire_if_due();
        self.bindings
            .get(session_key)
            .filter(|(_, seen)| seen.elapsed() < self.ttl)
            .map(|(budget_key, _)| budget_key.clone())
    }

    pub fn spent(&mut self, budget_key: &str) -> u64 {
        self.expire_if_due();
        self.spend
            .get(budget_key)
            .filter(|(_, seen)| seen.elapsed() < self.ttl)
            .map(|(micros, _)| *micros)
            .unwrap_or(0)
    }

    pub fn add(&mut self, budget_key: &str, micros: u64) {
        self.expire_if_due();
        let now = Instant::now();
        let row = self.spend.entry(budget_key.to_string()).or_insert((0, now));
        if row.1.elapsed() >= self.ttl {
            row.0 = 0;
        }
        row.0 = row.0.saturating_add(micros);
        row.1 = now;
        self.enforce_caps();
    }

    pub fn is_restored(&mut self, budget_key: &str) -> bool {
        self.expire_if_due();
        self.restored_keys.contains(budget_key)
            && self
                .spend
                .get(budget_key)
                .is_some_and(|(_, seen)| seen.elapsed() < self.ttl)
    }

    pub fn seed(&mut self, budget_key: &str, micros: u64) {
        self.expire_if_due();
        if self.is_restored(budget_key) {
            return;
        }
        self.restored_keys.insert(budget_key.to_string());
        let now = Instant::now();
        let row = self.spend.entry(budget_key.to_string()).or_insert((0, now));
        if row.1.elapsed() >= self.ttl {
            row.0 = 0;
        }
        row.0 = row.0.saturating_add(micros);
        row.1 = now;
        self.enforce_caps();
    }

    pub fn restore(&mut self, session_key: &str, micros: u64) {
        self.expire_if_due();
        let now = Instant::now();
        let entry = self
            .restored
            .entry(session_key.to_string())
            .or_insert((micros, now));
        if entry.1.elapsed() >= self.ttl {
            *entry = (micros, now);
        }
        self.enforce_caps();
    }

    pub fn restored(&mut self, session_key: &str) -> Option<u64> {
        self.expire_if_due();
        self.restored
            .get(session_key)
            .filter(|(_, seen)| seen.elapsed() < self.ttl)
            .map(|(micros, _)| *micros)
    }

    fn expire_if_due(&mut self) {
        let throttle = if self.ttl <= Duration::from_secs(1) {
            Duration::ZERO
        } else {
            EXPIRE_THROTTLE.min(self.ttl / 4)
        };
        if let Some(last) = self.last_expired {
            if last.elapsed() < throttle {
                return;
            }
        }
        self.expire();
    }

    fn enforce_caps(&mut self) {
        if self.bindings.len() > MAX_ENTRIES
            || self.spend.len() > MAX_ENTRIES
            || self.restored.len() > MAX_ENTRIES
            || self.limits.len() > MAX_ENTRIES
        {
            self.expire();
            evict_oldest(&mut self.bindings, MAX_ENTRIES);
            evict_oldest(&mut self.spend, MAX_ENTRIES);
            self.restored_keys
                .retain(|key| self.spend.contains_key(key));
            evict_oldest(&mut self.restored, MAX_ENTRIES);
            evict_oldest(&mut self.limits, MAX_ENTRIES);
        }
    }

    fn expire(&mut self) {
        let ttl = self.ttl;
        self.last_expired = Some(Instant::now());
        self.bindings.retain(|_, (_, seen)| seen.elapsed() < ttl);
        self.spend.retain(|_, (_, seen)| seen.elapsed() < ttl);
        self.restored_keys
            .retain(|key| self.spend.contains_key(key));
        self.restored.retain(|_, (_, seen)| seen.elapsed() < ttl);
        self.limits.retain(|_, (_, seen)| seen.elapsed() < ttl);
    }
}

fn evict_oldest<V>(map: &mut HashMap<String, (V, Instant)>, cap: usize) {
    while map.len() > cap {
        let Some(oldest) = map
            .iter()
            .min_by_key(|(_, (_, seen))| *seen)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        map.remove(&oldest);
    }
}
