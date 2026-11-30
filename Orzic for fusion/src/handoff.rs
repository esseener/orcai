//! Portable project handoff: one Markdown snapshot in the repository so a
//! fresh session, or another machine, can pick the work up.
//!
//! The snapshot lives at `.omp/handoff.md` and is wired into `AGENTS.md` with
//! an `@.omp/handoff.md` import, which OMP (and other agents that read
//! `AGENTS.md`) expand automatically on every session start. Nothing here
//! touches the user-level agent directory, so the snapshot travels with git.

use crate::{config, workspace as paths};
use serde_json::{json, Value};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Repository-relative location of the snapshot.
pub const HANDOFF_REL: &str = ".omp/handoff.md";
/// Upper bound on one snapshot; large enough for a real handoff, small enough
/// that a runaway model cannot dump a transcript into the repository.
const MAX_BYTES: usize = 64 * 1024;
const IMPORT_LINE: &str = "@.omp/handoff.md";
const LOCK_NAME: &str = "fusion-handoff.lock";
const MARKER_START: &str = "<!-- orzic-fusion:handoff -->";
const MARKER_END: &str = "<!-- /orzic-fusion:handoff -->";

fn workspace(cwd: &str) -> Result<PathBuf, String> {
    let raw = cwd.trim();
    let path = if raw.is_empty() {
        std::env::current_dir().map_err(|e| format!("无法确定当前目录: {e}"))?
    } else {
        PathBuf::from(raw)
    };
    let root = fs::canonicalize(&path)
        .map_err(|e| format!("工作区不存在或不可访问 ({}): {e}", path.display()))?;
    if !root.is_dir() {
        return Err(format!("工作区不是目录：{}", root.display()));
    }
    Ok(root)
}

fn handoff_path(root: &Path) -> PathBuf {
    root.join(".omp").join("handoff.md")
}

fn agents_path(root: &Path) -> PathBuf {
    root.join("AGENTS.md")
}

/// Windows canonicalization returns a `\\?\` verbatim prefix; hide it from
/// tool output while keeping the path absolute.
fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

