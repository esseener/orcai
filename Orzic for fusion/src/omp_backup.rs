use crate::{agents::omp, config};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const VERSION: u32 = 1;
const MAX_BYTES: u64 = 2 * 1024 * 1024;
const BACKUP_SUFFIX: &str = ".omp-backup.json";
const SETTINGS: &[&str] = &[
    "promptProfile",
    "defaultThinkingLevel",
    "modelRoleStorage",
    "modelRoles",
    "symbolPreset",
    "colorBlindMode",
    "showHardwareCursor",
    "hideThinkingBlock",
    "steeringMode",
    "followUpMode",
    "theme.dark",
    "theme.light",
    "composer.shape",
    "composer.tokenRate",
    "update.auto",
    "update.channel",
    "startup.checkUpdate",
    "startup.quiet",
    "startup.changelogMode",
    "autoResume",
    "plan.enabled",
    "advisor.enabled",
    "task.prewalk",
    "task.showResolvedModelBadge",
    "magicKeywords.enabled",
    "magicKeywords.ultrathink",
    "magicKeywords.chillax",
    "magicKeywords.orchestrate",
    "tools.xdevForceMount",
    "magicKeywords.workflowz",
    "magicKeywords.jevify",
    "extensionRenderers.transcriptPresenters",
    "statusLine.compactThinkingLevel",
    "statusLine.leftSegments",
    "statusLine.rightSegments",
    "statusLine.segmentOptions",
    "statusLine.preset",
    "statusLine.separator",
    "statusLine.transparent",
    "display.showTokenUsage",
    "display.shimmer",
    "display.subagentLivePreview",
    "display.toolActivity",
    "tui.screen",
    "tui.maxInlineImages",
    "tui.maxInlineImageRows",
    "tui.maxInlineImageColumns",
    "tui.mouse",
    "tui.vimMode",
    "goal.continuationModes",
    "autolearn.enabled",
];
const MODEL_FIELDS: &[&str] = &[
    "id",
    "name",
    "api",
    "kind",
    "input",
    "reasoning",
    "contextWindow",
    "maxTokens",
    "cost",
    "thinking",
];

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Backup {
    schema_version: u32,
    saved_at_ms: u64,
    settings: BTreeMap<String, Value>,
    providers: Map<String, Value>,
    themes: BTreeMap<String, Value>,
}

fn stamp() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

fn agent_dir() -> Result<PathBuf, String> {
    let override_path = |key| {
        std::env::var_os(key)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    let root = override_path("PI_CONFIG_DIR").map_or_else(
        || config::home_dir().join(".omp"),
        |path| config::home_dir().join(path),
    );
    let profile = std::env::var("OMP_PROFILE")
        .or_else(|_| std::env::var("PI_PROFILE"))
        .unwrap_or_default();
    let omp_dir = if profile.trim().is_empty() {
        override_path("PI_CODING_AGENT_DIR").unwrap_or_else(|| root.join("agent"))
    } else {
        let name = profile.trim().to_ascii_lowercase();
        if !simple_name(&name) {
            return Err("当前 OMP 配置档名称无效。".into());
        }
        root.join("profiles").join(name).join("agent")
    };
    if !omp_dir.is_absolute() || override_path("ORZIC_AGENT_DIR").is_some_and(|dir| dir != omp_dir)
    {
        return Err("OMP 与 Orzic 指向不同的配置目录。请核对当前配置档和目录覆盖项。".into());
    }
    Ok(omp_dir)
}

fn default_path(dir: &Path) -> PathBuf {
    dir.join("settings.omp-backup.json")
}

fn backup_path(dir: &Path, path: Option<&str>) -> Result<PathBuf, String> {
    let path = path
        .filter(|value| !value.is_empty())
        .map_or_else(|| default_path(dir), PathBuf::from);
    if !path.is_absolute()
        || !path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(BACKUP_SUFFIX))
    {
        return Err("请输入以 .omp-backup.json 结尾的绝对路径。".into());
    }
    Ok(path)
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn regular_dir(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !linked(&meta) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        _ => Err(format!("目录无法安全访问：{}", path.display())),
    }
}

