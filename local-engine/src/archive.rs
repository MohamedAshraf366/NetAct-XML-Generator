//! Input handling for scan jobs: plain XML and gzip are streamed natively;
//! RAR is extracted with the system UnRAR executable when one is present
//! (the same tool the JavaScript pipeline auto-detects). Extraction is
//! deliberately narrow: list members, pick the first `.xml` member, stream
//! it to a fixed temp file name under a size cap. Member names are validated
//! and are never used as filesystem paths, so archive path traversal
//! ("zip slip") cannot escape the job directory.

use crate::errors::{EngineError, EngineResult};
use flate2::read::GzDecoder;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputKind {
    Xml,
    XmlGz,
    Rar,
}

impl InputKind {
    pub fn from_extension(name: &str) -> Option<Self> {
        let lower = name.to_lowercase();
        if lower.ends_with(".xml") {
            Some(InputKind::Xml)
        } else if lower.ends_with(".gz") {
            Some(InputKind::XmlGz)
        } else if lower.ends_with(".rar") {
            Some(InputKind::Rar)
        } else {
            None
        }
    }
}

/// Sniffs the real content type from magic bytes (extension is advisory,
/// matching the JavaScript pipeline's `kindOf` behaviour).
pub fn sniff(path: &Path) -> EngineResult<InputKind> {
    let mut head = [0u8; 8];
    let mut file = File::open(path)?;
    let n = file.read(&mut head)?;
    let bytes = &head[..n];
    if bytes.len() >= 4 && &bytes[..4] == b"Rar!" {
        return Ok(InputKind::Rar);
    }
    if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        return Ok(InputKind::XmlGz);
    }
    if bytes.len() >= 2 && bytes[0] == 0x50 && bytes[1] == 0x4b {
        return Err(EngineError::unsupported(
            "ZIP archives are not supported as scan input: upload the XML itself, an XML.gz, or a RAR",
        ));
    }
    let text: Vec<u8> = bytes
        .iter()
        .skip_while(|b| **b == 0xef || **b == 0xbb || **b == 0xbf || **b == b' ' || **b == b'\t' || **b == b'\r' || **b == b'\n')
        .copied()
        .collect();
    if text.first() == Some(&b'<') {
        return Ok(InputKind::Xml);
    }
    match InputKind::from_extension(&path.to_string_lossy()) {
        Some(kind) => Ok(kind),
        None => Err(EngineError::unsupported(
            "unrecognized input: expected a RAML XML export (.xml), a gzip (.xml.gz/.gz), or a RAR containing the XML",
        )),
    }
}

pub struct OpenedInput {
    pub reader: Box<dyn Read + Send>,
    /// Extracted temp file to delete when the job finishes (RAR only).
    pub extracted_path: Option<PathBuf>,
}

