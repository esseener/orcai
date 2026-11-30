//! OMP Chinese localization patch, served by the console.
//!
//! The console embeds the same patch script and settings data as the CLI.
//! It resolves the same entry as the Fusion launcher and targets the Bun
//! bundle that entry loads. Standalone builds, `BUN_INSTALL` disagreements
//! and missing entries are reported instead of writing.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

/// One operation at a time per process; the script also locks the bundle file.
static LOCK: Mutex<()> = Mutex::new(());

const SCRIPT: &str = include_str!("../tools/patch-omp-advisor-zh.mjs");
const SETTINGS_ZH: &str = include_str!("../tools/omp-zh-settings.json");

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

/// The OMP entry a terminal would start. Delegates to the launcher so the
/// console and `omp` agree on `ORZIC_OMP_EXE`, the installed shim and PATH.
/// `ORZIC_OMP_BIN` is deliberately not consulted: the launcher ignores it, so
/// honouring it here could patch an install that `omp` never loads.
#[cfg(windows)]
fn resolve_entry() -> Result<PathBuf, String> {
    let current =
        std::env::current_exe().map_err(|error| format!("无法定位当前程序：{error}"))?;
    crate::launcher::resolve_omp(&current)
}

#[cfg(not(windows))]
fn resolve_entry() -> Result<PathBuf, String> {
    Err("顾问卡片汉化只支持 Windows 上的 Bun 安装".into())
}

/// Mirrors `agents::omp::bun_cli`: a Bun shim is `omp.exe` beside `bun.exe`
/// with the CLI at `../install/global/.../dist/cli.js`. Anything else is a
/// standalone build with the bundle sealed inside the executable.
fn bun_bundle(entry: &Path) -> Option<(PathBuf, PathBuf)> {
    let name = entry.file_name()?.to_string_lossy();
    if !name.eq_ignore_ascii_case("omp.exe") {
        return None;
    }
    let dir = entry.parent()?;
    let bun = dir.join("bun.exe");
    if !bun.is_file() {
        return None;
    }
    let cli = dir
        .join("..")
        .join("install")
        .join("global")
        .join("node_modules")
        .join("@oh-my-pi")
        .join("pi-coding-agent")
        .join("dist")
        .join("cli.js");
    if !cli.is_file() {
        return None;
    }
    Some((bun, cli))
}

fn normalize(path: &Path) -> PathBuf {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = canonical.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => canonical,
    }
}
fn same_path(left: &Path, right: &Path) -> bool {
    let left = normalize(left).to_string_lossy().to_lowercase();
    let right = normalize(right).to_string_lossy().to_lowercase();
    left == right
}

/// Fail when `BUN_INSTALL` names a different install than the one the entry
/// actually loads, so the console never patches a file OMP will not run.
fn check_bun_install(cli: &Path) -> Result<(), String> {
    let Some(configured) = env_path("BUN_INSTALL") else {
        return Ok(());
    };
    let loaded_root = cli
        .parent() // dist
        .and_then(Path::parent) // pi-coding-agent
        .and_then(Path::parent) // @oh-my-pi
        .and_then(Path::parent) // node_modules
        .and_then(Path::parent) // global
        .and_then(Path::parent) // install
        .and_then(Path::parent) // <root>
        .ok_or_else(|| format!("无法从 {} 推导 Bun 安装根目录", cli.display()))?;
    let loaded_root = normalize(&loaded_root);
    if !same_path(&loaded_root, &configured) {
        return Err(format!(
            "BUN_INSTALL={} 与实际加载的 Bun 安装 {} 不一致，未写入任何内容。",
            configured.display(),
            loaded_root.display()
        ));
    }
    Ok(())
}

struct Target {
    entry: PathBuf,
    bun: PathBuf,
    cli: PathBuf,
}

fn resolve_target() -> Result<Target, (String, String)> {
    let entry = resolve_entry().map_err(|message| ("entry".to_string(), message))?;
    let Some((bun, cli)) = bun_bundle(&entry) else {
        return Err((
            "standalone".to_string(),
            format!(
                "omp 入口 {} 不是 Bun 安装（没有同目录 bun.exe 或 dist/cli.js），bundle 内嵌在可执行文件里，无法单独修改。请改回 Bun 入口或重装 OMP。",
                entry.display()
            ),
        ));
    };
    check_bun_install(&cli).map_err(|message| ("bun-install".to_string(), message))?;
    Ok(Target {
        entry: normalize(&entry),
        bun: normalize(&bun),
        cli: normalize(&cli),
    })
}

fn write_script() -> Result<PathBuf, (String, String)> {
    let path = std::env::temp_dir().join(format!(
        "orzic-omp-zh-{}-{}.mjs",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_millis())
            .unwrap_or(0)
    ));
    let (shebang, body) = SCRIPT.split_once('\n').expect("embedded patch has a shebang");
    let script = format!("{shebang}\nconst EMBEDDED_SETTINGS_ZH = {SETTINGS_ZH};\n{body}");
    std::fs::write(&path, script)
        .map_err(|error| ("script".to_string(), format!("无法写入临时补丁脚本：{error}")))?;
    Ok(path)
}

fn execute(mode: &str) -> Result<Value, (String, String)> {
    let target = resolve_target()?;
    let script = write_script()?;
    let mut command = Command::new(&target.bun);
    command
        .arg(&script)
        .arg("--bundle")
        .arg(&target.cli)
        .arg(mode)
        .arg("--json")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command.output();
    let _ = std::fs::remove_file(&script);
    let output = output.map_err(|error| {
        (
            "bun".to_string(),
            format!("无法运行 {}：{error}", target.bun.display()),
        )
    })?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let parsed = stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<Value>(line.trim()).ok());
    let mut value = parsed.ok_or_else(|| {
        (
            "output".to_string(),
            format!("补丁脚本没有返回 JSON：{}", stderr.trim()),
        )
    })?;
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "entry".into(),
            Value::String(target.entry.to_string_lossy().to_string()),
        );
        object.insert(
            "bun".into(),
            Value::String(target.bun.to_string_lossy().to_string()),
        );
    }
    Ok(value)
}

/// Apply the OMP interface localization patch. `restore`
/// stays on the CLI so the console can never undo a user's patch through a
/// request body.
pub fn apply() -> Value {
    run_script("--apply", "apply")
}

/// Read-only state for the console: which rules are applied or drifted.
pub fn status() -> Value {
    run_script("--check", "check")
}

fn run_script(mode: &str, action: &str) -> Value {
    let guard = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let result = match execute(mode) {
        Ok(value) => value,
        Err((code, message)) => json!({
            "ok": false,
            "code": code,
            "action": action,
            "message": message,
        }),
    };
    drop(guard);
    result
}