fn read_file(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !linked(&meta) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        _ => return Err(format!("文件无法安全访问：{}", path.display())),
    }
    let mut raw = Vec::new();
    File::open(path)
        .and_then(|file| file.take(MAX_BYTES + 1).read_to_end(&mut raw))
        .map_err(|err| format!("读取 {} 失败：{err}", path.display()))?;
    if raw.len() as u64 > MAX_BYTES {
        return Err(format!("文件超过 2 MiB：{}", path.display()));
    }
    Ok(Some(raw))
}

fn managed_yaml(dir: &Path, yml: &str, yaml: &str) -> Result<(PathBuf, Option<Vec<u8>>), String> {
    let primary = dir.join(yml);
    let bytes = read_file(&primary)?;
    if bytes.is_some() {
        return Ok((primary, bytes));
    }
    let alternate = dir.join(yaml);
    match read_file(&alternate)? {
        Some(bytes) => Ok((alternate, Some(bytes))),
        None => Ok((primary, None)),
    }
}

fn parse_yaml(raw: Option<&[u8]>, path: &Path) -> Result<Map<String, Value>, String> {
    let Some(raw) = raw else {
        return Ok(Map::new());
    };
    let raw = raw.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(raw);
    let value: Option<Map<String, Value>> = serde_yaml::from_slice(raw)
        .map_err(|_| format!("无法读取 {} 的 YAML 配置。", path.display()))?;
    Ok(value.unwrap_or_default())
}

fn portable_text(text: &str) -> bool {
    text.len() <= 256
        && !text.chars().any(char::is_control)
        && !text.contains(['\\', '@', '?', '&', '=', '$', '%', '\r', '\n'])
        && !text.starts_with('/')
        && !text.contains("://")
        && !text.as_bytes().get(1).is_some_and(|&ch| {
            ch == b':' && text.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        })
}

fn simple_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b"-_.".contains(&ch))
        && name != "."
        && name != ".."
}

fn portable_value(value: &Value, depth: u8) -> bool {
    if depth > 6 {
        return false;
    }
    match value {
        Value::String(text) => portable_text(text),
        Value::Array(items) => items.iter().all(|item| portable_value(item, depth + 1)),
        Value::Object(items) => items.iter().all(|(key, item)| {
            let key_lower = key.to_ascii_lowercase();
            simple_name(key)
                && ![
                    "key",
                    "token",
                    "secret",
                    "password",
                    "cookie",
                    "authorization",
                    "command",
                    "path",
                    "url",
                    "file",
                ]
                .iter()
                .any(|word| key_lower == *word || key_lower.ends_with(word) && key_lower != "path")
                && portable_value(item, depth + 1)
        }),
        _ => true,
    }
}

fn get_setting<'a>(settings: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    if let Some(value) = settings.get(key) {
        return Some(value);
    }
    let mut parts = key.split('.');
    let value = settings.get(parts.next()?)?;
    parts.try_fold(value, |item, part| item.get(part))
}

fn sanitize_settings(config: &Map<String, Value>) -> BTreeMap<String, Value> {
    SETTINGS
        .iter()
        .filter_map(|&key| {
            let value = get_setting(config, key)?;
            let safe = match key {
                "theme.dark" | "theme.light" => value.as_str().is_some_and(simple_name),
                "modelRoles" => value.as_object().is_some_and(|roles| {
                    roles.iter().all(|(role, selector)| {
                        simple_name(role)
                            && selector
                                .as_str()
                                .is_some_and(|text| !text.is_empty() && portable_text(text))
                    })
                }),
                "statusLine.segmentOptions" => value.as_object().is_some_and(|segments| {
                    segments.iter().all(|(name, options)| {
                        simple_name(name) && options.is_object() && portable_value(options, 0)
                    })
                }),
                "statusLine.leftSegments"
                | "statusLine.rightSegments"
                | "goal.continuationModes"
                | "tools.xdevForceMount" => value.as_array().is_some_and(|items| {
                    items
                        .iter()
                        .all(|item| item.as_str().is_some_and(portable_text))
                }),
                "tui.maxInlineImages" | "tui.maxInlineImageRows" | "tui.maxInlineImageColumns" => {
                    value.as_u64().is_some()
                }
                "promptProfile"
                | "defaultThinkingLevel"
                | "modelRoleStorage"
                | "symbolPreset"
                | "steeringMode"
                | "followUpMode"
                | "composer.shape"
                | "update.channel"
                | "startup.changelogMode"
                | "statusLine.preset"
                | "statusLine.separator"
                | "tui.screen" => value.as_str().is_some_and(portable_text),
                _ => value.is_boolean(),
            };
            safe.then(|| (key.to_owned(), value.clone()))
        })
        .collect()
}

