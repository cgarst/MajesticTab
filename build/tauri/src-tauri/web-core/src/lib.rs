//! What Remote access (the desktop app, src-tauri/src/web_host.rs) and the server container (build/tauri/server) share: the
//! web server and its sign-in (host.rs), its HTTPS (tls.rs), the library's file listing and the search provider client.

pub mod cast;
pub mod files;
pub mod host;
pub mod provider_api;
pub mod tls;

use std::net::{IpAddr, Ipv4Addr, UdpSocket};

/// This machine's IPv4 addresses on its networks, all of them: what the server answers to and certifies.
/// For showing to a person, use `shown_addresses`.
pub fn local_addresses() -> Vec<String> {
    let mut out: Vec<String> = interfaces().into_iter().map(|(_, ip)| ip.to_string()).collect();
    out.sort();
    out.dedup();
    out
}

/// The same addresses split in two: those another device can likely reach (the one to hand out first), and the rest
/// (virtual machine, container and WSL adapters). It is a guess, so the page offers the rest on request.
pub fn shown_addresses() -> (Vec<String>, Vec<String>) {
    rank(interfaces(), primary_address())
}

fn interfaces() -> Vec<(String, Ipv4Addr)> {
    let list = local_ip_address::list_afinet_netifas().unwrap_or_default();
    list.into_iter()
        .filter_map(|(name, ip)| match ip {
            IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_link_local() => Some((name, v4)),
            _ => None,
        })
        .collect()
}

/// The source address of the default route. Connecting a UDP socket only picks a route: nothing is sent.
fn primary_address() -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(v4) => Some(v4),
        IpAddr::V6(_) => None,
    }
}

fn is_virtual(name: &str, ip: Ipv4Addr) -> bool {
    const PREFIXES: [&str; 12] = ["docker", "br-", "veth", "virbr", "vmnet", "vboxnet", "bridge", "cni", "flannel", "podman", "lxc", "lxd"];
    const PARTS: [&str; 5] = ["vmware", "virtualbox", "vethernet", "hyper-v", "wsl"];
    let name = name.to_ascii_lowercase();
    PREFIXES.iter().any(|p| name.starts_with(p))
        || PARTS.iter().any(|p| name.contains(p))
        // VirtualBox's host-only network, which Windows names like a real adapter
        || ip == Ipv4Addr::new(192, 168, 56, 1)
}

/// The default route's address is always likely, whatever its adapter is called. With nothing likely, all are.
fn rank(mut list: Vec<(String, Ipv4Addr)>, primary: Option<Ipv4Addr>) -> (Vec<String>, Vec<String>) {
    list.sort_by_key(|(_, ip)| (Some(*ip) != primary, !ip.octets().starts_with(&[192, 168]), *ip));
    let (mut likely, mut other) = (Vec::new(), Vec::new());
    for (name, ip) in list {
        let into = if Some(ip) == primary || !is_virtual(&name, ip) { &mut likely } else { &mut other };
        let ip = ip.to_string();
        if !into.contains(&ip) {
            into.push(ip);
        }
    }
    if likely.is_empty() {
        std::mem::swap(&mut likely, &mut other);
    }
    (likely, other)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(entries: &[(&str, &str)]) -> Vec<(String, Ipv4Addr)> {
        entries.iter().map(|(name, ip)| (name.to_string(), ip.parse().unwrap())).collect()
    }

    #[test]
    fn virtual_adapters_are_set_aside_and_the_default_route_is_first() {
        let found = list(&[
            ("VMware Network Adapter VMnet8", "192.168.232.1"),
            ("vEthernet (WSL (Hyper-V firewall))", "172.30.0.1"),
            ("Tailscale", "100.64.0.2"),
            ("Ethernet", "192.168.1.249"),
        ]);
        let (likely, other) = rank(found, Some("192.168.1.249".parse().unwrap()));
        assert_eq!(likely, ["192.168.1.249", "100.64.0.2"]);
        assert_eq!(other, ["192.168.232.1", "172.30.0.1"]);
    }

    #[test]
    fn a_virtual_adapter_that_carries_the_default_route_or_is_all_there_is_stays() {
        let bridged = list(&[("vEthernet (External)", "10.0.0.5")]);
        assert_eq!(rank(bridged.clone(), Some("10.0.0.5".parse().unwrap())).0, ["10.0.0.5"]);
        assert_eq!(rank(bridged, None), (vec!["10.0.0.5".to_string()], vec![]));
    }
}
