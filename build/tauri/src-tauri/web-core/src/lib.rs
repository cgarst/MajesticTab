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

/// The same addresses split in two: those on an adapter with a gateway, which another device can likely reach (the one to
/// hand out first), and the rest, which the page offers on request. The certificate goes by the same adapters.
pub fn shown_addresses() -> (Vec<String>, Vec<String>) {
    rank(interfaces(), &gateway_addresses(), primary_address())
}

/// The addresses on adapters that have a gateway: the networks another device is likely to come from. Virtual machine,
/// container and WSL adapters on the host have none. These are what a new certificate is made for.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn gateway_addresses() -> Vec<String> {
    netdev::get_interfaces()
        .into_iter()
        .filter(|i| i.gateway.is_some())
        .flat_map(|i| i.ipv4)
        .map(|net| net.addr())
        .filter(|ip| !ip.is_loopback() && !ip.is_link_local())
        .map(|ip| ip.to_string())
        .collect()
}

/// Nothing serves from a phone.
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn gateway_addresses() -> Vec<String> {
    Vec::new()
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

/// The default route's address first. With no gateway known, as on a phone, all are likely.
fn rank(mut list: Vec<(String, Ipv4Addr)>, gateways: &[String], primary: Option<Ipv4Addr>) -> (Vec<String>, Vec<String>) {
    list.sort_by_key(|(_, ip)| (Some(*ip) != primary, !ip.octets().starts_with(&[192, 168]), *ip));
    let (mut likely, mut other) = (Vec::new(), Vec::new());
    for (_, ip) in list {
        let ip = ip.to_string();
        let into = if gateways.contains(&ip) { &mut likely } else { &mut other };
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
    fn adapters_with_a_gateway_are_shown_and_the_default_route_is_first() {
        let found = list(&[
            ("vEthernet (WSL (Hyper-V firewall))", "172.30.0.1"),
            ("Wi-Fi", "192.168.1.20"),
            ("Ethernet", "10.0.0.5"),
        ]);
        let gateways = ["192.168.1.20".to_string(), "10.0.0.5".to_string()];
        let (likely, other) = rank(found, &gateways, Some("10.0.0.5".parse().unwrap()));
        assert_eq!(likely, ["10.0.0.5", "192.168.1.20"]);
        assert_eq!(other, ["172.30.0.1"]);
    }

    #[test]
    fn with_no_gateway_every_address_is_shown() {
        let found = list(&[("Ethernet", "10.0.0.5")]);
        assert_eq!(rank(found, &[], None), (vec!["10.0.0.5".to_string()], vec![]));
    }
}
