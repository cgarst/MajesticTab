//! The container's settings, from the environment.

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;

const CAST_PORT: u16 = 47815;
/// Where a Google Cast receiver listens.
const RECEIVER_PORT: u16 = 8009;

#[derive(Debug, PartialEq)]
pub struct Tv {
    pub name: String,
    pub address: SocketAddr,
}

/// `192.168.1.20`, `Living room=192.168.1.20` or either with a port.
fn tv(entry: &str) -> Result<Tv, String> {
    let (name, at) = entry.rsplit_once('=').unwrap_or(("", entry));
    let at = at.trim();
    let address = at.parse::<SocketAddr>().or_else(|_| at.parse::<IpAddr>().map(|ip| SocketAddr::new(ip, RECEIVER_PORT)));
    let address = address.map_err(|_| format!("MT_CAST_TVS: \"{at}\" is not an IP address"))?;
    let name = name.trim();
    Ok(Tv { name: if name.is_empty() { at.to_string() } else { name.to_string() }, address })
}

pub struct Config {
    pub library: PathBuf,
    pub config: PathBuf,
    /// The frontend files.
    pub web: PathBuf,
    pub port: u16,
    pub password: Option<String>,
    pub allow_changes: bool,
    /// The port a TV fetches the video from; None: no Cast to TV.
    pub cast_port: Option<u16>,
    /// TVs named by address, offered in place of a search: behind Docker's network a search finds none.
    pub cast_tvs: Vec<Tv>,
    /// The address a TV fetches the video from, when the server's own is not one it can reach.
    pub cast_address: Option<IpAddr>,
    pub hostnames: Vec<String>,
    /// Plain HTTP is sent to HTTPS instead of being served.
    pub https_only: bool,
}

impl Config {
    pub fn devices_file(&self) -> PathBuf {
        self.config.join("web-access.json")
    }

    /// An empty value is as good as none, as a compose file with an unset variable gives.
    pub fn from_env(env: impl Fn(&str) -> Option<String>) -> Result<Config, String> {
        let get = |name: &str| env(name).filter(|v| !v.trim().is_empty());
        let path = |name: &str, default: &str| PathBuf::from(get(name).unwrap_or_else(|| default.into()));
        let password = match (get("MT_PASSWORD"), get("MT_PASSWORD_FILE")) {
            (Some(_), Some(_)) => return Err("Set MT_PASSWORD or MT_PASSWORD_FILE, not both".into()),
            (password, None) => password,
            (None, Some(file)) => {
                let read = std::fs::read_to_string(&file).map_err(|e| format!("MT_PASSWORD_FILE: {e}"))?;
                let read = read.trim_end_matches(['\r', '\n']);
                // An empty file is a mistake, not a wish for no password
                if read.is_empty() {
                    return Err("MT_PASSWORD_FILE is empty".into());
                }
                Some(read.to_string())
            }
        };
        let on = |name: &str| match get(name).as_deref().map(str::trim) {
            None | Some("0" | "false" | "no" | "off") => Ok(false),
            Some("1" | "true" | "yes" | "on") => Ok(true),
            Some(other) => Err(format!("{name}: \"{other}\" is neither on nor off")),
        };
        let allow_changes = on("MT_ALLOW_CHANGES")?;
        let cast = on("MT_CAST")?;
        let cast_port = match get("MT_CAST_PORT") {
            None => CAST_PORT,
            Some(v) => v.trim().parse().map_err(|_| "MT_CAST_PORT is not a port".to_string())?,
        };
        let cast_port = cast.then_some(cast_port);
        // By comma alone: a name may have spaces
        let cast_tvs = get("MT_CAST_TVS").map_or_else(|| Ok(Vec::new()), |v| v.split(',').map(str::trim).filter(|e| !e.is_empty()).map(tv).collect::<Result<Vec<_>, String>>())?;
        let cast_address = get("MT_CAST_ADDRESS")
            .map(|v| v.trim().parse::<IpAddr>().map_err(|_| "MT_CAST_ADDRESS is not an IP address".to_string()))
            .transpose()?;
        let port = match get("MT_PORT") {
            None => web_core::host::DEFAULT_PORT,
            Some(v) => v.trim().parse().map_err(|_| "MT_PORT is not a port".to_string())?,
        };
        let hostnames = get("MT_HOSTNAMES").map_or_else(Vec::new, |v| v.split([',', ' ']).filter(|n| !n.is_empty()).map(str::to_string).collect());
        let https_only = on("MT_HTTPS_ONLY")?;
        Ok(Config { library: path("MT_LIBRARY", "/library"), config: path("MT_CONFIG", "/config"), web: path("MT_WEB", "/app/web"), port, password, allow_changes, cast_port, cast_tvs, cast_address, hostnames, https_only })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(set: &[(&str, &str)]) -> Result<Config, String> {
        Config::from_env(|name| set.iter().find(|(k, _)| *k == name).map(|(_, v)| v.to_string()))
    }

    #[test]
    fn defaults_and_empty_values() {
        let config = read(&[("MT_PASSWORD", ""), ("MT_HOSTNAMES", " ")]).unwrap();
        assert!(config.password.is_none() && !config.allow_changes && config.hostnames.is_empty());
        assert_eq!((config.port, config.library.to_str().unwrap()), (47814, "/library"));
        assert_eq!(config.cast_port, None);
        assert!(!config.https_only);
        assert_eq!(read(&[("MT_CAST", "1")]).unwrap().cast_port, Some(47815));
    }

    #[test]
    fn what_cannot_be_read_stops_the_start() {
        for bad in [("MT_ALLOW_CHANGES", "maybe"), ("MT_PORT", "x"), ("MT_PASSWORD_FILE", "/no/such/file")] {
            assert!(read(&[bad]).is_err(), "{bad:?}");
        }
        assert!(read(&[("MT_PASSWORD", "a"), ("MT_PASSWORD_FILE", "b")]).is_err());
    }

    #[test]
    fn tvs_are_named_by_address() {
        let config = read(&[("MT_CAST_TVS", "192.168.1.20, Office Hub = 192.168.1.21:9000,"), ("MT_CAST_ADDRESS", "192.168.1.2")]).unwrap();
        assert_eq!(config.cast_tvs, [
            Tv { name: "192.168.1.20".into(), address: "192.168.1.20:8009".parse().unwrap() },
            Tv { name: "Office Hub".into(), address: "192.168.1.21:9000".parse().unwrap() },
        ]);
        assert_eq!(config.cast_address, Some("192.168.1.2".parse().unwrap()));
        assert!(read(&[("MT_CAST_TVS", "tv.lan")]).is_err());
        assert!(read(&[("MT_CAST_ADDRESS", "pc.lan")]).is_err());
    }

    #[test]
    fn names_are_listed() {
        let config = read(&[("MT_HOSTNAMES", "tabs.lan, music.lan"), ("MT_ALLOW_CHANGES", "true")]).unwrap();
        assert_eq!(config.hostnames, ["tabs.lan", "music.lan"]);
        assert!(config.allow_changes);
    }
}