fn normal_endpoint(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    let host = authority.split(':').next().unwrap_or("");
    let loopback = matches!(host, "localhost" | "127.0.0.1");
    (scheme == "https" || scheme == "http" && loopback)
        && !host.is_empty()
        && authority.len() <= 253
        && authority
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b"-.:".contains(&ch))
        && authority
            .split_once(':')
            .is_none_or(|(_, port)| port.parse::<u16>().is_ok_and(|port| port > 0))
        && matches!(
            path.trim_end_matches('/'),
            "" | "v1"
                | "v1beta"
                | "api"
                | "api/v1"
                | "openai/v1"
                | "v1/openai"
                | "anthropic"
                | "anthropic/v1"
                | "api/anthropic"
                | "api/anthropic/v1"
        )
}

fn sanitize_providers(models: &Map<String, Value>) -> Map<String, Value> {
    models
        .get("providers")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(name, provider)| {
            if !simple_name(name) {
                return None;
            }
            let provider = provider.as_object()?;
            let mut safe = Map::new();
            for key in ["api", "auth"] {
                if let Some(value) = provider.get(key) {
                    if value.as_str().is_some_and(|text| {
                        if key == "auth" {
                            matches!(text, "none" | "apiKey" | "oauth" | "env")
                        } else {
                            simple_name(text)
                        }
                    }) {
                        safe.insert(key.to_owned(), value.clone());
                    }
                }
            }
            if let Some(value) = provider.get("baseUrl") {
                if !value.as_str().is_some_and(normal_endpoint) {
                    return None;
                }
                safe.insert("baseUrl".into(), value.clone());
            }
            if let Some(value) = provider
                .get("compat")
                .and_then(|value| value.get("promptCacheSessionHeader"))
            {
                if value.as_str().is_some_and(simple_name) || value.is_boolean() {
                    safe.insert("compat".into(), json!({"promptCacheSessionHeader": value}));
                }
            }
            if let Some(items) = provider.get("models").and_then(Value::as_array) {
                let items = items
                    .iter()
                    .filter_map(|model| {
                        let model = model.as_object()?;
                        if !model
                            .get("id")
                            .and_then(Value::as_str)
                            .is_some_and(|text| !text.is_empty() && portable_text(text))
                        {
                            return None;
                        }
                        Some(Value::Object(
                            MODEL_FIELDS
                                .iter()
                                .filter_map(|&key| {
                                    let value = model.get(key)?;
                                    portable_value(value, 0)
                                        .then(|| (key.to_owned(), value.clone()))
                                })
                                .collect(),
                        ))
                    })
                    .collect();
                safe.insert("models".into(), Value::Array(items));
            }
            (!safe.is_empty()).then(|| (name.clone(), Value::Object(safe)))
        })
        .collect()
}

fn theme_data(value: &Value, name: &str) -> bool {
    fn color_tree(value: &Value, depth: u8) -> bool {
        if depth > 6 {
            return false;
        }
        match value {
            Value::String(text) => {
                text.is_empty()
                    || simple_name(text)
                    || text.strip_prefix('#').is_some_and(|hex| {
                        matches!(hex.len(), 3 | 4 | 6 | 8)
                            && hex.bytes().all(|ch| ch.is_ascii_hexdigit())
                    })
            }
            Value::Object(entries) => entries
                .iter()
                .all(|(key, value)| simple_name(key) && color_tree(value, depth + 1)),
            Value::Array(entries) => entries.iter().all(|value| color_tree(value, depth + 1)),
            Value::Number(number) => number.as_u64().is_some_and(|value| value <= 255),
            _ => false,
        }
    }
    value.as_object().is_some_and(|theme| {
        theme.get("name").and_then(Value::as_str) == Some(name)
            && theme.get("colors").is_some_and(Value::is_object)
            && theme.iter().all(|(key, value)| match key.as_str() {
                "name" | "vars" | "colors" | "export" | "terminal" => color_tree(value, 0),
                _ => false,
            })
    })
}

