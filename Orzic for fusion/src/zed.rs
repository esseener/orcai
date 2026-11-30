//! Zed integration.
//!
//! Two things are moved rather than re-implemented:
//!
//! * the MCP server registration (`context_servers.fusion`), so Zed's agent can
//!   read the same routing state OMP uses;
//! * the OMP model roles, projected onto Zed **agent profiles**: one profile
//!   per role, each pinned to the same provider/model/effort and carrying the
//!   tool set that role implies (plan/review are read-only profiles).
//!
//! Zed's settings file is JSONC — line and block comments plus trailing commas
//! are legal and the shipped file uses them. Re-serializing the document would
//! erase them, so every change here is a text splice: the file is parsed into
//! byte spans, only the affected member is replaced or inserted, and every
//! other byte is left alone.

use crate::agents::omp::ModelInfo;
use crate::config::{appdata_dir, backup_dir_for, home_dir, write_text_atomic};
use crate::connectors::SERVER_NAME;
use crate::roles;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

/// Zed settings location. `ORZIC_ZED_SETTINGS` overrides it for tests and for
/// users running a portable/`XDG_CONFIG_HOME` build.
pub fn settings_path() -> PathBuf {
    if let Ok(p) = std::env::var("ORZIC_ZED_SETTINGS") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    #[cfg(windows)]
    {
        return appdata_dir().join("Zed").join("settings.json");
    }
    #[allow(unreachable_code)]
    home_dir().join(".config").join("zed").join("settings.json")
}

/// Profile id suffix per OMP role. The third field marks read-only profiles,
/// which is what turns the planning gate into an editor-enforced constraint
/// instead of an instruction the model may ignore.
const ROLE_PROFILES: &[(&str, &str, bool)] = &[
    ("plan", "规划 Plan", true),
    ("default", "执行 Execute", false),
    ("advisor", "顾问 Advisor", true),
    ("smol", "轻量 Smol", false),
    ("slow", "深思 Slow", true),
    ("review", "审查 Review", true),
];

/// Built-in tools that only read. Zed's documented tool names; `write_file` is
/// included because 1.30 exposes it as a built-in write tool.
const READ_TOOLS: &[&str] = &[
    "read_file",
    "grep",
    "find_path",
    "list_directory",
    "diagnostics",
    "fetch",
    "copy_path",
];

const WRITE_TOOLS: &[&str] = &[
    "edit_file",
    "write_file",
    "delete_path",
    "create_directory",
    "move_path",
    "terminal",
];

/// Fusion tools a read-only stage may still call.
const PLAN_FUSION_TOOLS: &[&str] = &[
    "fusion_status",
    "fusion_models",
    "fusion_resolve",
    "fusion_route",
    "fusion_handoff_read",
];

const REVIEW_FUSION_TOOLS: &[&str] = &[
    "fusion_status",
    "fusion_models",
    "fusion_resolve",
    "fusion_route",
    "fusion_handoff_read",
    "fusion_accept",
];

// ── Selector mapping ────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct Mapped {
    pub selector: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub requested_effort: Option<String>,
    pub effort_clamped: bool,
    pub available: bool,
    pub note: Option<String>,
}

impl Mapped {
    pub fn to_json(&self) -> Value {
        json!({
            "selector": self.selector,
            "provider": self.provider,
            "model": self.model,
            "effort": self.effort,
            "requestedEffort": self.requested_effort,
            "effortClamped": self.effort_clamped,
            "available": self.available,
            "note": self.note,
        })
    }
}

fn effort_rank(level: &str) -> i32 {
    match level.to_ascii_lowercase().as_str() {
        "none" | "off" => 0,
        "minimal" => 1,
        "low" => 2,
        "medium" => 3,
        "high" => 4,
        "xhigh" => 5,
        "max" => 6,
        "ultra" => 7,
        _ => -1,
    }
}

