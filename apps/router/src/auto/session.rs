use std::collections::HashMap;
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct SessionChoice {
    pub model: String,
    pub tools: Vec<String>,
    pub prev_input_tokens_est: u64,
    pub awaiting_compact: bool,
    pub compact_issued: bool,
    pub compact_suppressed: bool,
    pub compact_suppressed_requests: u32,
    pub seen: Instant,
    pub sticky_band: String,
    pub escalate_remaining: u32,
    pub escalate_band: Option<String>,
    pub last_stall: Option<String>,
    pub pending_down_band: Option<String>,
    pub down_count: u32,
    pub cost_micros: u64,
}

impl SessionChoice {
    pub fn fresh(model: String, tools: Vec<String>, sticky_band: String) -> Self {
        Self {
            model,
            tools,
            prev_input_tokens_est: 0,
            awaiting_compact: false,
            compact_issued: false,
            compact_suppressed: false,
            compact_suppressed_requests: 0,
            seen: Instant::now(),
            sticky_band,
            escalate_remaining: 0,
            escalate_band: None,
            last_stall: None,
            pending_down_band: None,
            down_count: 0,
            cost_micros: 0,
        }
    }
}

const EXPIRE_THROTTLE: Duration = Duration::from_secs(30);
const MAX_SESSIONS: usize = 10_000;

#[derive(Debug, Default)]
pub struct Sessions {
    rows: HashMap<String, SessionChoice>,
    ttl: Duration,
    last_expired: Option<Instant>,
}

impl Sessions {
    pub fn new(ttl: Duration) -> Self {
        Self {
            rows: HashMap::new(),
            ttl,
            last_expired: None,
        }
    }

    pub fn get(&mut self, id: &str) -> Option<SessionChoice> {
        self.expire_if_due();
        let row = self.rows.get_mut(id)?;
        if row.seen.elapsed() >= self.ttl {
            self.rows.remove(id);
            return None;
        }
        row.seen = Instant::now();
        Some(row.clone())
    }

    pub fn insert(&mut self, id: String, choice: SessionChoice) {
        self.expire_if_due();
        self.rows.insert(id, choice);
        if self.rows.len() > MAX_SESSIONS {
            self.expire();
            while self.rows.len() > MAX_SESSIONS {
                let Some(oldest) = self
                    .rows
                    .iter()
                    .min_by_key(|(_, row)| row.seen)
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                self.rows.remove(&oldest);
            }
        }
    }

    pub fn latest_id(&mut self) -> Option<String> {
        self.expire();
        self.rows
            .iter()
            .max_by_key(|(_, row)| row.seen)
            .map(|(id, _)| id.clone())
    }

    pub fn peek(&mut self, id: &str) -> Option<SessionChoice> {
        self.expire_if_due();
        let row = self.rows.get(id)?;
        if row.seen.elapsed() >= self.ttl {
            return None;
        }
        Some(row.clone())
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

    fn expire(&mut self) {
        let ttl = self.ttl;
        self.last_expired = Some(Instant::now());
        self.rows.retain(|_, row| row.seen.elapsed() < ttl);
    }
}