fn read_backup(raw: &[u8]) -> Result<Backup, String> {
    let version: Value = serde_json::from_slice(raw).map_err(|_| "备份文件不是有效的 JSON。")?;
    if version.get("schemaVersion").and_then(Value::as_u64) != Some(VERSION.into()) {
        return Err("无法识别此备份版本，请使用兼容的 Orzic 版本。".into());
    }
    let backup: Backup = serde_json::from_value(version).map_err(|_| "备份文件结构无效。")?;
    let settings: Map<_, _> = backup
        .settings
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    if sanitize_settings(&settings) != backup.settings
        || sanitize_providers(json!({"providers": backup.providers}).as_object().unwrap())
            != backup.providers
        || backup.themes.iter().any(|(name, theme)| {
            !simple_name(name) || !theme_data(theme, name) || theme.get("$schema").is_some()
        })
    {
        return Err("备份包含此版本无法安全恢复的字段或文件。".into());
    }
    Ok(backup)
}

fn unique() -> String {
    format!("{}-{}", std::process::id(), stamp())
}

fn new_file(path: &Path, raw: &[u8]) -> std::io::Result<()> {
    let mut open = OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let mut file = open.open(path)?;
    if let Err(err) = file.write_all(raw).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(err);
    }
    Ok(())
}

struct Staged(PathBuf);

