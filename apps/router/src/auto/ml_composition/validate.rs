use std::net::{Ipv4Addr, Ipv6Addr};

pub const MAX_SESSION_ID_LEN: usize = 128;
pub const MAX_REMAINING_TURNS: u32 = 128;
pub const MAX_SESSIONS: usize = 1024;
pub const RECENT_TURN_DELTAS_CAP: usize = 5;
pub const RUNG_HISTORY_CAP: usize = 64;
pub const SIDECAR_RESPONSE_MAX_BYTES: usize = 64 * 1024;

pub fn validate_session_id(id: &str) -> Result<(), &'static str> {
    if id.is_empty() || id.len() > MAX_SESSION_ID_LEN {
        return Err("session_id length must be 1..=128");
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("session_id must be ASCII [A-Za-z0-9_-]");
    }
    Ok(())
}

pub fn validate_remaining_turns(n: u32) -> Result<(), &'static str> {
    if n > MAX_REMAINING_TURNS {
        return Err("estimated_remaining_turns exceeds maximum of 128");
    }
    Ok(())
}

fn is_link_local_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 169 && o[1] == 254
}

fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    let o = ip.octets();
    if o[0] == 0xfe && (o[1] & 0xc0) == 0x80 {
        return true;
    }
    if o[..10].iter().all(|&b| b == 0) && o[10] == 0xff && o[11] == 0xff {
        let mapped = Ipv4Addr::new(o[12], o[13], o[14], o[15]);
        if is_link_local_ipv4(mapped) {
            return true;
        }
    }
    false
}

fn host_is_blocked(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return true;
    };
    if host.eq_ignore_ascii_case("metadata.google.internal") {
        return true;
    }
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        return is_link_local_ipv4(ip);
    }
    if let Ok(ip) = host.parse::<Ipv6Addr>() {
        return is_blocked_ipv6(ip);
    }
    false
}

pub fn validate_sidecar_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("sidecar_url must not be empty when set".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|e| format!("invalid sidecar_url: {e}"))?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("sidecar_url must use http or https".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("sidecar_url must not embed user credentials".into());
    }
    if parsed.host_str().is_none_or(str::is_empty) && parsed.host().is_none() {
        return Err("sidecar_url must include a valid host".into());
    }
    if host_is_blocked(&parsed) {
        return Err("sidecar_url host is not allowed".into());
    }
    let mut base = format!(
        "{}://{}",
        parsed.scheme(),
        parsed.host_str().unwrap_or_default()
    );
    if let Some(port) = parsed.port() {
        base.push(':');
        base.push_str(&port.to_string());
    }
    Ok(base)
}

pub fn logits_finite(values: &[f64]) -> bool {
    values.iter().all(|v| v.is_finite())
}
