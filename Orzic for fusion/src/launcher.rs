//! OMP launcher mode of the Fusion executable.
//!
//! Runs OMP in the same console and consumes the restart marker after `/gogo`.
//!
//! Arguments are forwarded verbatim from `GetCommandLineW`, so JSON values and
//! quoted paths reach omp unchanged — a `cmd`/PowerShell wrapper cannot promise
//! that.

use crate::{config, route, workspace};
use serde::Deserialize;
use std::ffi::OsString;
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

#[link(name = "kernel32")]
extern "system" {
    fn GetCommandLineW() -> *const u16;
    fn AttachConsole(process_id: u32) -> i32;
    fn SetConsoleCtrlHandler(
        handler: Option<unsafe extern "system" fn(u32) -> i32>,
        add: i32,
    ) -> i32;
}

/// Ctrl+C belongs to omp; the launcher only observes its exit code.
unsafe extern "system" fn ignore_ctrl_event(_kind: u32) -> i32 {
    1
}

const ATTACH_PARENT_PROCESS: u32 = u32::MAX;

#[derive(Deserialize)]
struct Marker {
    #[serde(default)]
    run: String,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    session: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    at: u64,
}

const MARKER_TTL_MS: u64 = 30 * 60 * 1000;
const FALLBACK_MESSAGE: &str = "接着上一个会话继续";