/// FNV-1a over the exact bytes. Only used to detect concurrent edits, so a
/// stable, dependency-free hash is enough.
fn hash_bytes(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn current_bytes(root: &Path) -> Vec<u8> {
    fs::read(handoff_path(root)).unwrap_or_default()
}

fn updated_at_ms(root: &Path) -> Option<u64> {
    fs::metadata(handoff_path(root))
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

fn agents_wired(root: &Path) -> bool {
    fs::read_to_string(agents_path(root))
        .map(|text| text.contains(IMPORT_LINE))
        .unwrap_or(false)
}

/// Add the import to `AGENTS.md` without disturbing existing instructions.
/// Existing files get a marked block appended; a missing file gets a minimal
/// one so the snapshot is loaded on the next session.
fn wire_agents(root: &Path) -> Result<bool, String> {
    if agents_wired(root) {
        return Ok(false);
    }
    let path = agents_path(root);
    let existing = fs::read_to_string(&path).unwrap_or_default();
    let block = format!(
        "{MARKER_START}\n<!-- 阶段工作完成后，用 fusion_handoff_save 更新此快照；会话开始时会自动加载。 -->\n{IMPORT_LINE}\n{MARKER_END}\n"
    );
    let next = if existing.trim().is_empty() {
        format!("# AGENTS.md\n\n{block}")
    } else {
        let mut text = existing;
        if !text.ends_with('\n') {
            text.push('\n');
        }
        text.push('\n');
        text.push_str(&block);
        text
    };
    config::write_text_atomic(&path, &next, None)?;
    Ok(true)
}

pub fn read(cwd: &str) -> Result<Value, String> {
    let root = workspace(cwd)?;
    let directory = root.join(".omp");
    if let Some(file) = open_read_lock(&directory)? {
        return read_locked(&root, file);
    }
    let snapshot = read_snapshot(&root);
    // A first save may have created the lock while we read a legacy snapshot.
    // Once the lock exists, read again under it to cover the full save.
    match open_read_lock(&directory)? {
        Some(file) => read_locked(&root, file),
        None => snapshot,
    }
}

fn read_snapshot(root: &Path) -> Result<Value, String> {
    let path = handoff_path(root);
    let exists = path.is_file();
    let content = if exists {
        fs::read(&path)
            .map_err(|e| format!("读取 {} 失败: {e}", path.display()))?
    } else {
        Vec::new()
    };
    let text = String::from_utf8(content).unwrap_or_default();
    Ok(json!({
        "exists": exists,
        "path": HANDOFF_REL,
        "absolutePath": display_path(&path),
        "content": text,
        "hash": hash_bytes(text.as_bytes()),
        "updatedAt": updated_at_ms(root),
        "agentsWired": agents_wired(root),
        "bytes": text.len(),
    }))
}

fn open_read_lock(directory: &Path) -> Result<Option<fs::File>, String> {
    if !paths::check_directory(directory)? {
        return Ok(None);
    }
    let path = directory.join(LOCK_NAME);
    paths::check_file(&path)?;
    match fs::File::open(&path) {
        Ok(file) => Ok(Some(file)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("无法打开接续快照读锁 {}: {error}", path.display())),
    }
}

fn read_locked(root: &Path, file: fs::File) -> Result<Value, String> {
    file.lock_shared()
        .map_err(|e| format!("等待接续快照读锁失败: {e}"))?;
    read_snapshot(root)
}

/// The CLI and MCP share one workspace lock across temporary directories.
/// The OS releases the lock when a process exits or crashes.
fn with_write_lock<T>(root: &Path, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let directory = paths::ensure_directory(root, Path::new(".omp"))?;
    let path = directory.join(LOCK_NAME);
    paths::check_file(&path)?;
    let file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&path)
        .map_err(|e| format!("无法打开接续快照写锁 {}: {e}", path.display()))?;
    file.lock()
        .map_err(|e| format!("等待接续快照写锁失败: {e}"))?;
    let out = f();
    let _ = file.unlock();
    out
}

pub fn save(cwd: &str, content: &str, expected_hash: Option<&str>) -> Result<Value, String> {
    let root = workspace(cwd)?;
    let content = content.trim_end();
    if content.trim().is_empty() {
        return Err("接续快照内容为空，未写入".into());
    }
    if content.len() > MAX_BYTES {
        return Err(format!(
            "接续快照超过 {} KiB，未写入",
            MAX_BYTES / 1024
        ));
    }
    // The hash check and the write must share one critical section, otherwise
    // two writers that read the same hash both pass and the second silently
    // overwrites the first.
    with_write_lock(&root, || save_locked(&root, content, expected_hash))
}

fn save_locked(root: &Path, content: &str, expected_hash: Option<&str>) -> Result<Value, String> {
    crate::workspace::check_file(&handoff_path(root))?;
    crate::workspace::check_file(&agents_path(root))?;
    let path = handoff_path(root);
    let before = current_bytes(root);
    let before_hash = hash_bytes(&before);
    if let Some(expected) = expected_hash.map(str::trim).filter(|h| !h.is_empty()) {
        if expected != before_hash {
            return Err(format!(
                "接续快照已被其他会话修改（当前 {before_hash}，期望 {expected}），未覆盖；请先 fusion_handoff_read 再合并"
            ));
        }
    }
    let text = format!("{content}\n");
    config::write_text_atomic(&path, &text, None)?;
    let wired = wire_agents(root)?;
    Ok(json!({
        "ok": true,
        "path": HANDOFF_REL,
        "absolutePath": display_path(&path),
        "hash": hash_bytes(text.as_bytes()),
        "bytes": text.len(),
        "agentsWired": true,
        "agentsChanged": wired,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static SEQ: AtomicU32 = AtomicU32::new(0);

    fn temp_workspace() -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "orzic-handoff-test-{}-{n}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn cwd(dir: &Path) -> String {
        dir.to_string_lossy().to_string()
    }

    #[test]
    fn reading_from_new_workspace_creates_no_directory() {
        let dir = temp_workspace();
        let result = read(&cwd(&dir)).unwrap();
        assert_eq!(result["exists"], false);
        assert!(!dir.join(".omp").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reading_legacy_snapshot_creates_no_lock() {
        let dir = temp_workspace();
        let omp = dir.join(".omp");
        fs::create_dir(&omp).unwrap();
        fs::write(omp.join("handoff.md"), "旧版快照\n").unwrap();
        let result = read(&cwd(&dir)).unwrap();
        assert_eq!(result["content"], "旧版快照\n");
        assert!(!omp.join(LOCK_NAME).exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn save_creates_snapshot_and_wires_agents() {
        let dir = temp_workspace();
        let saved = save(&cwd(&dir), "# 目标\n- 未完成：B", None).unwrap();
        assert!(saved["ok"].as_bool().unwrap());
        let text = fs::read_to_string(dir.join(".omp/handoff.md")).unwrap();
        assert!(text.contains("未完成：B"));
        let agents = fs::read_to_string(dir.join("AGENTS.md")).unwrap();
        assert!(agents.contains(IMPORT_LINE));
        let read_back = read(&cwd(&dir)).unwrap();
        assert!(read_back["exists"].as_bool().unwrap());
        assert!(read_back["agentsWired"].as_bool().unwrap());
        assert_eq!(read_back["hash"], saved["hash"]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn existing_agents_is_appended_not_replaced() {
        let dir = temp_workspace();
        let agents = dir.join("AGENTS.md");
        fs::write(&agents, "# 团队规则\n- 用中文\n").unwrap();
        save(&cwd(&dir), "快照", None).unwrap();
        let text = fs::read_to_string(&agents).unwrap();
        assert!(text.starts_with("# 团队规则"));
        assert_eq!(text.matches(IMPORT_LINE).count(), 1);
        // A second save must not duplicate the import.
        save(&cwd(&dir), "快照 2", None).unwrap();
        let text = fs::read_to_string(&agents).unwrap();
        assert_eq!(text.matches(IMPORT_LINE).count(), 1);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn stale_hash_is_rejected() {
        let dir = temp_workspace();
        let first = save(&cwd(&dir), "第一版", None).unwrap();
        let stale = first["hash"].as_str().unwrap().to_string();
        save(&cwd(&dir), "第二版", None).unwrap();
        let err = save(&cwd(&dir), "第三版", Some(&stale)).unwrap_err();
        assert!(err.contains("已被其他会话修改"));
        assert!(fs::read_to_string(dir.join(".omp/handoff.md"))
            .unwrap()
            .contains("第二版"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn concurrent_saves_with_same_hash_let_one_win() {
        let dir = temp_workspace();
        let root = cwd(&dir);
        let first = save(&root, "第一版", None).unwrap();
        let stale = first["hash"].as_str().unwrap().to_string();
        let mut handles = Vec::new();
        for i in 0..8 {
            let root = root.clone();
            let stale = stale.clone();
            handles.push(std::thread::spawn(move || {
                let body = format!("并发 {i}");
                let result = save(&root, &body, Some(&stale));
                (body, result)
            }));
        }
        let mut winners = Vec::new();
        let mut losers = 0;
        for handle in handles {
            let (body, result) = handle.join().unwrap();
            match result {
                Ok(value) => winners.push((body, value)),
                Err(err) => {
                    assert!(err.contains("已被其他会话修改"), "{err}");
                    losers += 1;
                }
            }
        }
        assert_eq!(winners.len(), 1, "only one writer may win the same hash");
        assert_eq!(losers, 7);
        let text = fs::read_to_string(dir.join(".omp/handoff.md")).unwrap();
        assert_eq!(text.trim_end(), winners[0].0);
        let read_back = read(&root).unwrap();
        assert_eq!(read_back["hash"], winners[0].1["hash"]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn concurrent_first_writes_leave_one_intact_snapshot() {
        let dir = temp_workspace();
        let root = cwd(&dir);
        let handles: Vec<_> = (0..6)
            .map(|i| {
                let root = root.clone();
                std::thread::spawn(move || {
                    let body = format!("首写 {i}");
                    assert!(save(&root, &body, None).is_ok());
                    body
                })
            })
            .collect();
        let bodies: Vec<String> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let text = fs::read_to_string(dir.join(".omp/handoff.md")).unwrap();
        let got = text.trim_end();
        assert!(
            bodies.iter().any(|body| body == got),
            "snapshot must be exactly one writer's text, got: {got}"
        );
        let agents = fs::read_to_string(dir.join("AGENTS.md")).unwrap();
        assert_eq!(agents.matches(IMPORT_LINE).count(), 1);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn reads_never_observe_a_half_written_snapshot() {
        let dir = temp_workspace();
        let root = cwd(&dir);
        save(&root, "起步", None).unwrap();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut writers = Vec::new();
        for i in 0..3 {
            let root = root.clone();
            writers.push(std::thread::spawn(move || {
                for n in 0..40 {
                    let body = format!("写手 {i} 第 {n} 版");
                    save(&root, &body, None).unwrap();
                }
            }));
        }
        let reader = {
            let root = root.clone();
            let stop = stop.clone();
            std::thread::spawn(move || {
                let mut seen = 0usize;
                while !stop.load(Ordering::Relaxed) {
                    let value = read(&root).unwrap();
                    assert!(
                        value["exists"].as_bool().unwrap(),
                        "snapshot vanished while a write was in flight"
                    );
                    let text = value["content"].as_str().unwrap();
                    assert!(
                        text.starts_with("写手") || text.starts_with("起步"),
                        "torn read: {text:?}"
                    );
                    assert_eq!(value["bytes"].as_u64().unwrap() as usize, text.len());
                    seen += 1;
                }
                seen
            })
        };
        for writer in writers {
            writer.join().unwrap();
        }
        stop.store(true, Ordering::Relaxed);
        assert!(reader.join().unwrap() > 0);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn empty_and_oversized_content_are_rejected() {
        let dir = temp_workspace();
        assert!(save(&cwd(&dir), "   ", None).is_err());
        let huge = "x".repeat(MAX_BYTES + 1);
        assert!(save(&cwd(&dir), &huge, None).is_err());
        assert!(!dir.join(".omp/handoff.md").exists());
        fs::remove_dir_all(&dir).ok();
    }
}