/// OMP selectors are `<provider>/<model>[:effort]`; the model half is exactly
/// the id Zed's OpenAI-compatible provider exposes (`magpie/auto/deepseek-v4.1-flash`
/// → provider `magpie`, model `auto/deepseek-v4.1-flash`). Effort is clamped to
/// what the model actually advertises so a profile never carries a level the
/// provider rejects.
pub fn map_selector(
    selector: &str,
    models: &[ModelInfo],
    catalog: &BTreeMap<String, BTreeSet<String>>,
) -> Mapped {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return Mapped {
            selector: String::new(),
            provider: None,
            model: None,
            effort: None,
            requested_effort: None,
            effort_clamped: false,
            available: false,
            note: Some("该角色尚未配置模型".into()),
        };
    }

    let known: BTreeSet<String> = models.iter().map(|m| m.selector.clone()).collect();
    let (full, thinking) = roles::decode_selector(trimmed, &known);
    let requested_effort = thinking.clone();

    let split = full
        .split_once('/')
        .map(|(provider, model)| (provider.to_string(), model.to_string()));
    let Some((provider, model)) = split else {
        return Mapped {
            selector: full.clone(),
            provider: None,
            model: None,
            effort: None,
            requested_effort,
            effort_clamped: false,
            available: false,
            note: Some("选择器不含 provider/ 前缀，无法映射到 Zed".into()),
        };
    };
    if provider.is_empty() || model.is_empty() {
        return Mapped {
            selector: full.clone(),
            provider: None,
            model: None,
            effort: None,
            requested_effort,
            effort_clamped: false,
            available: false,
            note: Some("选择器格式不完整".into()),
        };
    }

    let info = models.iter().find(|m| m.selector == full);
    let supported: Vec<String> = info.map(|m| m.thinking.clone()).unwrap_or_default();
    let reasoning = info.map(|m| m.reasoning).unwrap_or(true);

    let (effort, clamped) = match requested_effort.as_deref() {
        Some(_level) if !reasoning => (None, true),
        Some(level) if supported.is_empty() => (Some(level.to_ascii_lowercase()), false),
        Some(level) => {
            let want = effort_rank(level);
            let best = supported
                .iter()
                .filter(|candidate| effort_rank(candidate) >= 0 && effort_rank(candidate) <= want)
                .max_by_key(|candidate| effort_rank(candidate))
                .or_else(|| {
                    supported
                        .iter()
                        .min_by_key(|candidate| effort_rank(candidate))
                })
                .cloned();
            match best {
                Some(chosen) => {
                    let clamped = !chosen.eq_ignore_ascii_case(level);
                    (Some(chosen), clamped)
                }
                None => (Some(level.to_ascii_lowercase()), false),
            }
        }
        None => (None, false),
    };

    let available = catalog
        .get(&provider)
        .map(|names| names.contains(&model))
        .unwrap_or(false);

    let note = if !catalog.contains_key(&provider) {
        Some(format!("Zed 未配置 provider `{provider}`"))
    } else if !available {
        Some(format!("Zed 的 available_models 缺少 `{model}`"))
    } else if !reasoning {
        Some("该模型不支持思考强度，已省略 effort".into())
    } else if clamped {
        Some(format!(
            "思考强度 {:?} 不受该模型支持，已降到 {:?}",
            requested_effort, effort
        ))
    } else {
        None
    };

    Mapped {
        selector: full,
        provider: Some(provider),
        model: Some(model),
        effort,
        requested_effort,
        effort_clamped: clamped,
        available,
        note,
    }
}

/// Provider → model names, read from Zed's own provider configuration. Only
/// `openai_compatible` providers are visible here; built-in providers (Anthropic,
/// zed.dev, …) are not listed in settings, so a selector using one is reported
/// as unmapped rather than silently written.
pub fn zed_catalog(settings: &Value) -> BTreeMap<String, BTreeSet<String>> {
    let mut out = BTreeMap::new();
    if let Some(map) = settings
        .get("language_models")
        .and_then(|v| v.get("openai_compatible"))
        .and_then(Value::as_object)
    {
        for (provider, cfg) in map {
            let mut names = BTreeSet::new();
            if let Some(list) = cfg.get("available_models").and_then(Value::as_array) {
                for entry in list {
                    if let Some(name) = entry.get("name").and_then(Value::as_str) {
                        names.insert(name.to_string());
                    }
                }
            }
            out.insert(provider.clone(), names);
        }
    }
    out
}

// ── JSONC spans ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Object,
    Array,
    Scalar,
}

#[derive(Debug)]
struct Spanned {
    start: usize,
    end: usize,
    kind: Kind,
    members: Vec<Member>,
}

#[derive(Debug)]
struct Member {
    key: String,
    key_start: usize,
    value: Spanned,
}

struct Parser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(src: &'a str) -> Self {
        let mut pos = 0;
        if src.as_bytes().starts_with(&[0xEF, 0xBB, 0xBF]) {
            pos = 3;
        }
        Self {
            src,
            bytes: src.as_bytes(),
            pos,
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_trivia(&mut self) {
        loop {
            match self.peek() {
                Some(c) if c.is_ascii_whitespace() => self.pos += 1,
                Some(b'/') => match self.bytes.get(self.pos + 1) {
                    Some(b'/') => {
                        self.pos += 2;
                        while let Some(c) = self.peek() {
                            if c == b'\n' {
                                break;
                            }
                            self.pos += 1;
                        }
                    }
                    Some(b'*') => {
                        self.pos += 2;
                        while self.pos + 1 < self.bytes.len() {
                            if self.bytes[self.pos] == b'*' && self.bytes[self.pos + 1] == b'/' {
                                self.pos += 2;
                                break;
                            }
                            self.pos += 1;
                        }
                    }
                    _ => return,
                },
                _ => return,
            }
        }
    }

    fn parse_string(&mut self) -> Result<&'a str, String> {
        let start = self.pos;
        if self.peek() != Some(b'"') {
            return Err(format!("期望字符串，偏移 {}", self.pos));
        }
        self.pos += 1;
        while let Some(c) = self.peek() {
            match c {
                b'\\' => self.pos += 2,
                b'"' => {
                    self.pos += 1;
                    return Ok(&self.src[start..self.pos]);
                }
                _ => self.pos += 1,
            }
        }
        Err("字符串未闭合".into())
    }

    fn parse_value(&mut self) -> Result<Spanned, String> {
        self.skip_trivia();
        match self.peek() {
            Some(b'{') => self.parse_object(),
            Some(b'[') => self.parse_array(),
            Some(b'"') => {
                let start = self.pos;
                self.parse_string()?;
                Ok(Spanned {
                    start,
                    end: self.pos,
                    kind: Kind::Scalar,
                    members: Vec::new(),
                })
            }
            Some(_) => {
                let start = self.pos;
                while let Some(c) = self.peek() {
                    if c == b',' || c == b'}' || c == b']' || c.is_ascii_whitespace() {
                        break;
                    }
                    if c == b'/' {
                        break;
                    }
                    self.pos += 1;
                }
                if start == self.pos {
                    return Err(format!("空值，偏移 {}", start));
                }
                Ok(Spanned {
                    start,
                    end: self.pos,
                    kind: Kind::Scalar,
                    members: Vec::new(),
                })
            }
            None => Err("意外的文件结尾".into()),
        }
    }

    fn parse_object(&mut self) -> Result<Spanned, String> {
        let start = self.pos;
        self.pos += 1;
        let mut members = Vec::new();
        loop {
            self.skip_trivia();
            match self.peek() {
                Some(b'}') => {
                    self.pos += 1;
                    break;
                }
                Some(b',') => {
                    self.pos += 1;
                    continue;
                }
                Some(_) => {}
                None => return Err("对象未闭合".into()),
            }
            let key_start = self.pos;
            let raw_key = self.parse_string()?;
            let key = serde_json::from_str::<String>(raw_key)
                .unwrap_or_else(|_| raw_key.trim_matches('"').to_string());
            self.skip_trivia();
            if self.peek() != Some(b':') {
                return Err(format!("缺少冒号，偏移 {}", self.pos));
            }
            self.pos += 1;
            let value = self.parse_value()?;
            members.push(Member {
                key,
                key_start,
                value,
            });
        }
        Ok(Spanned {
            start,
            end: self.pos,
            kind: Kind::Object,
            members,
        })
    }

    fn parse_array(&mut self) -> Result<Spanned, String> {
        let start = self.pos;
        self.pos += 1;
        loop {
            self.skip_trivia();
            match self.peek() {
                Some(b']') => {
                    self.pos += 1;
                    break;
                }
                Some(b',') => {
                    self.pos += 1;
                    continue;
                }
                Some(_) => {
                    self.parse_value()?;
                }
                None => return Err("数组未闭合".into()),
            }
        }
        Ok(Spanned {
            start,
            end: self.pos,
            kind: Kind::Array,
            members: Vec::new(),
        })
    }

    fn parse_document(&mut self) -> Result<Spanned, String> {
        let value = self.parse_value()?;
        self.skip_trivia();
        if self.pos < self.bytes.len() {
            return Err(format!("文档末尾有多余内容，偏移 {}", self.pos));
        }
        Ok(value)
    }
}

