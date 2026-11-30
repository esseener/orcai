#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

mod acceptance;
mod agents;
mod config;
mod connectors;
mod handoff;
#[cfg(windows)]
mod launcher;
mod mcp;
mod memory;
mod omp_backup;
mod omp_zh;
mod roles;
mod route;
mod state;
mod ui_server;
mod workspace;
mod zed;

use serde_json::json;
use std::env;
use std::io::Read;
use std::path::PathBuf;
use std::process;

#[cfg(windows)]
fn attach_parent_console_if_cli() {
    const STD_OUTPUT_HANDLE: u32 = (-11i32) as u32;
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(n_std_handle: u32) -> isize;
        fn AttachConsole(process_id: u32) -> i32;
    }
    unsafe {
        // A double-clicked GUI build has no console. CLI invocations from a
        // terminal do, and MCP stdio already has redirected pipes.
        let handle = GetStdHandle(STD_OUTPUT_HANDLE);
        if handle == 0 || handle == -1 {
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}

#[cfg(not(windows))]
fn attach_parent_console_if_cli() {}

fn print_json(value: &serde_json::Value, compact: bool) {
    if compact {
        println!("{}", serde_json::to_string(value).unwrap_or_default());
    } else {
        println!("{}", serde_json::to_string_pretty(value).unwrap_or_default());
    }
}

fn print_help() {
    println!(
        r#"orzic-fusion v{} — 角色模型控制台 + MCP 服务（首个适配器：OMP）

用法：
  orzic-fusion.exe                启动桌面控制台（无参数，双击即可）
  orzic-fusion.exe --ui           启动控制台（--port <端口> --no-open）
  orzic-fusion.exe mcp            启动 MCP stdio 服务（供 OMP / Zed / Codex / 其他 Agent 调用）
  orzic-fusion.exe status         输出 OMP 角色、模型与 MCP 连接状态（JSON）
  orzic-fusion.exe route          每轮路由：从 stdin 读取用户消息，输出模式与模型
                                    --session <id> --cwd <仓库目录>
                                    --event refresh|plan-written|rework|reset
  orzic-fusion.exe install-omp    安装并登记 OMP 扩展（每轮路由 + 规划门禁）
  orzic-fusion.exe uninstall-omp  移除 OMP 扩展登记
  orzic-fusion.exe omp-backup    创建或更新 OMP 迁移备份 [绝对路径.omp-backup.json]
  orzic-fusion.exe omp-restore   合并恢复 OMP 迁移备份 [绝对路径.omp-backup.json]
  orzic-fusion.exe opencode-auth  登录 Fusion 专用 OpenCode 配置（可选 provider 参数）
  orzic-fusion.exe accept         手动验收：收集 diff，用 review 角色模型判定
                                    --cwd <工作区目录>
                                    --auto 仅在已开启自动验收的工作区运行
                                    --json 输出紧凑 JSON（供扩展调用）
  orzic-fusion.exe zed-sync       把 OMP 角色映射成 Zed agent profile（默认只查看）
                                    --preview 输出将要写入的 settings 差异
                                    --apply   写入 Zed settings.json（先备份，保留注释）
  orzic-fusion.exe zed-set        写一个 Zed 设置项（保留注释）
                                    --path lsp.rust-analyzer.binary.path --value <路径|JSON>
  orzic-fusion.exe lead           负责人根据执行反馈决定下一步：
                                    --cwd <工作区目录> --json；stdin 输入 {{"request":"...","report":"...","role":"plan|slow"}}
  orzic-fusion.exe handoff-read   读取项目接续快照（.omp/handoff.md）
                                    --cwd <工作区目录> --json 紧凑输出（供扩展调用）
  orzic-fusion.exe handoff-save   保存项目接续快照
                                    --cwd <工作区目录> --json；stdin 输入 {{"content":"…","expectedHash":"…"}}
  orzic-fusion.exe resolve        解析某个模式实际使用的角色与选择器
                                    --mode plan|execute|review|smol|slow|autosave --json
  orzic-fusion.exe connect        注册本 EXE 到目标平台：
                                    --target omp,opencode,codex,claude-desktop,cursor,windsurf,antigravity,gemini-cli,zed | all
                                    --custom <mcpServers JSON 路径> --label <名称>
                                    --off     断开而不是连接
  orzic-fusion.exe --help         显示本帮助"#,
        env!("CARGO_PKG_VERSION")
    );
}

fn resolve_target_ids(spec: &str) -> Vec<String> {
    if spec.eq_ignore_ascii_case("all") {
        return connectors::builtin_targets()
            .into_iter()
            .map(|target| target.id.to_string())
            .collect();
    }
    spec.split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect()
}

fn main() {
    #[cfg(windows)]
    if let Ok(executable) = env::current_exe() {
        // A shell can pass a bare `omp` in argv[0] even when it loads omp.exe.
        if executable.file_name().is_some_and(|name| name.eq_ignore_ascii_case("omp.exe")) {
            launcher::run(&executable);
        }
    }
    let args: Vec<String> = env::args().skip(1).collect();

    if args.is_empty() {
        if let Err(e) = ui_server::run_ui_server(0, true) {
            eprintln!("启动控制台失败：{e}");
            process::exit(1);
        }
        return;
    }

    match args[0].as_str() {
        "mcp" | "--mcp" | "--stdio" => {
            if let Err(e) = mcp::run_stdio_server() {
                eprintln!("MCP stdio 服务异常退出：{e}");
                process::exit(1);
            }
            return;
        }
        "--ui" | "ui" => {
            let mut port: u16 = 0;
            let mut open = true;
            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--port" if index + 1 < args.len() => {
                        port = args[index + 1].parse().unwrap_or(0);
                        index += 1;
                    }
                    "--no-open" => open = false,
                    _ => {}
                }
                index += 1;
            }
            if let Err(e) = ui_server::run_ui_server(port, open) {
                eprintln!("启动控制台失败：{e}");
                process::exit(1);
            }
            return;
        }
        _ => {}
    }

    attach_parent_console_if_cli();

    match args[0].as_str() {
        "-h" | "--help" | "help" => print_help(),
        "omp-backup" | "omp-restore" => {
            let result = if args.len() > 2 {
                Err("请只提供一个以 .omp-backup.json 结尾的绝对路径。".into())
            } else {
                let path = args.get(1).map(String::as_str);
                if args[0] == "omp-backup" { omp_backup::export(path) } else { omp_backup::restore(path) }
            };
            match result {
                Ok(value) => print_json(&value, false),
                Err(error) => { eprintln!("{error}"); process::exit(1); }
            }
        }
        "opencode-auth" => {
            let provider = args.get(1).map(String::as_str);
            if args.len() > 2 || provider.is_some_and(|value| value.starts_with('-')) {
                eprintln!("用法：orzic-fusion.exe opencode-auth [provider]");
                process::exit(1);
            }
            if let Err(error) = agents::opencode::login(provider) {
                eprintln!("{error}");
                process::exit(1);
            }
        }
        "status" => {
            let out = json!({
                "omp": agents::omp::read_status(),
                "models": agents::omp::list_models(false).unwrap_or_default(),
                "connectors": connectors::list_all(),
            });
            println!("{}", serde_json::to_string_pretty(&out).unwrap());
        }
        "mem-report" => {
            let mut buffer = String::new();
            let _ = std::io::stdin().read_to_string(&mut buffer);
            let result = serde_json::from_str::<serde_json::Value>(&buffer)
                .map_err(|e| format!("mem-report 需要 JSON：{e}"))
                .and_then(|value| memory::cli(&value));
            match result {
                Ok(value) => println!("{}", serde_json::to_string(&value).unwrap_or_default()),
                Err(err) => {
                    eprintln!("内存上报失败：{err}");
                    process::exit(1);
                }
            }
        }
        "route" => {
            let mut session = "default".to_string();
            let mut cwd = env::current_dir()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default();
            let mut event: Option<String> = None;
            let mut message: Option<String> = None;
            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--session" if index + 1 < args.len() => {
                        session = args[index + 1].clone();
                        index += 1;
                    }
                    "--cwd" if index + 1 < args.len() => {
                        cwd = args[index + 1].clone();
                        index += 1;
                    }
                    "--event" if index + 1 < args.len() => {
                        event = Some(args[index + 1].clone());
                        index += 1;
                    }
                    "--message" if index + 1 < args.len() => {
                        message = Some(args[index + 1].clone());
                        index += 1;
                    }
                    _ => {}
                }
                index += 1;
            }
            let message = match message {
                Some(value) => value,
                None => {
                    let mut buffer = String::new();
                    let _ = std::io::stdin().read_to_string(&mut buffer);
                    buffer
                }
            };
            match route::route(&message, &session, &cwd, event.as_deref()) {
                Ok(value) => {
                    println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default())
                }
                Err(err) => {
                    eprintln!("路由失败：{err}");
                    process::exit(1);
                }
            }
        }
        "install-omp" => match route::install_extension() {
            Ok(value) => println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default()),
            Err(err) => {
                eprintln!("安装 OMP 扩展失败：{err}");
                process::exit(1);
            }
        },
        "uninstall-omp" => match route::uninstall_extension() {
            Ok(value) => println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default()),
            Err(err) => {
                eprintln!("移除 OMP 扩展失败：{err}");
                process::exit(1);
            }
        },
        "lead" => {
            let mut cwd = env::current_dir()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default();
            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--cwd" if index + 1 < args.len() => {
                        cwd = args[index + 1].clone();
                        index += 1;
                    }
                    "--json" => {}
                    other => {
                        eprintln!("负责人参数无效：{other}");
                        process::exit(1);
                    }
                }
                index += 1;
            }
            let mut input = String::new();
            if let Err(err) = std::io::stdin().read_to_string(&mut input) {
                eprintln!("读取执行报告失败：{err}");
                process::exit(1);
            }
            match acceptance::lead(&cwd, &input) {
                Ok(value) => println!("{}", value),
                Err(err) => {
                    eprintln!("负责人决策失败：{err}");
                    process::exit(1);
                }
            }
        }
        "accept" => {
            let mut cwd = env::current_dir()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default();
            let mut auto = false;
            let mut compact = false;
            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--cwd" if index + 1 < args.len() => {
                        cwd = args[index + 1].clone();
                        index += 1;
                    }
                    "--auto" => auto = true,
                    "--json" => compact = true,
                    _ => {}
                }
                index += 1;
            }
            let result = if auto {
                acceptance::run_auto(&cwd)
            } else {
                acceptance::run(&cwd)
            };
            match result {
                Ok(value) => {
                    if compact {
                        println!("{}", serde_json::to_string(&value).unwrap_or_default());
                    } else {
                        println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default());
                    }
                }
                Err(err) => {
                    eprintln!("验收失败：{err}");
                    process::exit(1);
                }
            }
        }
        "handoff-read" => {
            let mut cwd = env::current_dir()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default();
            let mut compact = false;
            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--cwd" if index + 1 < args.len() => {
                        cwd = args[index + 1].clone();
                        index += 1;
                    }
                    "--json" => compact = true,
                    other => {
                        eprintln!("handoff-read 参数无效：{other}");
                        process::exit(1);
                    }
                }
                index += 1;
            }
            match handoff::read(&cwd) {
                Ok(value) => print_json(&value, compact),
                Err(err) => {
                    eprintln!("读取接续快照失败：{err}");
                    process::exit(1);
                }
            }
        }
        "handoff-save" => {
            let mut cwd = env::current_dir()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default();
            let mut compact = false;
            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--cwd" if index + 1 < args.len() => {
                        cwd = args[index + 1].clone();
                        index += 1;
                    }
                    "--json" => compact = true,
                    other => {
                        eprintln!("handoff-save 参数无效：{other}");
                        process::exit(1);
                    }
                }
                index += 1;
            }
            let mut input = String::new();
            if let Err(err) = std::io::stdin().read_to_string(&mut input) {
                eprintln!("读取保存参数失败：{err}");
                process::exit(1);
            }
            let payload: serde_json::Value = match serde_json::from_str(&input) {
                Ok(value) => value,
                Err(err) => {
                    eprintln!("handoff-save 需要 JSON {{\"content\":…,\"expectedHash\":…}}：{err}");
                    process::exit(1);
                }
            };
            let Some(content) = payload.get("content").and_then(|v| v.as_str()) else {
                eprintln!("缺少 content");
                process::exit(1);
            };
            let expected = payload.get("expectedHash").and_then(|v| v.as_str());
            match handoff::save(&cwd, content, expected) {
                Ok(value) => print_json(&value, compact),
                Err(err) => {
                    eprintln!("保存接续快照失败：{err}");
                    process::exit(1);
                }
            }
        }
        "resolve" => {
            let mut mode = "execute".to_string();
            let mut compact = false;
            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--mode" if index + 1 < args.len() => {
                        mode = args[index + 1].clone();
                        index += 1;
                    }
                    "--json" => compact = true,
                    other => {
                        eprintln!("resolve 参数无效：{other}");
                        process::exit(1);
                    }
                }
                index += 1;
            }
            let value = agents::omp::resolve_mode(&mode);
            if value.get("error").is_some() {
                eprintln!(
                    "解析角色失败：{}",
                    value["error"].as_str().unwrap_or("未知模式")
                );
                process::exit(1);
            }
            print_json(&value, compact);
        }
        "connect" => {
            let mut targets: Vec<String> = Vec::new();
            let mut custom_path: Option<String> = None;
            let mut custom_label: Option<String> = None;
            let mut enable = true;

            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--target" if index + 1 < args.len() => {
                        targets.extend(resolve_target_ids(&args[index + 1]));
                        index += 1;
                    }
                    "--custom" if index + 1 < args.len() => {
                        custom_path = Some(args[index + 1].clone());
                        index += 1;
                    }
                    "--label" if index + 1 < args.len() => {
                        custom_label = Some(args[index + 1].clone());
                        index += 1;
                    }
                    "--off" | "--disable" => enable = false,
                    _ => {}
                }
                index += 1;
            }

            if targets.is_empty() && custom_path.is_none() {
                eprintln!("请指定 --target <id|all> 或 --custom <path>");
                process::exit(1);
            }

            for id in &targets {
                match connectors::connect_target_by_id(id, enable) {
                    Ok(_) => println!(
                        "  [{}] {}: {}",
                        if enable { "已连接" } else { "已断开" },
                        id,
                        connectors::current_exe_string()
                    ),
                    Err(e) => {
                        eprintln!("  [失败] {id}: {e}");
                        process::exit(1);
                    }
                }
            }

            if let Some(path) = custom_path {
                let path_buf = PathBuf::from(&path);
                let result = connectors::connect_to_path(
                    &path_buf,
                    connectors::SERVER_NAME,
                    &connectors::current_exe_string(),
                    enable,
                );
                match result {
                    Ok(_) => {
                        if enable {
                            let label = custom_label.as_deref().unwrap_or(&path);
                            let slug: String = label
                                .chars()
                                .filter(|c| c.is_ascii_alphanumeric())
                                .collect::<String>()
                                .to_lowercase();
                            let _ = connectors::save_custom_target(connectors::CustomTarget {
                                id: if slug.is_empty() {
                                    format!("custom-{}", path.len())
                                } else {
                                    format!("custom-{slug}")
                                },
                                label: label.to_string(),
                                config_path: path.clone(),
                                server_name: connectors::SERVER_NAME.to_string(),
                            });
                        }
                        println!(
                            "  [{}] custom -> {}",
                            if enable { "已连接" } else { "已断开" },
                            path
                        );
                    }
                    Err(e) => {
                        eprintln!("  [失败] custom: {e}");
                        process::exit(1);
                    }
                }
            }
        }
        "zed-set" => {
            let mut key: Option<String> = None;
            let mut value: Option<String> = None;
            let mut index = 1;
            while index < args.len() {
                match args[index].as_str() {
                    "--path" if index + 1 < args.len() => {
                        key = Some(args[index + 1].clone());
                        index += 1;
                    }
                    "--value" if index + 1 < args.len() => {
                        value = Some(args[index + 1].clone());
                        index += 1;
                    }
                    _ => {}
                }
                index += 1;
            }
            let result = match (key, value) {
                (Some(key), Some(value)) => zed::set_value(&key, &value),
                _ => Err("需要 --path <a.b.c> 与 --value <值或 JSON>".to_string()),
            };
            match result {
                Ok(value) => {
                    println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default())
                }
                Err(err) => {
                    eprintln!("写入 Zed 设置失败：{err}");
                    process::exit(1);
                }
            }
        }
        "zed-sync" => {
            let mut mode = "status";
            for arg in &args[1..] {
                match arg.as_str() {
                    "--preview" => mode = "preview",
                    "--apply" => mode = "apply",
                    _ => {}
                }
            }
            let exe = connectors::current_exe_string();
            let result: Result<serde_json::Value, String> = match mode {
                "preview" => zed::preview(&exe),
                "apply" => zed::apply(&exe),
                _ => Ok(zed::status()),
            };
            match result {
                Ok(value) => {
                    println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default())
                }
                Err(err) => {
                    eprintln!("Zed 同步失败：{err}");
                    process::exit(1);
                }
            }
        }
        other => {
            eprintln!("未知命令：{other}");
            print_help();
            process::exit(1);
        }
    }
}