/// Small, always-on breadcrumb: the only place that knows whether a launch
/// ended with a marker and whether the relaunch was taken.
fn trace(temp: &Path, line: &str) {
    let path = temp.join("orzic-launcher.log");
    if std::fs::metadata(&path).map(|m| m.len() > 262_144).unwrap_or(false) {
        let _ = std::fs::remove_file(&path);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        use std::io::Write;
        let _ = writeln!(file, "{} {}", now_ms(), line);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn new_token() -> String {
    format!("{:x}{:x}", now_ms(), std::process::id())
}

/// The command line minus the program token, exactly as typed.
fn command_line_tail() -> OsString {
    let raw = unsafe { GetCommandLineW() };
    if raw.is_null() {
        return OsString::new();
    }
    let mut len = 0usize;
    unsafe {
        while *raw.add(len) != 0 {
            len += 1;
        }
    }
    let units = unsafe { std::slice::from_raw_parts(raw, len) };
    let text = String::from_utf16_lossy(units);
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0usize;
    while i < chars.len() && chars[i].is_whitespace() {
        i += 1;
    }
    if i < chars.len() && chars[i] == '"' {
        i += 1;
        while i < chars.len() && chars[i] != '"' {
            i += 1;
        }
        i += 1;
    } else {
        while i < chars.len() && !chars[i].is_whitespace() {
            i += 1;
        }
    }
    OsString::from(chars[i..].iter().collect::<String>().trim_start())
}

fn path_contains_launcher(dir: &Path) -> bool {
    dir.join("omp-launcher.exe").is_file()
}

pub(crate) fn resolve_omp(launcher: &Path) -> Result<PathBuf, String> {
    let launcher = std::fs::canonicalize(launcher).unwrap_or_else(|_| launcher.to_path_buf());
    let installed_shim = crate::route::omp_shim_dir()
        .and_then(|dir| std::fs::canonicalize(dir.join("omp.exe")).ok());
    let is_omp = |path: &Path| {
        if !path.is_file() {
            return false;
        }
        let canonical = std::fs::canonicalize(path).ok();
        let path = canonical.as_deref().unwrap_or(path).as_os_str();
        !path.eq_ignore_ascii_case(launcher.as_os_str())
            && !installed_shim.as_ref().is_some_and(|shim| path.eq_ignore_ascii_case(shim.as_os_str()))
    };
    if let Some(explicit) = std::env::var_os("ORZIC_OMP_EXE") {
        let path = PathBuf::from(explicit);
        if is_omp(&path) {
            return Ok(path);
        }
    }
    if let Some(home) = std::env::var_os("USERPROFILE") {
        let candidate = PathBuf::from(home).join(".bun").join("bin").join("omp.exe");
        if is_omp(&candidate) {
            return Ok(candidate);
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let candidate = PathBuf::from(local)
            .join("Microsoft")
            .join("WindowsApps")
            .join("omp.exe");
        if is_omp(&candidate) {
            return Ok(candidate);
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            if path_contains_launcher(&dir) {
                continue;
            }
            let candidate = dir.join("omp.exe");
            if is_omp(&candidate) {
                return Ok(candidate);
            }
        }
    }
    Err("omp.exe not found; set ORZIC_OMP_EXE to its full path".to_string())
}

fn read_marker(path: &Path) -> Option<Marker> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn same_dir(a: &str, b: &str) -> bool {
    let left = a.trim_end_matches(['\\', '/']);
    let right = b.trim_end_matches(['\\', '/']);
    left.eq_ignore_ascii_case(right)
}

struct WorkspaceLaunch {
    cwd: PathBuf,
    env: Vec<(&'static str, OsString)>,
    temp: PathBuf,
}

fn worktree(path: &Path) -> Option<&Path> {
    path.ancestors().find(|parent| parent.join(".git").exists())
}

fn launch_scope(cwd: &Path, omp: &Path) -> Result<Option<WorkspaceLaunch>, String> {
    match std::env::var("ORZIC_WORKSPACE_MODE").as_deref() {
        Err(std::env::VarError::NotPresent) | Ok("") => return Ok(None),
        Ok("local") => {}
        Ok("strict") => return Err("严格工作区模式尚无通过 OMP、Shell 和 MCP 验收的系统隔离后端，已拒绝启动。".into()),
        _ => return Err("ORZIC_WORKSPACE_MODE 只接受 local 或 strict。".into()),
    }

    let startup = workspace::canonical_directory(cwd)?;
    let root = if let Some(path) = config::path_override("ORZIC_WORKSPACE_ROOT") {
        if !path.is_absolute() {
            return Err("ORZIC_WORKSPACE_ROOT 必须是绝对路径。".into());
        }
        workspace::canonical_directory(&path)?
    } else {
        worktree(&startup).unwrap_or(&startup).to_path_buf()
    };
    if !startup.starts_with(&root) || worktree(&startup).is_some_and(|path| !root.starts_with(path)) {
        return Err("当前目录不在指定工作树内。".into());
    }

    let mut project = startup.clone();
    let mut profile = config::omp_profile_env();
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        let Some(text) = arg.to_str() else { continue };
        if text == "--" { break }
        let (flag, inline) = text.split_once('=').map_or((text, None), |(flag, value)| (flag, Some(value)));
        if matches!(flag, "--cwd" | "--profile" | "--session" | "--fork" | "--session-dir" | "--plugin-dir") {
            let value = inline.map(OsString::from).or_else(|| args.next())
                .ok_or_else(|| format!("{flag} 缺少参数。"))?;
            match flag {
                "--cwd" => project = workspace::canonical_directory(&startup.join(value))?,
                "--profile" => profile = Some(value.into_string().map_err(|_| "配置档名称无效。")?),
                "--session" | "--fork" => {
                    let text = value.to_string_lossy();
                    if text.contains(['/', '\\', ':']) || text.ends_with(".jsonl") {
                        let file = fs::canonicalize(startup.join(value))
                            .map_err(|error| format!("无法解析会话文件：{error}"))?;
                        let parent = workspace::canonical_directory(file.parent().unwrap_or(&file))?;
                        if !parent.starts_with(&root) {
                            return Err("工作区模式不直接打开外部会话文件。".into());
                        }
                    }
                }
                _ => return Err(format!("工作区模式为 {flag} 管理目录，请省略这个参数。")),
            }
        }
    }
    if !project.starts_with(&root) || worktree(&project) != worktree(&startup) {
        return Err("--cwd 指向了其他工作树。请在目标工作树中启动。".into());
    }
    let profile = config::omp_profile(profile.as_deref())?;
    let fusion = config::path_override("ORZIC_FUSION_EXE").or_else(|| {
        let receipt = config::read_json(&config::omp_agent_dir().join("orzic-fusion-install.json")).ok()?;
        Some(PathBuf::from(receipt.get("exe")?.as_str()?))
    }).filter(|path| path.is_absolute() && path.is_file())
        .ok_or_else(|| "找不到已安装的 Fusion EXE。请运行 install-omp 或设置 ORZIC_FUSION_EXE。".to_string())?;

    let state = workspace::ensure_directory(&root, Path::new(".orzic-runtime"))?;
    let prepare = |name: &str| workspace::ensure_directory(&state, Path::new(name));
    let write_managed = |path: &Path, content: &str| {
        workspace::check_file(path)?;
        if fs::read_to_string(path).as_deref().ok() != Some(content) {
            config::write_text_atomic(path, content, None)?;
        }
        Ok::<(), String>(())
    };
    write_managed(&state.join(".gitignore"), "*\n")?;
    workspace::ensure_directory(&project, Path::new(".omp"))?;
    workspace::check_file(&project.join(".omp/gogo-restart.json"))?;
    let home = prepare("home")?;
    let agent_rel = profile.map_or_else(|| "home/.omp/agent".into(), |name| format!("home/.omp/profiles/{name}/agent"));
    let agent = prepare(&agent_rel)?;
    let extensions = workspace::ensure_directory(&agent, Path::new("extensions"))?;
    write_managed(&extensions.join("fusion-loop.ts"), route::EXTENSION_SOURCE)?;
    let overlay = state.join("launcher.yml");
    write_managed(&overlay, "update:\n  auto: false\nworktree:\n  clone: false\n")?;
    let existing = std::env::var_os("PI_CONFIG_FILES").unwrap_or_default();
    let overlays = std::env::join_paths(std::env::split_paths(&existing)
        .filter(|path| !path.as_os_str().is_empty() && path != &overlay)
        .map(|path| std::borrow::Cow::Owned(path.into_os_string()))
        .chain(std::iter::once(std::borrow::Cow::Borrowed(overlay.as_os_str()))))
        .map_err(|_| "无法把工作区配置加入 PI_CONFIG_FILES。")?;

    let temp = prepare("tmp")?;
    workspace::check_file(&temp.join("orzic-launcher.log"))?;
    let env = vec![
        ("HOME", home.clone().into_os_string()),
        ("USERPROFILE", home.into_os_string()),
        ("LOCALAPPDATA", prepare("local-appdata")?.into_os_string()),
        ("APPDATA", prepare("appdata")?.into_os_string()),
        ("PI_CONFIG_DIR", ".omp".into()),
        ("PI_CONFIG_FILES", overlays),
        ("OMP_PROFILE", profile.unwrap_or_default().into()),
        ("PI_PROFILE", profile.unwrap_or_default().into()),
        ("PI_CODING_AGENT_DIR", agent.clone().into_os_string()),
        ("ORZIC_AGENT_DIR", agent.into_os_string()),
        ("ORZIC_FUSION_EXE", fusion.into_os_string()),
        ("ORZIC_OMP_BIN", omp.as_os_str().into()),
        ("ORZIC_OMP_EXE", omp.as_os_str().into()),
        ("OMP_DAEMON_DIR", prepare("daemon")?.into_os_string()),
        ("OMP_WORKTREE_DIR", prepare("worktrees")?.into_os_string()),
        ("PI_NATIVES_DIR", prepare("natives")?.into_os_string()),
        ("XDG_CACHE_HOME", prepare("cache")?.into_os_string()),
        ("BUN_INSTALL_CACHE_DIR", prepare("cache/bun-install")?.into_os_string()),
        ("CARGO_HOME", prepare("cargo")?.into_os_string()),
        ("CARGO_TARGET_DIR", prepare("build")?.into_os_string()),
        ("RUSTUP_HOME", config::path_override("RUSTUP_HOME").unwrap_or_else(|| config::home_dir().join(".rustup")).into_os_string()),
        ("RUSTUP_AUTO_INSTALL", "0".into()),
        ("TEMP", temp.clone().into_os_string()),
        ("TMP", temp.clone().into_os_string()),
        ("TMPDIR", temp.clone().into_os_string()),
    ];
    Ok(Some(WorkspaceLaunch { cwd: project, env, temp }))
}

pub fn run(launcher: &Path) -> ! {
    unsafe {
        // The shared executable uses the Windows subsystem. A terminal shell
        // gives its launcher a parent console that Rust must explicitly attach.
        AttachConsole(ATTACH_PARENT_PROCESS);
        SetConsoleCtrlHandler(Some(ignore_ctrl_event), 1);
    }
    let omp = match resolve_omp(launcher) {
        Ok(path) => path,
        Err(message) => {
            eprintln!("Orzic Fusion: {message}");
            std::process::exit(127);
        }
    };
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let scope = match launch_scope(&cwd, &omp) {
        Ok(scope) => scope,
        Err(error) => {
            eprintln!("Orzic Fusion：{error}");
            std::process::exit(126);
        }
    };
    let effective_cwd = scope.as_ref().map_or(cwd.as_path(), |scope| scope.cwd.as_path());
    let default_temp = std::env::temp_dir();
    let temp = scope.as_ref().map_or(default_temp.as_path(), |scope| scope.temp.as_path());
    let cwd_text = effective_cwd.to_string_lossy();
    let marker = effective_cwd.join(".omp").join("gogo-restart.json");
    let mut tail = command_line_tail();
    let mut leader_from: Option<String> = None;
    let mut restarting = false;

    loop {
        let token = new_token();
        // Bun's installed shim may open a separate console when spawned from a
        // pseudoterminal. Start the same installed CLI directly in this console.
        let mut command = match crate::agents::omp::bun_cli(&omp.to_string_lossy()) {
            Some((bun, cli)) => {
                let mut command = Command::new(bun);
                command.arg(cli);
                command
            }
            None => Command::new(&omp),
        };
        if let Some(scope) = &scope {
            command.envs(scope.env.iter().map(|(key, value)| (*key, value)));
            command.env_remove("PI_CODING_AGENT_SESSION_DIR");
            command.env_remove("OMP_DAEMON_TCP");
            if restarting {
                command.current_dir(&scope.cwd);
            }
        }
        command.env_remove("ORZIC_LEADER_FROM");
        if let Some(session) = &leader_from {
            command.env("ORZIC_LEADER_FROM", session);
        }
        if !tail.is_empty() {
            command.raw_arg(&tail);
        }
        trace(temp, &format!("start omp={} cwd={}", omp.display(), cwd_text));
        let status = command
            .env("ORZIC_OMP_RUN", &token)
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .status();
        let code = match status {
            Ok(status) => status.code().unwrap_or(1),
            Err(error) => {
                eprintln!("Orzic Fusion: cannot start {}: {error}", omp.display());
                std::process::exit(127);
            }
        };
        let Some(request) = read_marker(&marker) else {
            trace(temp, &format!("exit code={code} no-marker"));
            std::process::exit(code);
        };
        let owned = !request.run.is_empty() && request.run == token;
        let fresh = request.at <= now_ms() && now_ms() - request.at < MARKER_TTL_MS;
        trace(temp, &format!("marker owned={owned} fresh={fresh} cwd={}", request.cwd));
        if !owned || !fresh || !same_dir(&request.cwd, &cwd_text) {
            std::process::exit(code);
        }
        if let Err(error) = std::fs::remove_file(&marker) {
            eprintln!("Orzic Fusion: cannot consume {}: {error}", marker.display());
            std::process::exit(code);
        }
        trace(temp, "relaunch");
        restarting = true;
        leader_from = if request.session.is_empty() { None } else { Some(request.session) };
        tail = if request.message.trim().is_empty() {
            OsString::from(FALLBACK_MESSAGE)
        } else {
            OsString::from(request.message)
        };
    }
}
