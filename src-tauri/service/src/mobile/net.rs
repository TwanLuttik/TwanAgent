//! Which addresses the gateway listens on.

use std::net::{IpAddr, SocketAddr};

pub const DEFAULT_PORT: u16 = 8742;
pub const PATH: &str = "/mobile/v1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Bind {
    /// Tailscale, plus private LAN addresses when `lan`.
    Auto { lan: bool },
    /// One fixed address. Only the demo gateway and tests use this.
    #[cfg(any(test, debug_assertions))]
    Fixed(IpAddr),
}

fn tailscale_v6(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V6(v6) if v6.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0])
}

fn cgnat(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V4(v4) if v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64)
}

fn tunnel(name: &str) -> bool {
    let name = name.to_lowercase();
    ["tailscale", "utun", "tun", "wg"].iter().any(|p| name.starts_with(p))
}

fn private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00 && !tailscale_v6(ip),
    }
}

/// Bridges for containers and virtual machines don't lead to a phone.
fn virtual_bridge(name: &str) -> bool {
    let name = name.to_lowercase();
    ["docker", "br-", "veth", "virbr", "bridge", "vmnet", "vboxnet", "lxc", "cni", "flannel", "podman", "vethernet"]
        .iter()
        .any(|p| name.starts_with(p))
}

pub(crate) fn pick(found: &[(String, IpAddr)], lan: bool) -> Vec<IpAddr> {
    // Carrier-grade NAT uses the same IPv4 range, so it must sit on a tunnel.
    let tail: Vec<&str> = found.iter().filter(|(_, ip)| tailscale_v6(*ip)).map(|(n, _)| n.as_str()).collect();
    let mut out: Vec<IpAddr> = found
        .iter()
        .filter(|(name, ip)| tailscale_v6(*ip) || (cgnat(*ip) && (tunnel(name) || tail.contains(&name.as_str()))))
        .map(|(_, ip)| *ip)
        .collect();
    out.sort_by_key(|ip| (ip.is_ipv6(), *ip));
    if lan {
        let mut more: Vec<IpAddr> = found
            .iter()
            .filter(|(name, ip)| private(*ip) && !virtual_bridge(name) && !tail.contains(&name.as_str()))
            .map(|(_, ip)| *ip)
            .collect();
        more.sort_by_key(|ip| (ip.is_ipv6(), *ip));
        // One family is enough on a LAN and keeps the pairing code small.
        if more.iter().any(IpAddr::is_ipv4) {
            more.retain(IpAddr::is_ipv4);
        }
        out.extend(more);
    }
    let mut seen = Vec::new();
    out.retain(|ip| {
        let fresh = !seen.contains(ip);
        seen.push(*ip);
        fresh
    });
    out
}

pub(crate) fn addresses(bind: &Bind) -> Vec<IpAddr> {
    match bind {
        Bind::Auto { lan } => {
            let found: Vec<(String, IpAddr)> = if_addrs::get_if_addrs()
                .unwrap_or_default()
                .into_iter()
                .filter(|i| !i.is_loopback())
                .map(|i| (i.name.clone(), i.ip()))
                .collect();
            pick(&found, *lan)
        }
        #[cfg(any(test, debug_assertions))]
        Bind::Fixed(ip) => vec![*ip],
    }
}

/// This machine's Tailscale addresses, IPv4 first, whether or not anything listens.
pub fn tailscale() -> Vec<IpAddr> {
    addresses(&Bind::Auto { lan: false })
}

pub fn endpoint(addr: SocketAddr) -> String {
    format!("ws://{addr}{PATH}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(rows: &[(&str, &str)]) -> Vec<(String, IpAddr)> {
        rows.iter().map(|(n, ip)| (n.to_string(), ip.parse().unwrap())).collect()
    }

    #[test]
    fn only_tailscale_by_default_and_never_public() {
        let found = list(&[
            ("utun4", "fd7a:115c:a1e0::1"),
            ("utun4", "100.100.1.2"),
            ("en0", "192.168.1.20"),
            ("eth1", "203.0.113.5"),
            ("eth2", "100.70.0.1"),
            ("docker0", "172.17.0.1"),
            ("eth1", "2001:db8::1"),
        ]);
        let text = |v: Vec<IpAddr>| v.iter().map(|i| i.to_string()).collect::<Vec<_>>();
        assert_eq!(text(pick(&found, false)), ["100.100.1.2", "fd7a:115c:a1e0::1"]);
        assert_eq!(text(pick(&found, true)), ["100.100.1.2", "fd7a:115c:a1e0::1", "192.168.1.20"]);
        assert_eq!(endpoint("[fd7a:115c:a1e0::1]:8742".parse().unwrap()), "ws://[fd7a:115c:a1e0::1]:8742/mobile/v1");
    }
}
