//! The model file: downloaded on first use, checked, and kept.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::Error;

/// The network of Demucs' htdemucs_6s, made by export_model.py. A new export gets a new release and file name.
pub struct Model {
    pub url: &'static str,
    pub file: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

pub const MODEL: Model = Model {
    url: "https://github.com/cgarst/MajesticTab/releases/download/model-htdemucs-6s-split-1/htdemucs_6s_split_1.onnx",
    file: "htdemucs_6s_split_1.onnx",
    size: 75_078_985,
    sha256: "f4a0034d5f186ebdb80b2eded9913f948119bf985aa94e02763e8c240d89e8a1",
};

/// A model file a person supplied, kept in the same folder and used in place of `MODEL`. Any htdemucs_6s network with
/// export_model.py's inputs and outputs will do (engine::check), so it has no expected size or checksum.
pub const CUSTOM: &str = "custom.onnx";
/// Beside it, the name the file had when it was chosen. One put in the folder by hand has none.
const CUSTOM_NAME: &str = "custom.name";

/// The supplied model in `dir` and the name to show for it, when there is one.
pub fn custom(dir: &Path) -> Option<(PathBuf, String)> {
    let path = dir.join(CUSTOM);
    if !path.is_file() {
        return None;
    }
    let name = fs::read_to_string(dir.join(CUSTOM_NAME)).unwrap_or_else(|_| CUSTOM.into());
    Some((path, name))
}

/// Keeps the file at `part`, which has passed engine::check, as the model in `dir`. A copy of `model` itself is kept
/// as the downloaded one would be, and replaces a supplied one.
pub fn keep(model: &Model, part: &Path, dir: &Path, name: &str) -> Result<(), Error> {
    if fs::metadata(part)?.len() == model.size && digest(part)? == model.sha256 {
        fs::rename(part, dir.join(model.file))?;
        return forget_custom(dir);
    }
    forget_custom(dir)?;
    fs::write(dir.join(CUSTOM_NAME), name)?;
    fs::rename(part, dir.join(CUSTOM))?;
    Ok(())
}

/// Removes a supplied model, so that `MODEL` is used again.
pub fn forget_custom(dir: &Path) -> Result<(), Error> {
    for file in [CUSTOM, CUSTOM_NAME] {
        match fs::remove_file(dir.join(file)) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
            _ => {}
        }
    }
    Ok(())
}

