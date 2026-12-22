//! The network side of web access (host.rs): one public port that takes both HTTPS and HTTP, told apart by the first byte of
//! a connection, and the certificate HTTPS uses. Without a certificate file it takes HTTP alone. The certificate is our own, so a browser warns about it once.
//!
//! tiny_http cannot be handed a connection, so each one is passed on to one of two loopback listeners: the one it arrives at says
//! whether it was encrypted.

use std::fs;
use std::io::Write;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use rcgen::{CertificateParams, DnType, ExtendedKeyUsagePurpose, KeyPair};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer};
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::TlsAcceptor;

/// The first byte of a TLS connection (a handshake record); no HTTP method starts with it.
const TLS_HANDSHAKE: u8 = 0x16;
const OPENING_TIMEOUT: Duration = Duration::from_secs(20);
/// Browsers refuse a server certificate that lasts much longer than two years.
const LIFETIME_DAYS: i64 = 800;

#[derive(serde::Serialize, serde::Deserialize)]
struct Stored {
    names: Vec<String>,
    expires: i64,
    cert: Vec<u8>,
    key: Vec<u8>,
}

/// The certificate kept in `file`, made again only when it lacks one of `required` or is about to expire: every new one is a
/// new warning in every browser, and can sign it out. A new one lists `names` too, and earlier names are carried over, so
/// going back to a network does not make another.
fn certificate(file: &Path, names: &[String], required: &[String]) -> Result<Stored, String> {
    let now = time::OffsetDateTime::now_utc();
    let old: Option<Stored> = fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok());
    // Required ones first, so none is cut off below and asked for again at every start
    let mut all = required.to_vec();
    all.extend(names.iter().filter(|n| !required.contains(n)).cloned());
    if let Some(old) = old {
        if old.expires - now.unix_timestamp() > 30 * 86400 && required.iter().all(|n| old.names.contains(n)) {
            return Ok(old);
        }
        let earlier: Vec<String> = old.names.into_iter().filter(|n| !all.contains(n)).collect();
        all.extend(earlier);
        all.truncate(32);
    }
    let text = |e: rcgen::Error| format!("Could not make a certificate: {e}");
    let mut params = CertificateParams::new(all.clone()).map_err(text)?;
    params.distinguished_name.push(DnType::CommonName, "MajesticTab");
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params.not_before = now - time::Duration::days(1);
    params.not_after = now + time::Duration::days(LIFETIME_DAYS);
    let key = KeyPair::generate().map_err(text)?;
    let cert = params.self_signed(&key).map_err(text)?;
    let stored = Stored { names: all, expires: params.not_after.unix_timestamp(), cert: cert.der().to_vec(), key: key.serialize_der() };
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let bytes = serde_json::to_vec(&stored).map_err(|e| e.to_string())?;
    options.open(file).and_then(|mut f| f.write_all(&bytes)).map_err(|e| format!("Could not save the certificate: {e}"))?;
    Ok(stored)
}

#[allow(deprecated)]   // ring, as cast.rs: the build has more than one provider, so it is named
fn acceptor(stored: Stored) -> Result<TlsAcceptor, String> {
    let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .and_then(|b| b.with_no_client_auth().with_single_cert(vec![CertificateDer::from(stored.cert)], PrivatePkcs8KeyDer::from(stored.key).into()))
        .map_err(|e| format!("Could not use the certificate: {e}"))?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

async fn pipe(mut client: impl AsyncRead + AsyncWrite + Unpin, backend: SocketAddr) {
    if let Ok(mut server) = TcpStream::connect(backend).await {
        let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
    }
}

async fn connection(client: TcpStream, tls: Option<TlsAcceptor>, plain: SocketAddr, secure: SocketAddr) {
    let mut first = [0u8; 1];
    match tokio::time::timeout(OPENING_TIMEOUT, client.peek(&mut first)).await {
        Ok(Ok(1)) if first[0] == TLS_HANDSHAKE => {
            let Some(tls) = tls else { return };
            if let Ok(Ok(stream)) = tokio::time::timeout(OPENING_TIMEOUT, tls.accept(client)).await {
                pipe(stream, secure).await;
            }
        }
        Ok(Ok(1)) => pipe(client, plain).await,
        _ => {}
    }
}

/// The public port while it is open: dropping it closes it and every connection through it.
pub struct Front {
    runtime: Option<tokio::runtime::Runtime>,
    pub port: u16,
}

impl Drop for Front {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

pub fn open(port: u16, certificate_file: Option<&Path>, names: &[String], required: &[String], plain: SocketAddr, secure: SocketAddr) -> Result<Front, String> {
    let tls = certificate_file.map(|file| acceptor(certificate(file, names, required)?)).transpose()?;
    let listener = std::net::TcpListener::bind(("0.0.0.0", port))
        .or_else(|_| std::net::TcpListener::bind(("0.0.0.0", 0)))
        .map_err(|e| format!("Could not open a port: {e}"))?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().map_err(|e| e.to_string())?;
    let listener = {
        let _inside = runtime.enter();
        TcpListener::from_std(listener).map_err(|e| e.to_string())?
    };
    runtime.spawn(async move {
        loop {
            match listener.accept().await {
                Ok((client, _)) => {
                    tokio::spawn(connection(client, tls.clone(), plain, secure));
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    });
    Ok(Front { runtime: Some(runtime), port })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_certificate_is_kept_until_a_required_name_needs_one() {
        let file = std::env::temp_dir().join(format!("mt-cert-{}.json", std::process::id()));
        let _ = fs::remove_file(&file);
        let list = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let make = |names: &[&str], required: &[&str]| certificate(&file, &list(names), &list(required)).unwrap();
        let first = make(&["localhost", "192.168.1.5"], &["localhost", "192.168.1.5"]);
        // A virtual adapter appears: it has no gateway, so it asks for nothing
        assert_eq!(make(&["localhost", "192.168.1.5", "172.30.0.1"], &["localhost", "192.168.1.5"]).cert, first.cert);
        // No network
        assert_eq!(make(&["localhost"], &["localhost"]).cert, first.cert);
        // Another network: one new certificate, with every address of then and before
        let moved = make(&["localhost", "10.0.0.2", "172.30.0.1"], &["localhost", "10.0.0.2"]);
        assert_ne!(moved.cert, first.cert);
        assert_eq!(moved.names, list(&["localhost", "10.0.0.2", "172.30.0.1", "192.168.1.5"]));
        assert_eq!(make(&["localhost", "192.168.1.5"], &["localhost", "192.168.1.5"]).cert, moved.cert);
        acceptor(moved).unwrap();
        let _ = fs::remove_file(&file);
    }
}
