use crate::agents::omp;
use crate::config::{omp_agent_dir, write_text_atomic};
use crate::connectors::current_exe_string;
use crate::roles;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

const ROLE_CACHE_TTL_MS: u64 = 10 * 60 * 1000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn state_path() -> PathBuf {
    omp_agent_dir().join("orzic-fusion-route.json")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteRules {
    #[serde(default = "default_true")]
    pub use_builtin: bool,
    #[serde(default)]
    pub replan_phrases: Vec<String>,
    #[serde(default)]
    pub execute_phrases: Vec<String>,
    #[serde(default = "default_mode")]
    pub default_mode: String,
}

fn default_true() -> bool {
    true
}

fn default_mode() -> String {
    "plan".to_string()
}

impl Default for RouteRules {
    fn default() -> Self {
        Self {
            use_builtin: true,
            replan_phrases: Vec::new(),
            execute_phrases: Vec::new(),
            default_mode: default_mode(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub mode: String,
    pub updated_at: u64,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteState {
    #[serde(default)]
    pub rules: RouteRules,
    #[serde(default)]
    role_cache: BTreeMap<String, CachedRoles>,
    #[serde(default)]
    pub sessions: BTreeMap<String, SessionState>,
}

type ConfigFileStamp = Option<(u64, u64)>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedRoles {
    roles: BTreeMap<String, String>,
    default_thinking_level: Option<String>,
    loaded_at: u64,
    files: Vec<ConfigFileStamp>,
}

fn load_state() -> RouteState {
    fs::read_to_string(state_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_state(state: &RouteState) -> Result<(), String> {
    let text = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    write_text_atomic(&state_path(), &text, None)
}

fn role_cache_inputs(cwd: &Path) -> Result<(String, Vec<ConfigFileStamp>), String> {
    let overlay = std::env::var_os("PI_CONFIG_FILES").unwrap_or_default();
    let overlays = std::env::split_paths(&overlay).filter(|path| !path.as_os_str().is_empty());
    let agent = omp_agent_dir();
    let global = [agent.join("config.yml"), agent.join("config.yaml")];
    let project = cwd.ancestors().flat_map(|dir| {
        [dir.join(".omp/config.yml"), dir.join(".omp/config.yaml")]
    });
    let key = serde_json::to_string(&(cwd, overlay.to_string_lossy())).map_err(|error| error.to_string())?;
    let files = global.into_iter().chain(project).chain(overlays.map(|path| cwd.join(path)))
        .map(|path| {
            let meta = fs::metadata(path).ok()?;
            let time = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
            Some((time.as_nanos().try_into().ok()?, meta.len()))
        })
        .collect();
    Ok((key, files))
}

fn read_roles(cwd: &Path, files: Vec<ConfigFileStamp>) -> Result<CachedRoles, String> {
    let cfg = omp::config_snapshot_at(cwd)?;
    let roles = omp::entry_value(&cfg, "modelRoles").and_then(Value::as_object)
        .into_iter().flatten().filter_map(|(key, value)| {
            let selector = value.as_str()?.trim();
            (!selector.is_empty()).then(|| (key.clone(), selector.to_string()))
        }).collect();
    Ok(CachedRoles {
        roles,
        default_thinking_level: omp::entry_value(&cfg, "defaultThinkingLevel")
            .and_then(Value::as_str).map(str::to_string),
        loaded_at: now_ms(),
        files,
    })
}

fn state_lock() -> Result<fs::File, String> {
    let path = state_path().with_extension("lock");
    let parent = path.parent().ok_or_else(|| "无效的路由状态目录".to_string())?;
    fs::create_dir_all(parent).map_err(|error| format!("无法创建路由状态目录：{error}"))?;
    crate::workspace::check_file(&path)?;
    let lock = fs::OpenOptions::new().create(true).read(true).write(true).truncate(false)
        .open(&path).map_err(|error| format!("无法打开路由状态锁：{error}"))?;
    lock.lock().map_err(|error| format!("无法获取路由状态锁：{error}"))?;
    Ok(lock)
}

fn known_models() -> BTreeSet<String> {
    omp::list_models(false)
        .map(|models| models.into_iter().map(|model| model.selector).collect())
        .unwrap_or_default()
}

fn plan_ready(cwd: &str) -> bool {
    if cwd.trim().is_empty() {
        return false;
    }
    fs::read_to_string(PathBuf::from(cwd).join("PLAN.md"))
        .map(|text| !text.trim().is_empty())
        .unwrap_or(false)
}

/// `.omp/handoff.md` is the project snapshot written by `/gogo` and loaded by
/// OMP through `AGENTS.md`.
fn handoff_ready(cwd: &str) -> bool {
    if cwd.trim().is_empty() {
        return false;
    }
    PathBuf::from(cwd).join(".omp").join("handoff.md").is_file()
}

/// A fresh session asking to continue from the snapshot. The snapshot already
/// carries the plan, so this resumes on the executor instead of spending
/// another round planning.
///
/// Session references ("上一个会话") are unambiguous on their own. Snapshot
/// references are not: "修改项目快照的生成格式" is a development request, so a
/// snapshot mention only counts together with a resume verb and without an
/// edit intent.
fn handoff_continuation(message: &str) -> bool {
    let lower = message.to_lowercase();
    let trimmed = lower.trim_start();
    if trimmed.starts_with("接着规划") {
        return false;
    }
    if ["上一个会话", "上次会话", "前面的会话"]
        .iter()
        .any(|key| lower.contains(key))
    {
        return true;
    }
    let resumes = ["接着", "继续", "往下做", "往下走"]
        .iter()
        .any(|verb| lower.contains(verb))
        || trimmed.starts_with("读项目快照");
    if !resumes {
        return false;
    }
    if !["项目快照", "接续快照", "交接快照"]
        .iter()
        .any(|key| lower.contains(key))
    {
        return trimmed.starts_with("接着");
    }
    let edits = [
        "修改", "改成", "改一下", "加一个", "增加", "实现", "重构", "删除", "调整", "优化",
    ];
    !edits.iter().any(|verb| lower.contains(verb))
}

#[derive(Debug, Clone)]
pub struct Decision {
    pub mode: String,
    pub source: String,
    pub reason: String,
}

fn decide_plan(source: &str, reason: &str) -> Decision {
    Decision {
        mode: "plan".into(),
        source: source.into(),
        reason: reason.into(),
    }
}

fn decide_execute(source: &str, reason: &str) -> Decision {
    Decision {
        mode: "execute".into(),
        source: source.into(),
        reason: reason.into(),
    }
}

// ── Message classification ──────────────────────────────────────────────────

const REPLAN: &[&str] = &[
    "重新规划",
    "重新计划",
    "重新评估",
    "重新分析",
    "重新设计",
    "复盘",
    "拆解",
    "先做计划",
    "先写计划",
    "先给方案",
    "换个方案",
    "换一个方案",
    "换个思路",
    "不要直接执行",
    "不要开始执行",
    "不要开始实现",
    "不要继续执行",
    "先别执行",
    "规划一下",
    "计划一下",
];

const EXECUTE: &[&str] = &[
    "开始实现",
    "开始执行",
    "继续实现",
    "继续执行",
    "继续做",
    "继续推进",
    "按计划执行",
    "按计划实现",
    "执行计划",
    "接着做",
    "动手吧",
    "开干",
    "开工",
    "开始做",
    "直接实现",
    "直接执行",
    "go ahead",
    "proceed",
    "continue",
];

const IMPERATIVE: &[&str] = &[
    "帮我",
    "帮忙",
    "给我",
    "做一个",
    "做个",
    "实现",
    "添加",
    "新增",
    "加一个",
    "加个",
    "加上",
    "修复",
    "修一下",
    "改一下",
    "改成",
    "换成",
    "重构",
    "优化",
    "设计",
    "生成",
    "写一个",
    "写个",
    "创建",
    "搭建",
    "接入",
    "接上",
    "适配",
    "移植",
    "部署",
    "安装",
    "配置",
    "调整",
    "替换",
    "删除",
    "移除",
    "按这个",
    "按图",
    "按截图",
    "照这个",
    "让它能",
    "让它支持",
    "再做一个",
];

const WISH: &[&str] = &[
    "我想要",
    "我要",
    "我想",
    "希望",
    "目标是",
    "需求是",
    "支持",
    "让它",
];

const NEW_TASK: &[&str] = &[
    "另外",
    "还有",
    "顺便",
    "再加",
    "新增",
    "加一个",
    "加个",
    "再做一个",
    "下一个",
    "接着加",
    "继续加",
];

const NEGATION: &[&str] = &[
    "不要",
    "不用",
    "别",
    "无需",
    "不需要",
    "先别",
    "not",
    "don't",
    "do not",
    "no need to",
];

fn mask_code(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    let mut fence = false;
    let mut inline = false;
    while let Some(ch) = chars.next() {
        if ch == '`' {
            let mut count = 1;
            while chars.peek() == Some(&'`') {
                chars.next();
                count += 1;
            }
            if count >= 3 {
                fence = !fence;
            } else if !fence {
                inline = !inline;
            }
            out.push(' ');
            continue;
        }
        if fence {
            out.push(if ch == '\n' { '\n' } else { ' ' });
            continue;
        }
        if inline {
            if ch == '\n' {
                inline = false;
                out.push('\n');
            } else {
                out.push(' ');
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn negated(text: &str, index: usize) -> bool {
    let before: String = text[..index]
        .chars()
        .rev()
        .take(24)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let before = before.trim_end().to_lowercase();
    NEGATION.iter().any(|marker| before.ends_with(marker))
}

fn contains_any(text: &str, lower: &str, needles: &[&str]) -> bool {
    for needle in needles {
        if needle.is_empty() {
            continue;
        }
        let mut from = 0;
        while from < lower.len() {
            let Some(pos) = lower[from..].find(needle) else {
                break;
            };
            let index = from + pos;
            if !negated(text, index) {
                return true;
            }
            from = index + needle.len().max(1);
        }
    }
    false
}

fn phrase_hit(text: &str, lower: &str, phrases: &[String]) -> bool {
    for phrase in phrases {
        let needle = phrase.trim().to_lowercase();
        if needle.is_empty() {
            continue;
        }
        let mut from = 0;
        while from < lower.len() {
            let Some(pos) = lower[from..].find(&needle) else {
                break;
            };
            let index = from + pos;
            if !negated(text, index) {
                return true;
            }
            from = index + needle.len().max(1);
        }
    }
    false
}
// A reply-only instruction is a temporary interruption, not a new task. Ignore
// quoted examples and the requested reply text when looking for other actions.
fn direct_response(text: &str) -> bool {
    let mut unquoted = String::new();
    let mut quote = None;
    for ch in text.chars() {
        match (quote, ch) {
            (None, '“') => { quote = Some('”'); unquoted.push(' '); }
            (None, '‘') => { quote = Some('’'); unquoted.push(' '); }
            (None, '"') => { quote = Some('"'); unquoted.push(' '); }
            (Some(end), c) if c == end => { quote = None; unquoted.push(' '); }
            (Some(_), _) => unquoted.push(' '),
            _ => unquoted.push(ch),
        }
    }

    let markers = ["请仅回复", "请只回复", "仅需回复", "只需回复", "仅回复", "只回复", "仅回答", "只回答"];
    let Some((start, marker)) = markers.iter().filter_map(|marker| {
        unquoted.match_indices(marker).find_map(|(index, _)| {
            (!negated(&unquoted, index)).then_some((index, *marker))
        })
    }).min_by_key(|(index, _)| *index) else {
        return false;
    };
    let reply_end = start + marker.len();
    let suffix = &unquoted[reply_end..];
    let punctuation = suffix.find(|ch: char| matches!(ch, '，' | ',' | '。' | '；' | ';' | '\n' | '！' | '!' | '？' | '?'))
        .unwrap_or(suffix.len());
    let end = ["然后", "并且", "同时"].iter()
        .filter_map(|word| suffix.find(word)).min().unwrap_or(suffix.len()).min(punctuation);
    let rest = format!("{} {}", &unquoted[..start], &suffix[end..]);
    let actions = ["创建", "新建", "生成", "写入", "写文件", "修改", "编辑", "删除", "移除", "实现", "添加", "新增", "修复", "运行", "执行", "调用", "使用工具", "打开", "读取", "搜索", "查看", "检查", "构建", "安装", "部署", "继续做", "继续执行", "规划", "计划"];
    for clause in rest.split(|ch: char| matches!(ch, '，' | ',' | '。' | '；' | ';' | '\n' | '！' | '!' | '？' | '?' | '但')) {
        let mut denied = false;
        for part in clause.split(|ch: char| matches!(ch, '或' | '和' | '及' | '、')) {
            let part = part.trim();
            if part.is_empty() { continue; }
            if ["然后", "再", "并且", "同时"].iter().any(|word| part.starts_with(word)) {
                denied = false;
            }
            for action in actions {
                if let Some(index) = part.find(action) {
                    let before = &part[..index];
                    let is_denied = denied || NEGATION.iter().any(|word| before.contains(word));
                    if !is_denied { return false; }
                    denied = true;
                }
            }
            if NEGATION.iter().any(|word| part.contains(word)) { denied = true; }
        }
    }
    true
}


fn explicit_command(text: &str) -> Option<&'static str> {
    let trimmed = text.trim_start();
    for (command, mode) in [("/plan", "plan"), ("/exec", "execute")] {
        if let Some(rest) = trimmed.strip_prefix(command) {
            if rest.is_empty() || rest.chars().next().map(char::is_whitespace).unwrap_or(true) {
                return Some(mode);
            }
        }
    }
    None
}

fn ack_only(text: &str) -> bool {
    let trimmed = text.trim().trim_end_matches(|ch: char| {
        matches!(
            ch,
            '。' | '！' | '!' | '.' | ',' | '，' | ' ' | '\t' | '\n' | '\r'
        )
    });
    matches!(
        trimmed.to_lowercase().as_str(),
        "继续"
            | "继续执行"
            | "继续实现"
            | "继续做"
            | "好的"
            | "好"
            | "可以"
            | "行"
            | "ok"
            | "okay"
            | "continue"
            | "proceed"
            | "执行"
            | "开始"
            | "按计划执行"
            | "按计划实现"
            | "执行计划"
            | "开干"
            | "开工"
            | "动手"
            | "动手吧"
    )
}

fn has_imperative(lower: &str) -> bool {
    IMPERATIVE.iter().any(|word| lower.contains(word))
}

fn has_wish(lower: &str) -> bool {
    has_imperative(lower) || WISH.iter().any(|word| lower.contains(word))
}

fn has_new_task_marker(lower: &str) -> bool {
    NEW_TASK.iter().any(|word| lower.contains(word))
}

fn is_question(text: &str, lower: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.ends_with('?')
        || trimmed.ends_with('？')
        || trimmed.ends_with('吗')
        || trimmed.ends_with('呢')
    {
        return true;
    }
    // "执行失败怎么办" asks about the run rather than asking for one.
    if lower.contains("怎么办") {
        return true;
    }
    [
        "为什么",
        "为啥",
        "什么",
        "怎么",
        "如何",
        "哪",
        "谁",
        "多少",
        "是否",
        "能不能",
        "可不可以",
        "会不会",
        "有没有",
        "解释",
        "说明",
        "介绍一下",
        "讲讲",
        "告诉我",
    ]
    .iter()
    .any(|word| lower.starts_with(word))
}

/// Hybrid C: new wishes start on the planner, pure questions answer directly,
/// and a session keeps its mode until a new wish or an explicit command.
pub fn classify(
    message: &str,
    current: Option<&str>,
    plan_ready: bool,
    rules: &RouteRules,
) -> Decision {
    let masked = mask_code(message);
    let text = masked.trim();
    if text.is_empty() {
        return match current {
            Some("execute") => decide_execute("sticky", "空消息沿用执行模式"),
            _ => decide_plan("sticky", "空消息沿用规划模式"),
        };
    }
    let lower = text.to_lowercase();

    if let Some(mode) = explicit_command(text) {
        return if mode == "plan" {
            decide_plan("command", "显式 /plan")
        } else {
            decide_execute("command", "显式 /exec")
        };
    }
    if direct_response(text) {
        return decide_execute("direct-response", "用户只要求直接回复");
    }


    if phrase_hit(text, &lower, &rules.replan_phrases)
        || (rules.use_builtin && contains_any(text, &lower, REPLAN))
    {
        return decide_plan("replan", "检测到回到规划的意图");
    }

    if rules.use_builtin && has_new_task_marker(&lower) && has_imperative(&lower) {
        return decide_plan("new-wish", "检测到同一轮里的新需求");
    }

    if phrase_hit(text, &lower, &rules.execute_phrases)
        || (rules.use_builtin && contains_any(text, &lower, EXECUTE))
    {
        if current == Some("plan") && !plan_ready {
            return decide_plan("plan-not-ready", "执行意图已识别，但 PLAN.md 尚未写入");
        }
        return decide_execute("execute-intent", "检测到继续执行的意图");
    }

    // A bare 执行 is too short for the phrase table but carries the same
    // intent: "那你执行。我要拿结果" must not become a new wish just because
    // it also says 我要. Questions stay on the question path below, and
    // negation (不要执行 / 别执行) is already rejected by `contains_any`.
    if rules.use_builtin && !is_question(text, &lower) && contains_any(text, &lower, &["执行"]) {
        if current == Some("plan") && !plan_ready {
            return decide_plan("plan-not-ready", "执行意图已识别，但 PLAN.md 尚未写入");
        }
        return decide_execute("execute-intent", "检测到继续执行的意图");
    }

    if rules.use_builtin && ack_only(text) {
        if current == Some("plan") && !plan_ready {
            return decide_plan("plan-not-ready", "确认执行，但 PLAN.md 尚未写入");
        }
        return decide_execute("ack", "确认执行");
    }

    let imperative = has_imperative(&lower);
    if rules.use_builtin && is_question(text, &lower) && !imperative {
        if current == Some("plan") {
            return decide_plan("sticky-question", "规划阶段的问题仍由规划模型回答");
        }
        return decide_execute("question", "纯问题直接回答");
    }

    if imperative || has_wish(&lower) {
        return decide_plan("wish-intent", "检测到新的需求，先进入规划");
    }

    match current {
        Some("plan") => decide_plan("sticky", "沿用规划模式"),
        Some("execute") => decide_execute("sticky", "沿用执行模式"),
        _ if rules.default_mode.eq_ignore_ascii_case("execute") => {
            decide_execute("default", "默认执行模式")
        }
        _ => decide_plan("default", "新任务默认先规划"),
    }
}

// ── Route execution ─────────────────────────────────────────────────────────

fn build_decision(
    cache: &CachedRoles,
    decision: &Decision,
    plan_ready: bool,
    session: &str,
) -> Value {
    let role = if decision.mode == "plan" {
        "plan"
    } else {
        "default"
    };
    let direct = cache.roles.get(role);
    let fallback = (role == "plan" && direct.is_none()).then(|| cache.roles.get("default")).flatten();
    let known = known_models();
    let selector = direct.or(fallback);
    let mut out = model_decision(cache, selector, &known);
    out["mode"] = json!(decision.mode);
    out["source"] = json!(decision.source);
    out["reason"] = json!(decision.reason);
    out["role"] = json!(role);
    out["planReady"] = json!(plan_ready);
    out["fallback"] = json!(fallback.is_some());
    out["sessionId"] = json!(session);
    out["defaultThinkingLevel"] = json!(cache.default_thinking_level);
    if let Some(slow) = cache.roles.get("slow") {
        out["slow"] = model_decision(cache, Some(slow), &known);
    }
    if selector.is_none() {
        out["error"] = json!(format!("OMP 未配置 {role} 模型"));
    }
    out
}

fn model_decision(cache: &CachedRoles, selector: Option<&String>, known: &BTreeSet<String>) -> Value {
    let (model, thinking) = selector.map(|selector| roles::decode_selector(selector, known)).unwrap_or_default();
    let effective = thinking.as_ref().or(cache.default_thinking_level.as_ref());
    json!({
        "selector": selector,
        "model": if model.is_empty() { Value::Null } else { json!(model) },
        "thinking": thinking,
        "effectiveThinking": effective,
    })
}

pub fn latest_cwd() -> Option<String> {
    let state = load_state();
    state
        .sessions
        .values()
        .filter_map(|session| session.cwd.as_ref().map(|cwd| (session.updated_at, cwd.clone())))
        .max_by_key(|(updated_at, _)| *updated_at)
        .map(|(_, cwd)| cwd)
}

/// Entry point for both the CLI (`orzic-fusion route`) and MCP (`fusion_route`).
/// `event`: `refresh` | `plan-written` | `handoff` | `rework` | `reset`.
pub fn route(
    message: &str,
    session: &str,
    cwd: &str,
    event: Option<&str>,
) -> Result<Value, String> {
    let _guard = state_lock()?;
    let mut state = load_state();
    let session = if session.trim().is_empty() {
        "default"
    } else {
        session.trim()
    };
    let requested = if cwd.trim().is_empty() { Path::new(".") } else { Path::new(cwd) };
    let directory = fs::canonicalize(requested)
        .map_err(|error| format!("无法解析路由工作目录 {}：{error}", requested.display()))?;
    let canonical = directory.to_string_lossy();
    let cwd_value = (!cwd.trim().is_empty()).then(|| cwd.to_string());
    let session_key = serde_json::to_string(&(&canonical, session)).map_err(|error| error.to_string())?;
    let legacy = state.sessions.get(session).is_some_and(|state| {
        state.cwd.as_deref().is_some_and(|cwd| fs::canonicalize(cwd).ok().as_ref() == Some(&directory))
    });
    if legacy {
        if let Some(old) = state.sessions.remove(session) {
            state.sessions.entry(session_key.clone()).or_insert(old);
        }
    }
    if event == Some("reset") {
        state.sessions.remove(&session_key);
        save_state(&state)?;
        return Ok(json!({"ok": true, "reset": true, "sessionId": session}));
    }

    let (cache_key, files) = role_cache_inputs(&directory)?;
    let refresh = event == Some("refresh") || state.role_cache.get(&cache_key).is_none_or(|cache| {
        now_ms().saturating_sub(cache.loaded_at) >= ROLE_CACHE_TTL_MS || cache.files != files
    });
    if refresh {
        let cache = read_roles(&directory, files)?;
        state.role_cache.retain(|_, cache| now_ms().saturating_sub(cache.loaded_at) < ROLE_CACHE_TTL_MS);
        state.role_cache.insert(cache_key.clone(), cache);
    }
    let cache = &state.role_cache[&cache_key];

    match event {
        Some("refresh") => {
            save_state(&state)?;
            return Ok(json!({
                "ok": true,
                "roles": cache.roles,
                "defaultThinkingLevel": cache.default_thinking_level,
                "statePath": state_path().to_string_lossy(),
            }));
        }
        Some("slow") => {
            if refresh { save_state(&state)?; }
            return Ok(model_decision(cache, cache.roles.get("slow"), &known_models()));
        }
        Some("plan-written") => {
            state.sessions.insert(
                session_key,
                SessionState {
                    mode: "execute".into(),
                    updated_at: now_ms(),
                    source: "plan-written".into(),
                    cwd: cwd_value.clone(),
                },
            );
            save_state(&state)?;
            let decision = decide_execute("plan-written", "PLAN.md 已写入，切换到执行");
            return Ok(build_decision(cache, &decision, true, session));
        }
        Some("handoff") => {
            state.sessions.insert(
                session_key,
                SessionState {
                    mode: "execute".into(),
                    updated_at: now_ms(),
                    source: "handoff".into(),
                    cwd: cwd_value.clone(),
                },
            );
            save_state(&state)?;
            let decision = decide_execute("handoff", "保存交接快照，使用执行模型");
            return Ok(build_decision(cache, &decision, true, session));
        }
        Some("rework") => {
            state.sessions.insert(
                session_key,
                SessionState {
                    mode: "execute".into(),
                    updated_at: now_ms(),
                    source: "rework".into(),
                    cwd: cwd_value.clone(),
                },
            );
            save_state(&state)?;
            let decision = decide_execute("rework", "自动返工，保持执行模型");
            return Ok(build_decision(cache, &decision, true, session));
        }
        _ => {}
    }

    let ready = plan_ready(cwd);
    let current = state.sessions.get(&session_key).map(|state| state.mode.as_str());
    let decision = if handoff_ready(cwd) && handoff_continuation(message) {
        decide_execute("handoff-continuation", "按项目快照继续上一个会话")
    } else {
        classify(message, current, ready, &state.rules)
    };
    if decision.source != "direct-response" {
        state.sessions.insert(
            session_key,
            SessionState {
                mode: decision.mode.clone(),
                updated_at: now_ms(),
                source: decision.source.clone(),
                cwd: cwd_value.clone(),
            },
        );
    }
    if refresh || legacy || decision.source != "direct-response" {
        save_state(&state)?;
    }
    Ok(build_decision(cache, &decision, ready, session))
}

// ── OMP extension install ───────────────────────────────────────────────────

pub(crate) const EXTENSION_SOURCE: &str = include_str!("../extensions/fusion-loop.ts");

// The `omp` entry runs the Fusion executable in launcher mode.
fn user_path_raw() -> Option<String> {
    let out = Command::new("reg")
        .args(["query", "HKCU\\Environment", "/v", "Path"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    for line in text.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix("Path") else {
            continue;
        };
        let rest = rest.trim_start();
        for kind in ["REG_EXPAND_SZ", "REG_SZ"] {
            if let Some(value) = rest.strip_prefix(kind) {
                return Some(value.trim_start().to_string());
            }
        }
    }
    None
}

pub fn omp_shim_dir() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|local| local.join("OrzicFusion").join("bin"))
}

/// `omp.exe` is a terminal entry: it stays console-subsystem so the shell waits
/// for it and the child omp shares its console. The desktop entry is
/// GUI-subsystem (a double-click opens no console window), so the copy installed
/// under the omp name has its PE subsystem header switched back to console.
fn force_console_subsystem(path: &std::path::Path) -> Result<(), String> {
    const CONSOLE_SUBSYSTEM: u16 = 3;
    const OPTIONAL_SUBSYSTEM_OFFSET: usize = 68;
    let mut bytes = fs::read(path).map_err(|e| format!("无法读取 {}: {e}", path.display()))?;
    if bytes.len() < 0x40 || &bytes[..2] != b"MZ" {
        return Err(format!("{} 不是 Windows 可执行文件", path.display()));
    }
    let pe = u32::from_le_bytes([bytes[0x3c], bytes[0x3d], bytes[0x3e], bytes[0x3f]]) as usize;
    let optional = pe + 24;
    if bytes.len() < optional + OPTIONAL_SUBSYSTEM_OFFSET + 2 || &bytes[pe..pe + 4] != b"PE\0\0" {
        return Err(format!("{} 的 PE 头不可识别", path.display()));
    }
    let magic = u16::from_le_bytes([bytes[optional], bytes[optional + 1]]);
    if magic != 0x10b && magic != 0x20b {
        return Err(format!("{} 的 PE 可选头 magic 不支持", path.display()));
    }
    let at = optional + OPTIONAL_SUBSYSTEM_OFFSET;
    if u16::from_le_bytes([bytes[at], bytes[at + 1]]) != CONSOLE_SUBSYSTEM {
        bytes[at..at + 2].copy_from_slice(&CONSOLE_SUBSYSTEM.to_le_bytes());
        fs::write(path, &bytes).map_err(|e| format!("无法写入 {}: {e}", path.display()))?;
    }
    Ok(())
}

/// Install the same executable under the `omp.exe` entry name.
pub fn install_omp_shim() -> Result<PathBuf, String> {
    let dir = omp_shim_dir().ok_or_else(|| "未找到 LOCALAPPDATA".to_string())?;
    fs::create_dir_all(&dir)
        .map_err(|e| format!("无法创建 {}: {e}", dir.display()))?;

    let executable = std::env::current_exe()
        .map_err(|e| format!("无法定位当前程序: {e}"))?;
    let target_exe = dir.join("omp.exe");
    let staged = dir.join("omp-new.exe");
    fs::copy(&executable, &staged)
        .map_err(|e| format!("无法准备 omp 入口: {e}"))?;
    force_console_subsystem(&staged)?;
    if target_exe.exists() {
        let previous = dir.join(format!("omp-previous-{}.exe", std::process::id()));
        fs::rename(&target_exe, &previous)
            .map_err(|e| format!("无法替换 omp 入口: {e}"))?;
        fs::rename(&staged, &target_exe).map_err(|e| {
            let _ = fs::rename(&previous, &target_exe);
            format!("无法安装 omp 入口: {e}")
        })?;
        let _ = fs::remove_file(previous);
    } else {
        fs::rename(&staged, &target_exe)
            .map_err(|e| format!("无法安装 omp 入口: {e}"))?;
    }
    for legacy in ["omp.cmd", "omp-main.ps1"] {
        let _ = fs::remove_file(dir.join(legacy));
    }

    let target = dir.to_string_lossy().to_string();
    let current = user_path_raw().unwrap_or_default();
    let present = current
        .split(';')
        .any(|entry| entry.trim().eq_ignore_ascii_case(&target));
    if !present {
        let next = if current.trim().is_empty() {
            target.clone()
        } else {
            format!("{target};{current}")
        };
        let status = Command::new("reg")
            .args([
                "add",
                "HKCU\\Environment",
                "/v",
                "Path",
                "/t",
                "REG_EXPAND_SZ",
                "/d",
                &next,
                "/f",
            ])
            .status()
            .map_err(|e| format!("无法写入用户 PATH: {e}"))?;
        if !status.success() {
            return Err("无法写入用户 PATH".to_string());
        }
    }
    Ok(dir)
}

/// OMP 自动加载 `<agent>/extensions` 下所有 `*.{ts,js}`，不只看 config 里登记的路径。
/// 旧版本备份留在这个目录会被一并加载：提示注入双份、自动保存触发两次、旧逻辑改回长文本。
/// 把它们移进 orzic-backup，保留现场但不再参与加载。
fn quarantine_stale_extensions(dir: &std::path::Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let backup = crate::config::backup_dir_for(dir);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let is_stale = name != "fusion-loop.ts"
            && name.starts_with("fusion-loop.")
            && (name.ends_with(".ts") || name.ends_with(".js"));
        if !is_stale || fs::create_dir_all(&backup).is_err() {
            continue;
        }
        let from = entry.path();
        let to = backup.join(&name);
        if fs::rename(&from, &to).is_err() {
            let _ = fs::copy(&from, &to).and_then(|_| fs::remove_file(&from));
        }
    }
}

pub fn install_extension() -> Result<Value, String> {
    let dir = omp_agent_dir().join("extensions");
    fs::create_dir_all(&dir)
        .map_err(|e| format!("无法创建 OMP 扩展目录 {}: {e}", dir.display()))?;
    quarantine_stale_extensions(&dir);
    let path = dir.join("fusion-loop.ts");
    write_text_atomic(&path, EXTENSION_SOURCE, None)?;

    let exe = current_exe_string();
    let info_path = omp_agent_dir().join("orzic-fusion-install.json");
    write_text_atomic(
        &info_path,
        &serde_json::to_string_pretty(&json!({
            "exe": exe,
            "installedAt": now_ms(),
        }))
        .map_err(|e| e.to_string())?,
        None,
    )?;

    let current = omp::cli_json(&["config", "get", "extensions"])?;
    let mut list = current
        .get("value")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let target = path.to_string_lossy().to_string();
    if !list.iter().any(|value| value.as_str() == Some(target.as_str())) {
        list.push(json!(target));
    }
    omp::cli_plain(&[
        "config",
        "set",
        "extensions",
        &serde_json::to_string(&Value::Array(list)).map_err(|e| e.to_string())?,
    ])?;

    // Presenters are opt-in in OMP; the extension's compact tool rows need this on.
    // An older OMP without the key must not fail the whole install.
    let presenters = omp::cli_plain(&[
        "config",
        "set",
        "extensionRenderers.transcriptPresenters",
        "true",
    ])
    .is_ok();

    let _ = route("", "default", "", Some("refresh"));

    let shim = install_omp_shim().map_err(|e| format!("扩展已登记，但 omp 入口安装失败：{e}"))?;

    Ok(json!({
        "installed": true,
        "registered": true,
        "extension": target,
        "exe": exe,
        "shim": shim.to_string_lossy(),
        "transcriptPresenters": presenters,
        "routeState": state_path().to_string_lossy(),
    }))
}

pub fn uninstall_extension() -> Result<Value, String> {
    let path = omp_agent_dir().join("extensions").join("fusion-loop.ts");
    let target = path.to_string_lossy().to_string();
    let current = omp::cli_json(&["config", "get", "extensions"])?;
    let list = current
        .get("value")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let next: Vec<Value> = list
        .into_iter()
        .filter(|value| value.as_str() != Some(target.as_str()))
        .collect();
    omp::cli_plain(&[
        "config",
        "set",
        "extensions",
        &serde_json::to_string(&Value::Array(next)).map_err(|e| e.to_string())?,
    ])?;
    if path.exists() {
        fs::remove_file(&path)
            .map_err(|e| format!("无法删除 {}: {e}", path.display()))?;
    }
    Ok(json!({ "removed": true, "extension": target }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules() -> RouteRules {
        RouteRules::default()
    }

    #[test]
    fn shim_copy_switches_pe_subsystem_to_console() {
        // Minimal PE32+ image: DOS header to 0x40, PE signature, COFF header,
        // then an optional header whose subsystem field sits at +68.
        let mut image = vec![0u8; 0x40 + 4 + 20 + 70];
        image[..2].copy_from_slice(b"MZ");
        image[0x3c..0x40].copy_from_slice(&0x40u32.to_le_bytes());
        image[0x40..0x44].copy_from_slice(b"PE\0\0");
        let optional = 0x40 + 24;
        image[optional..optional + 2].copy_from_slice(&0x20bu16.to_le_bytes());
        image[optional + 68..optional + 70].copy_from_slice(&2u16.to_le_bytes());
        let path = std::env::temp_dir().join(format!("orzic-shim-{}.exe", std::process::id()));
        std::fs::write(&path, &image).unwrap();
        force_console_subsystem(&path).unwrap();
        let patched = std::fs::read(&path).unwrap();
        assert_eq!(
            u16::from_le_bytes([patched[optional + 68], patched[optional + 69]]),
            3
        );
        assert_eq!(&patched[..2], b"MZ");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn shim_patch_rejects_non_pe_files() {
        let path = std::env::temp_dir().join(format!("orzic-notpe-{}.exe", std::process::id()));
        std::fs::write(&path, b"not a pe").unwrap();
        assert!(force_console_subsystem(&path).is_err());
        std::fs::remove_file(&path).unwrap();
    }
    #[test]
    fn reply_only_interrupts_without_authorizing_other_actions() {
        for text in [
            "这是自动保存存活测试。请仅回复测试就绪，不要运行工具或创建文件。",
            "只回复收到",
            "请仅回复收到，不要创建或修改文件",
            "请仅回复收到，不要运行工具，也不要创建文件",
            "请仅回复‘创建文件’",
        ] {
            for current in [None, Some("plan"), Some("execute")] {
                let decision = classify(text, current, false, &rules());
                assert_eq!(decision.mode, "execute", "{text}");
                assert_eq!(decision.source, "direct-response", "{text}");
            }
        }
        for text in [
            "创建文件后只回复文件名",
            "只回复收到，然后创建文件",
            "不要运行工具，但创建文件后只回复文件名",
            "示例：‘只回复收到’，请创建文件",
            "不要只回复收到，创建文件",
        ] {
            assert_ne!(classify(text, None, false, &rules()).source, "direct-response", "{text}");
        }
    }


    #[test]
    fn new_wish_starts_on_the_planner() {
        let decision = classify("帮我做一个登录页面，按这张截图的感觉来", None, false, &rules());
        assert_eq!(decision.mode, "plan");
        assert_eq!(decision.source, "wish-intent");
    }

    #[test]
    fn pure_question_executes_when_not_planning() {
        let decision = classify("为什么这个按钮不显示？", None, false, &rules());
        assert_eq!(decision.mode, "execute");
        assert_eq!(decision.source, "question");
    }

    #[test]
    fn question_during_planning_stays_on_planner() {
        let decision = classify("这个是什么意思？", Some("plan"), false, &rules());
        assert_eq!(decision.mode, "plan");
        assert_eq!(decision.source, "sticky-question");
    }

    #[test]
    fn bare_execute_after_planning_starts_the_run() {
        let decision = classify("那你执行。我要拿结果", Some("plan"), true, &rules());
        assert_eq!(decision.mode, "execute");
        assert_eq!(decision.source, "execute-intent");
    }

    #[test]
    fn bare_execute_question_stays_on_the_planner() {
        for text in ["这个怎么执行？", "什么时候执行", "执行失败怎么办"] {
            let decision = classify(text, Some("plan"), true, &rules());
            assert_eq!(decision.mode, "plan", "{text}");
            assert_eq!(decision.source, "sticky-question", "{text}");
        }
    }

    #[test]
    fn execute_word_with_new_wish_still_plans() {
        let decision = classify("开始执行吧，另外加一个性能优化", Some("plan"), true, &rules());
        assert_eq!(decision.mode, "plan");
        assert_eq!(decision.source, "new-wish");
    }

    #[test]
    fn negated_execute_stays_on_the_planner() {
        for text in ["不要执行", "别执行了"] {
            let decision = classify(text, Some("plan"), true, &rules());
            assert_eq!(decision.mode, "plan", "{text}");
        }
    }

    #[test]
    fn continuation_without_plan_does_not_escape_planning() {
        let decision = classify("继续执行", Some("plan"), false, &rules());
        assert_eq!(decision.mode, "plan");
        assert_eq!(decision.source, "plan-not-ready");
    }

    #[test]
    fn continuation_after_plan_switches_to_executor() {
        let decision = classify("继续执行", Some("plan"), true, &rules());
        assert_eq!(decision.mode, "execute");
    }

    #[test]
    fn negation_blocks_execution_phrase() {
        let decision = classify("先别执行，再评估一下", Some("execute"), true, &rules());
        assert_eq!(decision.mode, "plan");
        assert_eq!(decision.source, "replan");
    }

    #[test]
    fn code_blocks_are_masked() {
        let decision = classify("```\n开始执行\n```\n这是什么意思？", None, false, &rules());
        assert_eq!(decision.mode, "execute");
        assert_eq!(decision.source, "question");
    }

    #[test]
    fn new_wish_mid_execution_returns_to_planning() {
        let decision = classify("另外再加一个导出按钮", Some("execute"), true, &rules());
        assert_eq!(decision.mode, "plan");
        assert_eq!(decision.source, "new-wish");
    }

    #[test]
    fn explicit_command_wins() {
        assert_eq!(classify("/plan 直接做", Some("execute"), true, &rules()).mode, "plan");
        assert_eq!(classify("/exec 别规划了", Some("plan"), false, &rules()).mode, "execute");
    }

    #[test]
    fn ambiguous_message_keeps_the_current_mode() {
        let decision = classify("嗯，这个方向可以", Some("execute"), true, &rules());
        assert_eq!(decision.mode, "execute");
        assert_eq!(decision.source, "sticky");
    }

    #[test]
    fn handoff_continuation_recognises_resume_phrases() {
        assert!(handoff_continuation("接着上一个会话继续"));
        assert!(handoff_continuation("读项目快照，接着往下做"));
        assert!(handoff_continuation("看前面的会话记录，接着做"));
        assert!(handoff_continuation("读项目快照"));
        assert!(handoff_continuation("接着做"));
        assert!(!handoff_continuation("接着规划一下导出功能"));
        assert!(!handoff_continuation("把 export 命令实现一下"));
    }

    #[test]
    fn handoff_continuation_rejects_snapshot_development_requests() {
        assert!(!handoff_continuation("修改项目快照的生成格式"));
        assert!(!handoff_continuation("给接续快照加一个字段"));
        assert!(!handoff_continuation("继续修改项目快照的生成格式"));
        assert!(!handoff_continuation("读项目快照的生成实现"));
        assert!(!handoff_continuation("优化交接快照的排版"));
    }
}