/// Locates an UnRAR executable: explicit config first, then PATH, then the
/// standard WinRAR installation locations (the same lookup the JavaScript
/// pipeline performs).
pub fn find_unrar(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = configured {
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in path_var.split(';') {
            let dir = dir.trim();
            if dir.is_empty() {
                continue;
            }
            for exe in ["unrar.exe", "UnRAR.exe", "unrar"] {
                let candidate = Path::new(dir).join(exe);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    for candidate in [
        r"C:\Program Files\WinRAR\UnRAR.exe",
        r"C:\Program Files (x86)\WinRAR\UnRAR.exe",
    ] {
        let p = PathBuf::from(candidate);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn member_is_safe(name: &str) -> bool {
    if name.is_empty() || name.starts_with('-') || name.contains(':') {
        return false;
    }
    // Reject absolute paths and parent traversal on either separator style.
    // (The name is never used as an output path - this is defence in depth.)
    let normalized = name.replace('\\', "/");
    if normalized.starts_with('/') {
        return false;
    }
    !normalized.split('/').any(|segment| segment == "..")
}

fn run_capture(program: &Path, args: &[&str]) -> EngineResult<String> {
    let output = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| EngineError::message(format!("could not run {}: {e}", program.display())))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(EngineError::message(format!(
            "UnRAR failed ({}){}",
            output.status,
            if stderr.is_empty() { String::new() } else { format!(": {}", truncate(&stderr, 200)) }
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn truncate(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

/// Extracts the first XML member of a RAR archive to `work_dir/extracted.xml`
/// under a hard byte cap. Returns the extracted path.
pub fn extract_rar_xml(
    archive: &Path,
    unrar: &Path,
    work_dir: &Path,
    max_extract_bytes: u64,
    cancel: &AtomicBool,
) -> EngineResult<PathBuf> {
    let archive_str = archive.to_string_lossy().into_owned();
    let listing = run_capture(unrar, &["lb", &archive_str])?;
    let members: Vec<&str> = listing.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
    let member = members
        .iter()
        .find(|name| name.to_lowercase().ends_with(".xml"))
        .ok_or_else(|| {
            EngineError::validation(format!(
                "the RAR archive contains no XML member ({} entr{} found); the engine scans the first XML member",
                members.len(),
                if members.len() == 1 { "y" } else { "ies" }
            ))
        })?;
    if !member_is_safe(member) {
        return Err(EngineError::validation(format!("unsafe member name in archive: {member}")));
    }

    let dest = work_dir.join("extracted.xml");
    let mut child = Command::new(unrar)
        .args(["p", "-inul", &archive_str, member])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| EngineError::message(format!("could not run {}: {e}", unrar.display())))?;
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut sink = File::create(&dest)?;
    let mut written: u64 = 0;
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = std::fs::remove_file(&dest);
            return Err(EngineError::Cancelled);
        }
        match stdout.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                written += n as u64;
                if written > max_extract_bytes {
                    let _ = child.kill();
                    let _ = std::fs::remove_file(&dest);
                    return Err(EngineError::validation(format!(
                        "extracted XML exceeds the {} MB limit",
                        max_extract_bytes / (1024 * 1024)
                    )));
                }
                sink.write_all(&buffer[..n])?;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => {
                let _ = child.kill();
                let _ = std::fs::remove_file(&dest);
                return Err(EngineError::Io(e));
            }
        }
    }
    sink.flush()?;
    let status = child.wait()?;
    if !status.success() {
        let _ = std::fs::remove_file(&dest);
        return Err(EngineError::message(format!("UnRAR extraction failed ({status})")));
    }
    if written == 0 {
        let _ = std::fs::remove_file(&dest);
        return Err(EngineError::validation("the XML member in the archive is empty"));
    }
    Ok(dest)
}

pub fn open_for_scan(
    input_path: &Path,
    kind: InputKind,
    work_dir: &Path,
    configured_unrar: Option<&Path>,
    max_extract_bytes: u64,
    cancel: &Arc<AtomicBool>,
) -> EngineResult<OpenedInput> {
    match kind {
        InputKind::Xml => Ok(OpenedInput {
            reader: Box::new(File::open(input_path)?),
            extracted_path: None,
        }),
        InputKind::XmlGz => Ok(OpenedInput {
            reader: Box::new(GzDecoder::new(File::open(input_path)?)),
            extracted_path: None,
        }),
        InputKind::Rar => {
            let unrar = find_unrar(configured_unrar).ok_or_else(|| {
                EngineError::unsupported(
                    "RAR input needs the UnRAR executable, which was not found. Install WinRAR (or set NETACT_UNRAR_PATH), or upload the extracted .xml / .xml.gz instead.",
                )
            })?;
            let extracted = extract_rar_xml(input_path, &unrar, work_dir, max_extract_bytes, cancel)?;
            let file = File::open(&extracted)?;
            Ok(OpenedInput {
                reader: Box::new(file),
                extracted_path: Some(extracted),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn member_safety_rules() {
        assert!(member_is_safe("export.xml"));
        assert!(member_is_safe("folder/export.xml"));
        assert!(!member_is_safe("../evil.xml"));
        assert!(!member_is_safe(r"..\evil.xml"));
        assert!(!member_is_safe("/etc/passwd.xml"));
        assert!(!member_is_safe("-oevil.xml"));
        assert!(!member_is_safe("C:evil.xml"));
    }

    #[test]
    fn extension_kinds() {
        assert_eq!(InputKind::from_extension("a.XML"), Some(InputKind::Xml));
        assert_eq!(InputKind::from_extension("a.xml.gz"), Some(InputKind::XmlGz));
        assert_eq!(InputKind::from_extension("a.rar"), Some(InputKind::Rar));
        assert_eq!(InputKind::from_extension("a.zip"), None);
    }
}