/// The SHA-256 of a file, in hex: what was compiled for one model is kept under this.
pub fn digest(path: &Path) -> Result<String, Error> {
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; 1 << 16];
    loop {
        match file.read(&mut buffer)? {
            0 => break,
            n => hash.update(&buffer[..n]),
        }
    }
    Ok(hex(&hash.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The path of the model in `dir`, downloading it when it is not there. `progress` is called with the percentage.
pub fn ensure(model: &Model, dir: &Path, cancel: &AtomicBool, progress: &mut dyn FnMut(usize)) -> Result<PathBuf, Error> {
    let path = dir.join(model.file);
    // A file only gets this name after its checksum matched, so its size is enough to tell it is whole.
    if fs::metadata(&path).is_ok_and(|m| m.len() == model.size) {
        return Ok(path);
    }
    fs::create_dir_all(dir)?;
    let part = dir.join(format!("{}.part", model.file));
    let result = download(model, &part, cancel, progress).and_then(|()| Ok(fs::rename(&part, &path)?));
    if result.is_err() {
        let _ = fs::remove_file(&part);
    }
    result.map(|()| path)
}

fn download(model: &Model, part: &Path, cancel: &AtomicBool, progress: &mut dyn FnMut(usize)) -> Result<(), Error> {
    let failed = |why: String| Error::Other(format!("could not download the separation model: {why}"));
    // Proxies come from the environment (HTTPS_PROXY, NO_PROXY).
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_recv_response(Some(Duration::from_secs(60)))
        .timeout_recv_body(Some(Duration::from_secs(1800)))
        .build()
        .into();
    let mut response = agent.get(model.url).call().map_err(|e| failed(e.to_string()))?;
    let mut body = response.body_mut().with_config().limit(model.size + 1).reader();
    let mut file = File::create(part)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; 1 << 16];
    let (mut got, mut shown) = (0u64, None);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let percent = (got * 100 / model.size).min(100) as usize;
        if shown != Some(percent) {
            shown = Some(percent);
            progress(percent);
        }
        let n = body.read(&mut buffer).map_err(|e| failed(e.to_string()))?;
        if n == 0 {
            break;
        }
        got += n as u64;
        hash.update(&buffer[..n]);
        file.write_all(&buffer[..n])?;
    }
    if got != model.size {
        return Err(failed(format!("got {got} bytes instead of {}", model.size)));
    }
    if hex(&hash.finalize()) != model.sha256 {
        return Err(failed("the file's checksum does not match".into()));
    }
    file.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::Scratch;
    use std::net::TcpListener;

    const BODY: &[u8] = b"a very small model";

    /// Serves one request with `send` bytes of BODY, announcing all of it.
    fn serve(send: usize) -> &'static str {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/model.onnx", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = socket.read(&mut request);
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", BODY.len());
            socket.write_all(head.as_bytes()).unwrap();
            socket.write_all(&BODY[..send]).unwrap();
        });
        Box::leak(url.into_boxed_str())
    }

    fn model(url: &'static str, sha256: Option<&str>) -> Model {
        let right: String = Sha256::digest(BODY).iter().map(|b| format!("{b:02x}")).collect();
        let sha256 = Box::leak(sha256.map(str::to_owned).unwrap_or(right).into_boxed_str());
        Model { url, file: "model.onnx", size: BODY.len() as u64, sha256 }
    }

    fn fetch(model: &Model, dir: &Path) -> Result<PathBuf, Error> {
        ensure(model, dir, &AtomicBool::new(false), &mut |_| {})
    }

    fn left(dir: &Path) -> usize {
        fs::read_dir(dir).unwrap().count()
    }

    #[test]
    fn downloads_once() {
        let dir = Scratch::new();
        let model = model(serve(BODY.len()), None);
        let path = fetch(&model, &dir.0).unwrap();
        assert_eq!(fs::read(&path).unwrap(), BODY);
        // The server answered its one request: a second call must not ask again.
        assert_eq!(fetch(&model, &dir.0).unwrap(), path);
        assert_eq!(left(&dir.0), 1);
    }

    #[test]
    fn rejects_a_wrong_file() {
        let dir = Scratch::new();
        let error = fetch(&model(serve(BODY.len()), Some("00")), &dir.0).unwrap_err();
        assert!(error.to_string().contains("checksum"), "{error}");
        assert_eq!(left(&dir.0), 0);
    }

    #[test]
    fn rejects_an_interrupted_download() {
        let dir = Scratch::new();
        let error = fetch(&model(serve(5), None), &dir.0).unwrap_err();
        assert!(error.to_string().contains("download"), "{error}");
        assert_eq!(left(&dir.0), 0);
    }

    #[test]
    fn replaces_a_partial_file() {
        let dir = Scratch::new();
        fs::write(dir.0.join("model.onnx"), b"short").unwrap();
        fs::write(dir.0.join("model.onnx.part"), b"junk").unwrap();
        let path = fetch(&model(serve(BODY.len()), None), &dir.0).unwrap();
        assert_eq!(fs::read(path).unwrap(), BODY);
        assert_eq!(left(&dir.0), 1);
    }

    #[test]
    fn keeps_a_supplied_model_until_it_is_forgotten() {
        let dir = Scratch::new();
        let model = model("unused", None);
        let part = dir.0.join("import.part");
        fs::write(&part, b"another network").unwrap();
        keep(&model, &part, &dir.0, "mine.onnx").unwrap();
        let (path, name) = custom(&dir.0).unwrap();
        assert_eq!((fs::read(path).unwrap(), name.as_str()), (b"another network".to_vec(), "mine.onnx"));
        forget_custom(&dir.0).unwrap();
        assert!(custom(&dir.0).is_none());
        assert_eq!(left(&dir.0), 0);
    }

    #[test]
    fn a_copy_of_the_default_is_not_a_supplied_model() {
        let dir = Scratch::new();
        let model = model("unused", None);
        let part = dir.0.join("import.part");
        fs::write(dir.0.join(CUSTOM), b"an earlier choice").unwrap();
        fs::write(&part, BODY).unwrap();
        keep(&model, &part, &dir.0, "copy.onnx").unwrap();
        assert!(custom(&dir.0).is_none());
        assert_eq!(fs::read(dir.0.join(model.file)).unwrap(), BODY);
        assert_eq!(left(&dir.0), 1);
    }

    #[test]
    fn cancel_leaves_nothing() {
        let dir = Scratch::new();
        let result = ensure(&model(serve(BODY.len()), None), &dir.0, &AtomicBool::new(true), &mut |_| {});
        assert!(matches!(result, Err(Error::Cancelled)));
        assert_eq!(left(&dir.0), 0);
    }
}