fn member<'a>(node: &'a Spanned, key: &str) -> Option<&'a Member> {
    node.members.iter().find(|m| m.key == key)
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| "null".into())
}

fn indent_block(text: &str, indent: &str) -> String {
    let mut out = String::with_capacity(text.len() + indent.len() * 4);
    for (index, line) in text.lines().enumerate() {
        if index > 0 {
            out.push('\n');
            if !line.is_empty() {
                out.push_str(indent);
            }
        }
        out.push_str(line);
    }
    out
}

fn line_indent(src: &str, pos: usize) -> String {
    let start = src[..pos].rfind('\n').map(|index| index + 1).unwrap_or(0);
    let line = &src[start..pos];
    line.chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .collect()
}

fn object_child_indent(src: &str, node: &Spanned, fallback: &str) -> String {
    if let Some(first) = node.members.first() {
        return line_indent(src, first.key_start);
    }
    format!("{fallback}  ")
}

/// Offset of the next non-trivia byte in `from..to`.
fn next_significant(src: &str, from: usize, to: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut i = from;
    while i < to {
        let c = bytes[i];
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if c == b'/' && i + 1 < to {
            if bytes[i + 1] == b'/' {
                i += 2;
                while i < to && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if bytes[i + 1] == b'*' {
                i += 2;
                while i + 1 < to && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(to);
                continue;
            }
        }
        return Some(i);
    }
    None
}

fn nest(path: &[&str], value: &Value) -> Value {
    let mut out = value.clone();
    for key in path[1..].iter().rev() {
        let mut map = Map::new();
        map.insert((*key).to_string(), out);
        out = Value::Object(map);
    }
    out
}

fn insert_member(
    src: &str,
    container: &Spanned,
    key: &str,
    value: &Value,
    child_indent: &str,
    parent_indent: &str,
) -> String {
    let entry = format!(
        "{}: {}",
        serde_json::to_string(key).unwrap_or_else(|_| format!("\"{key}\"")),
        indent_block(&pretty(value), child_indent)
    );
    let close = container.end.saturating_sub(1);
    if container.members.is_empty() {
        let inner = &src[container.start + 1..close];
        let mut out = String::with_capacity(src.len() + entry.len() + 8);
        if inner.trim().is_empty() && !inner.contains("//") && !inner.contains("/*") {
            out.push_str(&src[..container.start + 1]);
        } else {
            out.push_str(&src[..close]);
        }
        out.push('\n');
        out.push_str(child_indent);
        out.push_str(&entry);
        out.push('\n');
        out.push_str(parent_indent);
        out.push_str(&src[close..]);
        return out;
    }

    let last = container.members.last().expect("members checked");
    if let Some(at) = next_significant(src, last.value.end, close) {
        if src.as_bytes()[at] == b',' {
            let mut out = String::with_capacity(src.len() + entry.len() + 8);
            out.push_str(&src[..at + 1]);
            out.push('\n');
            out.push_str(child_indent);
            out.push_str(&entry);
            out.push_str(&src[at + 1..]);
            return out;
        }
    }
    let at = last.value.end;
    let mut out = String::with_capacity(src.len() + entry.len() + 8);
    out.push_str(&src[..at]);
    out.push(',');
    out.push('\n');
    out.push_str(child_indent);
    out.push_str(&entry);
    out.push_str(&src[at..]);
    out
}

/// Set `path` in a JSONC document, touching only the bytes that must change.
pub fn upsert(src: &str, path: &[&str], value: &Value) -> Result<String, String> {
    if path.is_empty() {
        return Ok(pretty(value));
    }
    let mut parser = Parser::new(src);
    let root = parser.parse_document()?;
    if root.kind != Kind::Object {
        return Err("Zed settings 顶层不是对象".into());
    }

    let mut current: &Spanned = &root;
    let mut indent = String::new();
    for (index, key) in path.iter().enumerate() {
        if current.kind != Kind::Object {
            return Err(format!("`{}` 不是对象", path[..index].join(".")));
        }
        let child_indent = object_child_indent(src, current, &indent);
        match member(current, key) {
            Some(existing) => {
                if index + 1 == path.len() {
                    let text = indent_block(&pretty(value), &child_indent);
                    return Ok(format!(
                        "{}{}{}",
                        &src[..existing.value.start],
                        text,
                        &src[existing.value.end..]
                    ));
                }
                if existing.value.kind != Kind::Object {
                    return Err(format!(
                        "`{}` 已存在但不是对象，拒绝覆盖",
                        path[..=index].join(".")
                    ));
                }
                indent = line_indent(src, existing.key_start);
                current = &existing.value;
            }
            None => {
                let nested = nest(&path[index..], value);
                return Ok(insert_member(
                    src,
                    current,
                    key,
                    &nested,
                    &child_indent,
                    &indent,
                ));
            }
        }
    }
    Err("路径为空".into())
}

/// Delete `path` from a JSONC document. Used to disconnect the MCP server
/// without rewriting the file.
pub fn remove_path(src: &str, path: &[&str]) -> Result<String, String> {
    if path.is_empty() {
        return Ok(src.to_string());
    }
    let mut parser = Parser::new(src);
    let root = parser.parse_document()?;

    let mut current: &Spanned = &root;
    for key in &path[..path.len() - 1] {
        let Some(next) = member(current, key) else {
            return Ok(src.to_string());
        };
        current = &next.value;
    }
    let last = path[path.len() - 1];
    let Some(index) = current.members.iter().position(|m| m.key == last) else {
        return Ok(src.to_string());
    };

    let (from, to) = if index + 1 < current.members.len() {
        // Consume the member, its separator and the next member's indentation;
        // the deleted member's own indentation is what the next key inherits.
        (
            current.members[index].key_start,
            current.members[index + 1].key_start,
        )
    } else if index > 0 {
        (
            current.members[index - 1].value.end,
            current.members[index].value.end,
        )
    } else {
        (current.start + 1, current.members[index].value.end)
    };

    let mut out = String::with_capacity(src.len());
    out.push_str(&src[..from]);
    out.push_str(&src[to..]);
    Ok(out)
}

// ── JSONC normalization / validation ────────────────────────────────────────

fn next_significant_char(chars: &[char], mut i: usize) -> Option<char> {
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c == '/' && i + 1 < chars.len() {
            if chars[i + 1] == '/' {
                i += 2;
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
                continue;
            }
            if chars[i + 1] == '*' {
                i += 2;
                while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i += 2;
                continue;
            }
        }
        return Some(c);
    }
    None
}