impl Staged {
    fn new(target: &Path, raw: &[u8]) -> Result<Self, String> {
        let tmp = target.with_file_name(format!(".orzic-omp-{}.tmp", unique()));
        new_file(&tmp, raw).map_err(|err| format!("准备 {} 失败：{err}", target.display()))?;
        Ok(Self(tmp))
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn yaml_bytes(value: &Map<String, Value>) -> Result<Vec<u8>, String> {
    serde_yaml::to_string(value)
        .map(String::into_bytes)
        .map_err(|err| format!("生成 YAML 失败：{err}"))
}

fn json_bytes(value: &impl Serialize) -> Result<Vec<u8>, String> {
    let mut bytes =
        serde_json::to_vec_pretty(value).map_err(|err| format!("生成 JSON 失败：{err}"))?;
    bytes.push(b'\n');
    if bytes.len() as u64 > MAX_BYTES {
        return Err("备份超过 2 MiB。".into());
    }
    Ok(bytes)
}

pub fn location() -> Result<Value, String> {
    Ok(json!({ "path": default_path(&agent_dir()?) }))
}

pub fn export(path: Option<&str>) -> Result<Value, String> {
    let _guard = omp::lock_config_writes()?;
    let dir = agent_dir()?;
    let path = backup_path(&dir, path)?;
    regular_dir(&dir)?;
    let (config_path, config_before) = managed_yaml(&dir, "config.yml", "config.yaml")?;
    let config_raw = config_before
        .as_deref()
        .ok_or("当前配置档还没有可备份的 OMP 设置。")?;
    let settings = sanitize_settings(&parse_yaml(Some(config_raw), &config_path)?);
    let (model_path, model_raw) = managed_yaml(&dir, "models.yml", "models.yaml")?;
    let providers = sanitize_providers(&parse_yaml(model_raw.as_deref(), &model_path)?);
    let theme_dir = dir.join("themes");
    regular_dir(&theme_dir)?;
    let mut themes = BTreeMap::new();
    let mut theme_sources = Vec::new();
    for name in ["theme.dark", "theme.light"]
        .into_iter()
        .filter_map(|key| settings.get(key).and_then(Value::as_str))
    {
        if themes.contains_key(name) {
            continue;
        }
        let path = theme_dir.join(format!("{name}.json"));
        let Some(raw) = read_file(&path)? else {
            continue;
        };
        let mut value: Value = serde_json::from_slice(&raw)
            .map_err(|_| format!("当前主题 {name} 不是有效的 JSON。"))?;
        if let Some(theme) = value.as_object_mut() {
            theme.remove("$schema");
        }
        if !theme_data(&value, name) {
            return Err(format!("主题 {name} 包含不支持迁移的字段。"));
        }
        themes.insert(name.to_owned(), value);
        theme_sources.push((path, raw));
    }
    let backup = Backup {
        schema_version: VERSION,
        saved_at_ms: (stamp() / 1_000_000) as u64,
        settings,
        providers,
        themes,
    };
    if backup.settings.is_empty() && backup.providers.is_empty() && backup.themes.is_empty() {
        return Err("当前配置档中没有可备份的迁移设置。".into());
    }
    let prior = read_file(&path)?;
    if let Some(prior) = &prior {
        read_backup(prior).map_err(|_| "目标文件已有其他内容，未覆盖。请另选备份路径。")?;
    }
    let parent = path.parent().ok_or("缺少备份目录。")?;
    if !parent.is_dir() {
        return Err("备份目录不存在，请先创建目录。".into());
    }
    let stage = Staged::new(&path, &json_bytes(&backup)?)?;
    if read_file(&path)? != prior
        || read_file(&config_path)? != config_before
        || read_file(&model_path)? != model_raw
    {
        return Err("设置或备份文件在读取期间发生变化，请重试。".into());
    }
    for (source, bytes) in theme_sources {
        if read_file(&source)?.as_deref() != Some(&bytes) {
            return Err("主题在读取期间发生变化，请重试。".into());
        }
    }
    fs::rename(&stage.0, &path).map_err(|err| format!("保存备份失败：{err}"))?;
    Ok(summary(&backup, &path))
}

fn summary(backup: &Backup, path: &Path) -> Value {
    json!({ "path": path, "savedAtMs": backup.saved_at_ms, "settings": backup.settings.len(),
        "providers": backup.providers.len(), "themes": backup.themes.len() })
}

fn set_setting(config: &mut Map<String, Value>, key: &str, value: Value) -> Result<(), String> {
    if config.contains_key(key) || !key.contains('.') {
        if key == "modelRoles" {
            let roles = config.entry(key.to_owned()).or_insert_with(|| json!({}));
            let roles = roles
                .as_object_mut()
                .ok_or("目标机的 modelRoles 不是映射，无法合并。")?;
            roles.extend(value.as_object().unwrap().clone());
        } else {
            config.insert(key.to_owned(), value);
        }
        return Ok(());
    }
    let (root, child) = key.split_once('.').unwrap();
    let group = config.entry(root.to_owned()).or_insert_with(|| json!({}));
    group
        .as_object_mut()
        .ok_or_else(|| format!("目标机的 {root} 不是映射，无法合并。"))?
        .insert(child.to_owned(), value);
    Ok(())
}

fn merge_providers(
    models: &mut Map<String, Value>,
    providers: Map<String, Value>,
) -> Result<(), String> {
    let all = models
        .entry("providers".to_owned())
        .or_insert_with(|| json!({}));
    let all = all
        .as_object_mut()
        .ok_or("目标机的 providers 不是映射，无法合并。")?;
    for (name, provider) in providers {
        let Some(target) = all.get_mut(&name) else {
            all.insert(name, provider);
            continue;
        };
        let target = target
            .as_object_mut()
            .ok_or_else(|| format!("目标机的模型服务商 {name} 不是映射。"))?;
        let Some(imported) = provider.get("models").and_then(Value::as_array) else {
            continue;
        };
        let list = target
            .entry("models".to_owned())
            .or_insert_with(|| json!([]));
        let list = list
            .as_array_mut()
            .ok_or_else(|| format!("目标机的 {name} 模型列表不是数组。"))?;
        for model in imported {
            let id = model.get("id").unwrap();
            if let Some(existing) = list
                .iter_mut()
                .find(|item| item.get("id") == Some(id))
                .and_then(Value::as_object_mut)
            {
                existing.extend(model.as_object().unwrap().clone());
            } else {
                list.push(model.clone());
            }
        }
    }
    Ok(())
}

struct Change {
    path: PathBuf,
    before: Option<Vec<u8>>,
    after: Vec<u8>,
}

fn transact(dir: &Path, changes: &[Change]) -> Result<Option<PathBuf>, String> {
    let changes: Vec<_> = changes
        .iter()
        .filter(|change| change.before.as_deref() != Some(&change.after))
        .collect();
    if changes.is_empty() {
        return Ok(None);
    }
    let backups = config::backup_dir_for(&dir.join("config.yml"));
    regular_dir(&backups)?;
    fs::create_dir_all(&backups).map_err(|err| format!("无法创建本地回退目录：{err}"))?;
    let rollback_dir = backups.join(format!("omp-restore-{}", unique()));
    fs::create_dir(&rollback_dir).map_err(|err| format!("无法创建本次回退目录：{err}"))?;
    let mut staged = Vec::new();
    for change in changes {
        let parent = change.path.parent().unwrap();
        regular_dir(parent)?;
        fs::create_dir_all(parent).map_err(|err| format!("无法创建配置目录：{err}"))?;
        let rollback = if let Some(before) = &change.before {
            let relative = change
                .path
                .strip_prefix(dir)
                .map_err(|_| "回退文件不在目标配置档中。")?;
            let backup = rollback_dir.join(relative);
            fs::create_dir_all(backup.parent().unwrap())
                .map_err(|err| format!("创建回退子目录失败：{err}"))?;
            new_file(&backup, before).map_err(|err| format!("写入回退副本失败：{err}"))?;
            Some(Staged::new(&change.path, before)?)
        } else {
            None
        };
        staged.push((change, Staged::new(&change.path, &change.after)?, rollback));
    }
    for (index, (change, stage, _)) in staged.iter().enumerate() {
        let applied = (|| {
            if read_file(&change.path)? != change.before {
                return Err(format!(
                    "{} 在恢复期间被其他进程修改。",
                    change.path.display()
                ));
            }
            fs::rename(&stage.0, &change.path)
                .map_err(|err| format!("替换 {} 失败：{err}", change.path.display()))
        })();
        if let Err(error) = applied {
            let mut failed = Vec::new();
            for (change, _, rollback) in staged[..index].iter().rev() {
                if !matches!(read_file(&change.path), Ok(Some(current)) if current == change.after)
                {
                    failed.push(change.path.display().to_string());
                    continue;
                }
                let reverted = match rollback {
                    Some(rollback) => fs::rename(&rollback.0, &change.path),
                    None => fs::remove_file(&change.path),
                };
                if reverted.is_err() {
                    failed.push(change.path.display().to_string());
                }
            }
            if !failed.is_empty() {
                return Err(format!(
                    "{error} 部分回退未完成：{}。原始副本位于 {}。",
                    failed.join("、"),
                    rollback_dir.display()
                ));
            }
            return Err(format!("{error} 已撤销本次写入。"));
        }
    }
    Ok(Some(rollback_dir))
}

pub fn restore(path: Option<&str>) -> Result<Value, String> {
    let _guard = omp::lock_config_writes()?;
    let dir = agent_dir()?;
    regular_dir(&dir)?;
    let path = backup_path(&dir, path)?;
    let raw = read_file(&path)?.ok_or("找不到 OMP 备份文件。")?;
    let backup = read_backup(&raw)?;
    let mut result = summary(&backup, &path);
    let mut changes = Vec::new();
    let theme_path = dir.join("themes");
    regular_dir(&theme_path)?;
    for (name, theme) in backup.themes {
        let path = theme_path.join(format!("{name}.json"));
        let before = read_file(&path)?;
        let after = json_bytes(&theme)?;
        if before
            .as_deref()
            .and_then(|raw| serde_json::from_slice::<Value>(raw).ok())
            != Some(theme)
        {
            changes.push(Change {
                path,
                before,
                after,
            });
        }
    }
    if !backup.providers.is_empty() {
        let (path, before) = managed_yaml(&dir, "models.yml", "models.yaml")?;
        let mut models = parse_yaml(before.as_deref(), &path)?;
        let original = models.clone();
        merge_providers(&mut models, backup.providers)?;
        if models != original {
            changes.push(Change {
                path,
                before,
                after: yaml_bytes(&models)?,
            });
        }
    }
    if !backup.settings.is_empty() {
        let (path, before) = managed_yaml(&dir, "config.yml", "config.yaml")?;
        if before.is_none() && dir.join("settings.json").exists() {
            return Err("目标机仍使用旧版 settings.json，请先让 OMP 完成配置迁移。".into());
        }
        let mut settings = parse_yaml(before.as_deref(), &path)?;
        let original = settings.clone();
        for (key, value) in backup.settings {
            set_setting(&mut settings, &key, value)?;
        }
        if settings != original {
            changes.push(Change {
                path,
                before,
                after: yaml_bytes(&settings)?,
            });
        }
    }
    result["rollbackPath"] = json!(transact(&dir, &changes)?);
    result["changed"] = json!(!changes.is_empty());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_backup_omits_credentials_and_machine_entries() {
        let source = json!({
            "modelRoles": {"plan": "local/model:high"}, "extensions": ["C:/old/extension.ts"],
            "auth": {"token": "source-token"}, "statusLine": {"segmentOptions": {"path": {"maxLength": 80}}}
        });
        let models = json!({"providers": {"local": {
            "baseUrl": "http://127.0.0.1:12500/v1", "apiKey": "source-secret", "headers": {"Authorization": "Bearer secret"},
            "models": [{"id": "model", "name": "Plan", "thinking": {"mode": "effort", "efforts": ["low", "high"]}}]
        }, "unsafe": {"baseUrl": "https://demo.invalid/v1?key=secret", "models": []}}});
        let backup = Backup {
            schema_version: VERSION,
            saved_at_ms: 1,
            settings: sanitize_settings(source.as_object().unwrap()),
            providers: sanitize_providers(models.as_object().unwrap()),
            themes: BTreeMap::new(),
        };
        assert_eq!(backup.settings.len(), 2);
        assert_eq!(backup.providers.len(), 1);
        let bytes = json_bytes(&backup).unwrap();
        let text = std::str::from_utf8(&bytes).unwrap();
        for secret in [
            "source-token",
            "source-secret",
            "Bearer secret",
            "old/extension.ts",
            "key=secret",
        ] {
            assert!(!text.contains(secret));
        }
        let mut tampered: Value = serde_json::from_slice(&bytes).unwrap();
        tampered["settings"]["extensions"] = json!(["evil.ts"]);
        assert!(read_backup(&json_bytes(&tampered).unwrap()).is_err());
        assert!(read_backup(&bytes).is_ok());
    }

    #[test]
    fn same_provider_keeps_target_auth_and_connection() {
        let mut target = json!({"providers": {"local": {"baseUrl": "https://target.invalid/v1",
            "apiKey": "target-key", "models": [{"id": "target-only"}, {"id": "model", "name": "Old", "headers": {"X-Local": "keep"}}]
        }}}).as_object().unwrap().clone();
        let incoming =
            json!({"local": {"baseUrl": "https://source.invalid/v1", "api": "another-api",
                "models": [{"id": "model", "name": "New"}, {"id": "imported"}]
            }})
            .as_object()
            .unwrap()
            .clone();
        merge_providers(&mut target, incoming).unwrap();
        let provider = &target["providers"]["local"];
        assert_eq!(provider["baseUrl"], "https://target.invalid/v1");
        assert_eq!(provider["apiKey"], "target-key");
        assert!(provider.get("api").is_none());
        assert_eq!(provider["models"][1]["name"], "New");
        assert_eq!(provider["models"][1]["headers"]["X-Local"], "keep");
        assert_eq!(provider["models"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn restore_conflict_reverts_preceding_changes() {
        let root = std::env::temp_dir().join(format!("orzic-restore-test-{}", unique()));
        fs::create_dir(&root).unwrap();
        let first = root.join("models.yml");
        let second = root.join("config.yml");
        fs::write(&first, b"original models").unwrap();
        fs::write(&second, b"concurrent edit").unwrap();
        let outcome = transact(
            &root,
            &[
                Change {
                    path: first.clone(),
                    before: Some(b"original models".to_vec()),
                    after: b"imported models".to_vec(),
                },
                Change {
                    path: second.clone(),
                    before: Some(b"former config".to_vec()),
                    after: b"imported config".to_vec(),
                },
            ],
        );
        let models = fs::read(first).unwrap();
        let config = fs::read(second).unwrap();
        fs::remove_dir_all(root).unwrap();
        assert!(outcome.unwrap_err().contains("已撤销本次写入"));
        assert_eq!(models, b"original models");
        assert_eq!(config, b"concurrent edit");
    }
}