/// Strip comments and trailing commas so the document can be validated with a
/// strict JSON parser. Only used for reading/verification, never to write.
pub fn normalize_jsonc(src: &str) -> String {
    let chars: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    let mut in_string = false;
    while i < chars.len() {
        let c = chars[i];
        if in_string {
            out.push(c);
            if c == '\\' && i + 1 < chars.len() {
                out.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if c == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        match c {
            '"' => {
                in_string = true;
                out.push(c);
                i += 1;
            }
            '/' if i + 1 < chars.len() && chars[i + 1] == '/' => {
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
            }
            '/' if i + 1 < chars.len() && chars[i + 1] == '*' => {
                i += 2;
                while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i = (i + 2).min(chars.len());
                out.push(' ');
            }
            ',' => {
                match next_significant_char(&chars, i + 1) {
                    Some('}') | Some(']') => out.push(' '),
                    _ => out.push(','),
                }
                i += 1;
            }
            _ => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

pub fn parse_jsonc(src: &str) -> Result<Value, String> {
    serde_json::from_str(&normalize_jsonc(src)).map_err(|e| format!("JSONC 解析失败: {e}"))
}

pub fn read_settings() -> Result<Option<Value>, String> {
    let path = settings_path();
    if !path.exists() {
        return Ok(None);
    }
    let text =
        fs::read_to_string(&path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    parse_jsonc(&text).map(Some)
}

// ── Desired documents ──────────────────────────────────────────────────────

pub fn mcp_entry(exe: &str) -> Value {
    json!({ "command": exe, "args": ["mcp"], "env": {} })
}

/// Read-only stage: every read tool on, every write tool off. Zed refuses the
/// call locally, so the planning gate does not depend on the model obeying.
fn read_only_tools() -> Value {
    let mut map = Map::new();
    for name in READ_TOOLS {
        map.insert((*name).to_string(), json!(true));
    }
    for name in WRITE_TOOLS {
        map.insert((*name).to_string(), json!(false));
    }
    json!(map)
}

fn fusion_tool_gate(allowed: &[&str]) -> Value {
    let mut tools = Map::new();
    for name in crate::mcp::tool_names() {
        tools.insert((*name).to_string(), json!(allowed.contains(name)));
    }
    json!({ SERVER_NAME: { "tools": Value::Object(tools) } })
}

fn profile_value(
    name: &str,
    mapped: &Mapped,
    read_only: bool,
    allowed: &[&str],
    include_model: bool,
) -> Value {
    let mut profile = Map::new();
    profile.insert("name".into(), json!(name));
    if include_model {
        if let (Some(provider), Some(model)) = (mapped.provider.clone(), mapped.model.clone()) {
            let mut model_obj = Map::new();
            model_obj.insert("provider".into(), json!(provider));
            model_obj.insert("model".into(), json!(model));
            if let Some(effort) = mapped.effort.clone() {
                model_obj.insert("enable_thinking".into(), json!(true));
                model_obj.insert("effort".into(), json!(effort));
            }
            profile.insert("default_model".into(), Value::Object(model_obj));
        }
    }
    if read_only {
        profile.insert("tools".into(), read_only_tools());
    }
    profile.insert("enable_all_context_servers".into(), json!(false));
    profile.insert("context_servers".into(), fusion_tool_gate(allowed));
    Value::Object(profile)
}

pub fn profile_id(role: &str) -> String {
    format!("fusion-{role}")
}

/// Fusion tools a read-only stage may call.
fn allowed_fusion_tools(role: &str, read_only: bool) -> &'static [&'static str] {
    if !read_only {
        return &[];
    }
    if role == "review" || role == "advisor" {
        REVIEW_FUSION_TOOLS
    } else {
        PLAN_FUSION_TOOLS
    }
}

fn effort_choices(provider: &str, model: &str, models: &[ModelInfo]) -> Vec<String> {
    let selector = format!("{provider}/{model}");
    models
        .iter()
        .find(|entry| entry.selector == selector)
        .map(|entry| entry.thinking.clone())
        .unwrap_or_default()
}

fn omp_role_selector(status: &Value, role: &str) -> String {
    status["roles"]
        .as_array()
        .and_then(|roles| roles.iter().find(|view| view["role"] == role))
        .and_then(|view| view["raw"].as_str())
        .unwrap_or("")
        .to_string()
}

/// Everything the console needs to draw the Zed role cards: one entry per role
/// with the OMP selector it came from and the model currently stored in the
/// Zed profile, plus the models Zed's providers actually expose.
pub fn console_status() -> Result<Value, String> {
    let settings = read_settings()?.unwrap_or_else(|| json!({}));
    let catalog = zed_catalog(&settings);
    let models = crate::agents::omp::list_models(false)?;
    let status = crate::agents::omp::read_status();

    let mut model_list = Vec::new();
    for (provider, names) in &catalog {
        for name in names {
            model_list.push(json!({
                "provider": provider,
                "model": name,
                "efforts": effort_choices(provider, name, &models),
            }));
        }
    }

    let mut roles = Vec::new();
    for (role, label, read_only) in ROLE_PROFILES {
        let selector = omp_role_selector(&status, role);
        let mapped = map_selector(&selector, &models, &catalog);
        let stored = settings
            .get("agent")
            .and_then(|agent| agent.get("profiles"))
            .and_then(|profiles| profiles.get(profile_id(role)))
            .cloned();
        roles.push(json!({
            "role": role,
            "label": label,
            "readOnly": read_only,
            "profileId": profile_id(role),
            "ompSelector": selector,
            "omp": mapped.to_json(),
            "model": stored
                .as_ref()
                .and_then(|profile| profile.get("default_model"))
                .cloned()
                .unwrap_or(Value::Null),
            "hasProfile": stored.is_some(),
        }));
    }

    Ok(json!({
        "settingsPath": settings_path().to_string_lossy(),
        "models": model_list,
        "roles": roles,
    }))
}

/// Set (or clear) one Zed profile's model. Everything else on that profile —
/// name, tool gates, fusion tool whitelist — is preserved, so the console only
/// ever touches `default_model`.
pub fn save_role(
    role: &str,
    provider: &str,
    model: &str,
    effort: Option<&str>,
) -> Result<Value, String> {
    let (_, label, read_only) = ROLE_PROFILES
        .iter()
        .find(|(name, _, _)| *name == role)
        .ok_or_else(|| format!("未知角色：{role}"))?;

    let file = settings_path();
    let before = if file.exists() {
        fs::read_to_string(&file).map_err(|e| format!("读取 {} 失败: {e}", file.display()))?
    } else {
        String::from("{}\n")
    };
    let parsed = parse_jsonc(&before).unwrap_or_else(|_| json!({}));
    let id = profile_id(role);
    let key_path = ["agent", "profiles", id.as_str()];

    let mut profile = existing_value(Some(&parsed), &key_path)
        .filter(Value::is_object)
        .unwrap_or_else(|| {
            let models = crate::agents::omp::list_models(false).unwrap_or_default();
            let catalog = zed_catalog(&parsed);
            let selector = omp_role_selector(&crate::agents::omp::read_status(), role);
            let mapped = map_selector(&selector, &models, &catalog);
            profile_value(
                label,
                &mapped,
                *read_only,
                allowed_fusion_tools(role, *read_only),
                false,
            )
        });

    let trimmed_model = model.trim();
    if trimmed_model.is_empty() {
        if let Some(object) = profile.as_object_mut() {
            object.remove("default_model");
        }
    } else {
        let provider = provider.trim();
        if provider.is_empty() {
            return Err("缺少 provider".into());
        }
        let mut entry = Map::new();
        entry.insert("provider".into(), json!(provider));
        entry.insert("model".into(), json!(trimmed_model));
        match effort.map(str::trim).filter(|level| !level.is_empty()) {
            Some(level) if !level.eq_ignore_ascii_case("auto") => {
                if !roles::is_thinking_level(level) {
                    return Err(format!("未知思考强度：{level}"));
                }
                entry.insert("enable_thinking".into(), json!(true));
                entry.insert("effort".into(), json!(level.to_ascii_lowercase()));
            }
            _ => {}
        }
        if let Some(object) = profile.as_object_mut() {
            object.insert("default_model".into(), Value::Object(entry));
        }
    }

    let after = upsert(&before, &key_path, &profile)?;
    if after != before {
        parse_jsonc(&after)?;
        let backup = backup_dir_for(&file);
        write_text_atomic(&file, &after, Some(&backup))?;
    }
    console_status()
}

struct Plan {
    settings_path: PathBuf,
    after: String,
    changes: Vec<Value>,
    warnings: Vec<String>,
    roles: Vec<Value>,
}

fn existing_value(root: Option<&Value>, path: &[&str]) -> Option<Value> {
    let mut current = root?;
    for key in path {
        current = current.get(*key)?;
    }
    Some(current.clone())
}

fn plan(exe: &str, models: &[ModelInfo], status: &Value) -> Result<Plan, String> {
    let settings_path = settings_path();
    let before = if settings_path.exists() {
        fs::read_to_string(&settings_path)
            .map_err(|e| format!("读取 {} 失败: {e}", settings_path.display()))?
    } else {
        String::from("{}\n")
    };
    let parsed = parse_jsonc(&before).unwrap_or_else(|_| json!({}));
    let catalog = zed_catalog(&parsed);

    let role_views = status["roles"].as_array().cloned().unwrap_or_default();
    let find_raw = |role: &str| -> String {
        role_views
            .iter()
            .find(|view| view["role"] == role)
            .and_then(|view| view["raw"].as_str())
            .unwrap_or("")
            .to_string()
    };
    let default_raw = find_raw("default");
    let resolve = |role: &str| -> String {
        let raw = find_raw(role);
        if !raw.trim().is_empty() {
            return raw;
        }
        match role {
            "plan" => default_raw.clone(),
            "review" => {
                let advisor = find_raw("advisor");
                if !advisor.trim().is_empty() {
                    advisor
                } else {
                    default_raw.clone()
                }
            }
            _ => String::new(),
        }
    };

    let mut desired: Vec<(Vec<String>, Value)> = Vec::new();
    desired.push((
        vec!["context_servers".into(), SERVER_NAME.into()],
        mcp_entry(exe),
    ));

    let mut warnings = Vec::new();
    let mut roles_out = Vec::new();

    for (role, label, read_only) in ROLE_PROFILES {
        let selector = resolve(role);
        let mapped = map_selector(&selector, models, &catalog);
        let include_model = mapped.provider.is_some() && mapped.model.is_some() && mapped.available;
        roles_out.push(json!({
            "role": role,
            "label": label,
            "readOnly": read_only,
            "modelApplied": include_model,
            "zed": mapped.to_json(),
        }));
        if !include_model {
            warnings.push(format!(
                "角色 {role} 已写入卡片但未设置模型（{}）；请在 Zed 里给它选一个模型",
                mapped
                    .note
                    .clone()
                    .unwrap_or_else(|| "该角色未配置模型".into())
            ));
        }
        let allowed = allowed_fusion_tools(role, *read_only);
        let id = profile_id(role);
        let mut value = profile_value(label, &mapped, *read_only, allowed, include_model);
        // When the selector cannot be projected, keep whatever model the user
        // picked in Zed instead of erasing it on every sync.
        if !include_model {
            let existing_path = ["agent", "profiles", id.as_str()];
            if let Some(existing) = existing_value(Some(&parsed), &existing_path) {
                if let Some(model) = existing.get("default_model") {
                    if model.is_object() {
                        value["default_model"] = model.clone();
                    }
                }
            }
        }
        desired.push((vec!["agent".into(), "profiles".into(), id], value));
    }

    warnings.push(
        "Zed 不会自动切换 profile；路由判定后需要一次 profile 切换（shift-tab 或选择器）".into(),
    );

    let mut after = before.clone();
    let mut changes = Vec::new();
    for (path, value) in &desired {
        let path_refs: Vec<&str> = path.iter().map(String::as_str).collect();
        let current = existing_value(Some(&parsed), &path_refs);
        let unchanged = current.as_ref() == Some(value);
        changes.push(json!({
            "path": path.join("."),
            "action": if unchanged { "unchanged" } else if current.is_some() { "update" } else { "add" },
            "before": current,
            "after": value,
        }));
        if unchanged {
            continue;
        }
        after = upsert(&after, &path_refs, value)?;
    }

    if changes.iter().all(|c| c["action"] == "unchanged") {
        after = before.clone();
    } else {
        parse_jsonc(&after)
            .map_err(|e| format!("生成的 settings 不是合法 JSONC，已放弃写入: {e}"))?;
    }

    Ok(Plan {
        settings_path,
        after,
        changes,
        warnings,
        roles: roles_out,
    })
}

fn plan_json(plan: &Plan, apply: bool) -> Value {
    let changed = plan
        .changes
        .iter()
        .filter(|change| change["action"] != "unchanged")
        .count();
    json!({
        "settingsPath": plan.settings_path.to_string_lossy(),
        "exists": plan.settings_path.exists(),
        "profiles": ROLE_PROFILES
            .iter()
            .map(|(role, _, _)| profile_id(role))
            .collect::<Vec<_>>(),
        "roles": plan.roles,
        "changes": plan.changes,
        "changed": changed,
        "warnings": plan.warnings,
        "applied": apply,
        "settings": if apply { Value::Null } else { json!(plan.after) },
    })
}

pub fn preview(exe: &str) -> Result<Value, String> {
    let models = crate::agents::omp::list_models(false)?;
    let status = crate::agents::omp::read_status();
    let plan = plan(exe, &models, &status)?;
    Ok(plan_json(&plan, false))
}

pub fn apply(exe: &str) -> Result<Value, String> {
    let models = crate::agents::omp::list_models(false)?;
    let status = crate::agents::omp::read_status();
    let plan = plan(exe, &models, &status)?;
    let changed = plan
        .changes
        .iter()
        .filter(|change| change["action"] != "unchanged")
        .count();
    if changed > 0 {
        let backup = backup_dir_for(&plan.settings_path);
        write_text_atomic(&plan.settings_path, &plan.after, Some(&backup))?;
    }
    Ok(plan_json(&plan, true))
}

/// Only the MCP registration, leaving agent profiles untouched. This is what
/// `fusion_connect --target zed` uses.
pub fn connect_mcp(exe: &str, enable: bool) -> Result<Value, String> {
    let path = settings_path();
    let before = if path.exists() {
        fs::read_to_string(&path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?
    } else if enable {
        String::from("{}\n")
    } else {
        return Ok(status());
    };
    let after = if enable {
        upsert(&before, &["context_servers", SERVER_NAME], &mcp_entry(exe))?
    } else {
        remove_path(&before, &["context_servers", SERVER_NAME])?
    };
    if after != before {
        parse_jsonc(&after)?;
        let backup = backup_dir_for(&path);
        write_text_atomic(&path, &after, Some(&backup))?;
    }
    Ok(status())
}

/// Write one arbitrary setting (dotted path) without touching comments. Used
/// for fixes that are not part of the role projection, e.g. pointing Zed at a
/// local `rust-analyzer` when GitHub downloads are rate limited.
pub fn set_value(path: &str, raw: &str) -> Result<Value, String> {
    let segments: Vec<&str> = path
        .split('.')
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.is_empty() {
        return Err("缺少 --path".into());
    }
    let value =
        serde_json::from_str::<Value>(raw).unwrap_or_else(|_| Value::String(raw.to_string()));
    let file = settings_path();
    let before = if file.exists() {
        fs::read_to_string(&file).map_err(|e| format!("读取 {} 失败: {e}", file.display()))?
    } else {
        String::from("{}\n")
    };
    let after = upsert(&before, &segments, &value)?;
    let changed = after != before;
    if changed {
        parse_jsonc(&after)?;
        let backup = backup_dir_for(&file);
        write_text_atomic(&file, &after, Some(&backup))?;
    }
    Ok(json!({
        "ok": true,
        "settingsPath": file.to_string_lossy(),
        "key": segments.join("."),
        "value": value,
        "changed": changed,
    }))
}

pub fn status() -> Value {
    let path = settings_path();
    let parsed = read_settings();
    let (exists, registered, error, catalog) = match &parsed {
        Ok(Some(value)) => {
            let registered = value
                .get("context_servers")
                .and_then(|servers| servers.get(SERVER_NAME))
                .map(Value::is_object)
                .unwrap_or(false);
            (path.exists(), registered, Value::Null, zed_catalog(value))
        }
        Ok(None) => (path.exists(), false, Value::Null, BTreeMap::new()),
        Err(err) => (path.exists(), false, json!(err), BTreeMap::new()),
    };
    let models = crate::agents::omp::list_models(false).unwrap_or_default();
    let omp_status = crate::agents::omp::read_status();
    let role_views = omp_status["roles"].as_array().cloned().unwrap_or_default();
    let roles: Vec<Value> = ROLE_PROFILES
        .iter()
        .map(|(role, label, read_only)| {
            let raw = role_views
                .iter()
                .find(|view| view["role"] == *role)
                .and_then(|view| view["raw"].as_str())
                .unwrap_or("");
            json!({
                "role": role,
                "label": label,
                "readOnly": read_only,
                "profileId": profile_id(role),
                "selector": raw,
                "zed": map_selector(raw, &models, &catalog).to_json(),
            })
        })
        .collect();

    json!({
        "settingsPath": path.to_string_lossy(),
        "exists": exists,
        "mcpRegistered": registered,
        "error": error,
        "providers": catalog
            .iter()
            .map(|(provider, names)| json!({
                "provider": provider,
                "models": names.len(),
            }))
            .collect::<Vec<_>>(),
        "roles": roles,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(selector: &str, thinking: &[&str], reasoning: bool) -> ModelInfo {
        ModelInfo {
            selector: selector.into(),
            name: selector.into(),
            provider: selector.split('/').next().unwrap_or("").into(),
            thinking: thinking.iter().map(|s| s.to_string()).collect(),
            reasoning,
            context_window: 0,
            max_tokens: 0,
            cost_input: 0.0,
            cost_output: 0.0,
        }
    }

    #[test]
    fn insert_into_empty_object_keeps_comments() {
        let src = "// header\n{\n  \"theme\": \"One Black\",\n}\n";
        let after = upsert(
            src,
            &["context_servers", "fusion"],
            &json!({"command": "x"}),
        )
        .unwrap();
        assert!(after.contains("// header"));
        assert!(after.contains("\"theme\": \"One Black\","));
        let parsed = parse_jsonc(&after).unwrap();
        assert_eq!(parsed["context_servers"]["fusion"]["command"], "x");
    }

    #[test]
    fn insert_after_trailing_comma_is_still_valid() {
        let src = "{\n  \"a\": 1,\n}\n";
        let after = upsert(src, &["b"], &json!(2)).unwrap();
        let parsed = parse_jsonc(&after).unwrap();
        assert_eq!(parsed["a"], 1);
        assert_eq!(parsed["b"], 2);
    }

    #[test]
    fn insert_without_trailing_comma_adds_separator() {
        let src = "{\n  \"a\": 1\n}\n";
        let after = upsert(src, &["b"], &json!(2)).unwrap();
        let parsed = parse_jsonc(&after).unwrap();
        assert_eq!(parsed["a"], 1);
        assert_eq!(parsed["b"], 2);
    }

    #[test]
    fn nested_insert_creates_missing_parents() {
        let src = "{\n  \"agent\": {\n    \"single_file_review\": true\n  }\n}\n";
        let after = upsert(
            src,
            &["agent", "profiles", "fusion-plan"],
            &json!({"name": "P"}),
        )
        .unwrap();
        let parsed = parse_jsonc(&after).unwrap();
        assert_eq!(parsed["agent"]["single_file_review"], true);
        assert_eq!(parsed["agent"]["profiles"]["fusion-plan"]["name"], "P");
    }

    #[test]
    fn replace_existing_value_drops_nothing_else() {
        let src = "{\n  // keep me\n  \"context_servers\": {\n    \"fusion\": { \"command\": \"old\" }\n  },\n  \"vim_mode\": true\n}\n";
        let after = upsert(
            src,
            &["context_servers", "fusion"],
            &json!({"command": "new", "args": ["mcp"]}),
        )
        .unwrap();
        assert!(after.contains("// keep me"));
        assert!(after.contains("\"vim_mode\": true"));
        let parsed = parse_jsonc(&after).unwrap();
        assert_eq!(parsed["context_servers"]["fusion"]["command"], "new");
    }

    #[test]
    fn normalize_handles_block_and_line_comments() {
        let src = "{\n /* a */ \"x\": 1, // b\n \"y\": [1,2,],\n}";
        let parsed = parse_jsonc(src).unwrap();
        assert_eq!(parsed["x"], 1);
        assert_eq!(parsed["y"][1], 2);
    }

    #[test]
    fn mapping_splits_provider_and_clamps_effort() {
        let models = vec![model(
            "magpie/auto/deepseek-v4.1-flash",
            &["low", "high", "max"],
            true,
        )];
        let mut catalog = BTreeMap::new();
        catalog.insert(
            "magpie".to_string(),
            ["auto/deepseek-v4.1-flash".to_string()]
                .into_iter()
                .collect::<BTreeSet<_>>(),
        );

        let mapped = map_selector("magpie/auto/deepseek-v4.1-flash:xhigh", &models, &catalog);
        assert_eq!(mapped.provider.as_deref(), Some("magpie"));
        assert_eq!(mapped.model.as_deref(), Some("auto/deepseek-v4.1-flash"));
        assert_eq!(mapped.effort.as_deref(), Some("high"));
        assert!(mapped.effort_clamped);
        assert!(mapped.available);
    }

    #[test]
    fn mapping_flags_models_missing_from_zed() {
        let models = vec![model("magpie/devin/swe-2-1", &["max"], true)];
        let mut catalog = BTreeMap::new();
        catalog.insert("magpie".to_string(), BTreeSet::new());
        let mapped = map_selector("magpie/devin/swe-2-1:max", &models, &catalog);
        assert!(!mapped.available);
        assert!(mapped.note.unwrap().contains("available_models"));
    }

    #[test]
    fn remove_middle_entry_keeps_the_rest() {
        let src = "{\n  \"a\": 1,\n  \"b\": 2,\n  \"c\": 3\n}\n";
        let after = remove_path(src, &["b"]).unwrap();
        let parsed = parse_jsonc(&after).unwrap();
        assert_eq!(parsed["a"], 1);
        assert_eq!(parsed["c"], 3);
        assert!(parsed.get("b").is_none());
    }

    #[test]
    fn remove_last_entry_keeps_previous() {
        let src = "{\n  \"a\": 1,\n  \"b\": 2\n}\n";
        let after = remove_path(src, &["b"]).unwrap();
        let parsed = parse_jsonc(&after).unwrap();
        assert_eq!(parsed["a"], 1);
        assert!(parsed.get("b").is_none());
    }

    #[test]
    fn remove_missing_entry_is_a_noop() {
        let src = "{\n  \"a\": 1\n}\n";
        assert_eq!(remove_path(src, &["x"]).unwrap(), src);
        assert_eq!(remove_path(src, &["a", "nested"]).unwrap(), src);
    }

    #[test]
    fn unknown_provider_is_not_mapped() {
        let mapped = map_selector("openai-codex/gpt-6-luna:high", &[], &BTreeMap::new());
        assert!(mapped.provider.is_some());
        assert!(!mapped.available);
        assert!(mapped.note.unwrap().contains("provider"));
    }
}
