#!/usr/bin/env bun
/**
 * Patch the installed OMP bundle with Chinese advisor labels, command help,
 * activity status and settings UI. Advisor note bodies come from the model
 * and are controlled by ~/.omp/agent/WATCHDOG.md.
 *
 * OMP has no locale switch for these labels; they are literals in
 * dist/cli.js. The bundle cannot carry raw CJK literals: at render time they
 * come out double-encoded (UTF-8 bytes displayed as Latin-1), so every
 * replacement below is written as \uXXXX escapes. Advisor note bodies from
 * the transcript are unaffected.
 *
 * This file is the only implementation. `orzic-fusion.exe` embeds it with
 * include_str! and runs it through bun against the bundle the launcher really
 * loads (`POST /api/omp/advisor-zh`), so the console and the CLI share the
 * same rules, escaping, backup and lock behaviour.
 *
 * Advisor labels are applied as a group. Unmatched rules keep the upstream
 * text and are reported. Setting rules require the setting ID and exact UI
 * metadata in omp-zh-settings.json.
 *
 * Usage:
 *
 *   bun patch-omp-advisor-zh.mjs                 # apply
 *   bun patch-omp-advisor-zh.mjs --check         # report, no write
 *   bun patch-omp-advisor-zh.mjs --restore       # same-version backup
 *   bun patch-omp-advisor-zh.mjs --apply --bundle <cli.js> --json
 *
 * Updates are serialized, validated and staged next to the bundle. Before
 * replacing the bundle, re-check the version and the original file snapshot.
 */
import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";

// The desktop embeds the same data in the script it sends to Bun.
const { settings: settingsTranslations, display } = typeof EMBEDDED_SETTINGS_ZH === "undefined"
  ? JSON.parse(readFileSync(new URL("./omp-zh-settings.json", import.meta.url), "utf8"))
  : EMBEDDED_SETTINGS_ZH;

const argv = process.argv.slice(2);
const flags = new Set();
const options = { bundle: "", lockTimeoutMs: 5000 };
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--check" || arg === "--restore" || arg === "--apply" || arg === "--json") {
    flags.add(arg);
    continue;
  }
  if (arg === "--bundle" && index + 1 < argv.length) {
    options.bundle = argv[index + 1];
    index += 1;
    continue;
  }
  if (arg === "--lock-timeout-ms" && index + 1 < argv.length) {
    options.lockTimeoutMs = Number(argv[index + 1]) || options.lockTimeoutMs;
    index += 1;
    continue;
  }
  console.error(`未知参数：${arg}`);
  process.exit(2);
}

const jsonMode = flags.has("--json");
const action = flags.has("--restore") ? "restore" : flags.has("--check") ? "check" : "apply";

/** ASCII-only form of a replacement; CJK as \uXXXX so the bundle stays ASCII. */
const esc = (s) =>
  s.replace(/[^\x00-\x7F]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);

/** severity → Chinese measure word, used where the bundle builds a count row. */
const SEVERITIES = '{blocker:"个阻断",concern:"项关注",nit:"条提示",note:"条建议"}';

// Strict pack: advisor card labels. Every entry must match or already be
// applied, otherwise nothing is written.
const TARGETS = [
  {
    name: "卡片计数：N 条建议",
    from: ["a=[`${o.length} ${o.length===1?\"note\":\"notes\"}`]"],
    to: "a=[`${o.length} 条建议`]",
  },
  {
    name: "卡片计数：N 个阻断",
    from: ['n.fg("error",`${s} blocker${s===1?\"\":\"s\"}`)'],
    to: 'n.fg("error",`${s} 个阻断`)',
  },
  {
    name: "卡片标题：Advisor",
    from: ['status.info")} Advisor\\x1B[22m'],
    to: 'status.info")} 顾问\\x1B[22m',
  },
  {
    name: "折叠行：还有 N 条",
    from: ['`\\u2026 +${p} more ${p===1?"note":"notes"}`'],
    to: "`\\u2026 还有 ${p} 条`",
  },
  {
    name: "内联标题：Advisor",
    from: ['{t:i.size===1&&s?s:"Advisor",s:"dim"}'],
    to: '{t:i.size===1&&s?s:"顾问",s:"dim"}',
  },
  {
    name: "严重度计数行（正则）",
    // 19.2.1: a0n… / 19.3.0: pLn… — only the map name changes.
    re: /t\.push\(\{t:`\$\{([\w$]+)\} \$\{([\w$]+)\}\$\{\1===1\?"":"s"\}`,s:([\w$]+)\[\2\]\.style\}\)/,
    build: (m) =>
      "t.push({t:`${" +
      m[1] +
      "} ${(" +
      SEVERITIES +
      ")[" +
      m[2] +
      "]}`,s:" +
      m[3] +
      "[" +
      m[2] +
      "].style})",
    done: '{blocker:"个阻断"',
  },
  {
    name: "摘要计数：N 条建议 · N 个阻断（正则）",
    // 19.2.1: uQr(…) / 19.3.0: Mto(…) — only the helper name changes.
    re: /\[([\w$]+)\(([\w$]+)\.length,"note"\),\.\.\.([\w$]+)>0\?\[\1\(([\w$]+),"blocker"\)\]:\[\]\]/,
    build: (m) =>
      "[`${" +
      m[2] +
      ".length} 条建议`,..." +
      m[3] +
      ">0?[`${" +
      m[4] +
      "} 个阻断`]:[]]",
    done: "个阻断`]:[]",
  },
  { name: "严重度标签：Blocker", from: ['label:"Blocker",style:"error strong"'], to: 'label:"阻断",style:"error strong"' },
  { name: "严重度标签：Concern", from: ['label:"Concern",style:"warning strong"'], to: 'label:"关注",style:"warning strong"' },
  { name: "严重度标签：Nit", from: ['label:"Nit",style:"strong"'], to: 'label:"提示",style:"strong"' },
  { name: "严重度标签：Note", from: ['label:"Note",style:"strong"'], to: 'label:"备忘",style:"strong"' },
  { name: "会话标题：Advisor", from: ['name:"advisor",title:"Advisor"'], to: 'name:"advisor",title:"顾问"' },
];

// Soft pack: slash-command descriptions (English as it appears in the bundle,
// then Chinese) and status words. Unmatched entries are reported, not fatal.
const COMMAND_STRINGS = [
  ["Plan, run, inspect, import, and compare OMP-native security scans", "规划、运行、查看、导入并对比 OMP 原生安全扫描"],
  ["Open settings menu", "打开设置菜单"],
  ["Open provider setup", "打开服务商配置"],
  ["Toggle plan mode (agent plans before executing)", "切换规划模式（先规划再执行）"],
  ["Re-open the plan review for the latest plan (plan mode only)", "重新打开最近计划的审阅（仅规划模式）"],
  ["Toggle vibe mode (direct persistent fast/good worker sessions; read-only toolset)", "切换 vibe 模式（持久的快速/优质工作者会话，只读工具集）"],
  ["Toggle goal mode (persistent autonomous objective for this session)", "切换目标模式（本会话的持久自主目标）"],
  ["Have the agent interview you in chat, then set up goal mode", "让智能体在对话中访谈你，然后建立目标模式"],
  ["Queue a message for after the agent yields", "排队一条消息，等智能体空闲后发送"],
  ["Switch model for this session", "切换本会话的模型"],
  ["Toggle slow mode: flex tier on OpenAI/Google; on Anthropic, continue at low priority after the Claude session limit", "切换慢速模式：OpenAI/Google 用 flex 档；Anthropic 在 Claude 会话限额后以低优先级继续"],
  ["Toggle listing available skills in the system prompt (session only)", "切换是否在系统提示中列出可用技能（仅本会话）"],
  ["Toggle extended context windows", "切换扩展上下文窗口"],
  ["Toggle computer use for this session", "切换本会话的电脑操作"],
  ["Build (or reuse) an eval for an LLM flow, then hillclimb it unattended", "为 LLM 流程构建（或复用）评测，然后无人值守持续爬坡优化"],
  ["Arm, restart, or cancel a one-shot model handoff", "启用、重启或取消一次性模型交接"],
  ["Save and switch model presets (role models + thinking level)", "保存并切换模型预设（角色模型 + 思考强度）"],
  ["Toggle the advisor (a second model that reviews each turn and injects notes)", "切换顾问（第二个模型，每轮评审并注入建议）"],
  ["Export session to HTML file", "将会话导出为 HTML 文件"],
  ["Open this session's trace in the stats dashboard", "在统计面板中打开本会话的追踪"],
  ["Copy session transcript to clipboard (and write LLM request JSON to tmp)", "复制会话记录到剪贴板（并把 LLM 请求 JSON 写入临时文件）"],
  ["Share session via an encrypted link (share server or secret gist)", "通过加密链接分享会话（分享服务器或私密 gist）"],
  ["Share this session live via a relay", "通过中继实时共享本会话"],
  ["Toggle browser eval-prelude headless vs visible mode", "切换浏览器 eval 前导的无头/可见模式"],
  ["Pick text or code from the conversation to copy", "从对话中选择文本或代码复制"],
  ["Open the last link from the conversation in your browser (or pick one with /copy)", "在浏览器中打开对话里的最后一个链接（或用 /copy 选择）"],
  ["Commit only the changes this agent and its subagents made", "只提交本智能体及其子代理做出的改动"],
  ["Manage SSH hosts (add, list, remove)", "管理 SSH 主机（添加、列出、删除）"],
  ["Start a new session", "开始新会话"],
  ["Reset provider stream state without changing the local transcript", "重置服务商流状态，不改本地记录"],
  ["Clear the conversation context in place, keeping the session", "就地清空对话上下文，保留会话"],
  ["Delete the current session and start a new one", "删除当前会话并开始新会话"],
  ["Manually compact the session context", "手动压缩会话上下文"],
  ["Drop heavy content from context (tool results, large blocks)", "从上下文丢弃重内容（工具结果、大块内容）"],
  ["Compact in the background with a handoff summary (alias for /compact handoff)", "后台压缩并生成交接摘要（/compact handoff 的别名）"],
  ["Resume a different session", "恢复另一个会话"],
  ["Pin or unpin a session at the top of the resume list", "将会话置顶或取消置顶于恢复列表"],
  ["Unpin a session from the top of the resume list", "从恢复列表顶部取消置顶"],
  ["Ask a side question, or browse this session's BTW history", "提一个旁支问题，或浏览本会话的 BTW 历史"],
  ["Run a full background agent on tangential work", "为支线工作运行完整的后台智能体"],
  ["Forge a TTSR rule from a complaint to stop a recurring behavior", "根据一次抱怨生成 TTSR 规则，阻止重复行为"],
  ["Detect and fix project diagnostics with weighted parallel subagents", "用加权并行子代理检测并修复项目诊断问题"],
  ["Retry the last failed agent turn", "重试上一次失败的智能体回合"],
  ["Open debug tools selector", "打开调试工具选择器"],
  ["Inspect and operate memory maintenance", "查看并操作记忆维护"],
  ["Rename the current session (omit title to generate)", "重命名当前会话（省略标题则自动生成）"],
  ["Restart omp with the same launch flags, resuming this session and its running subagents", "用相同启动参数重启 omp，恢复本会话及其运行中的子代理"],
  ["Force next turn to use a specific tool", "强制下一回合使用指定工具"],
  ["Start Codex-backed realtime voice mode", "启动基于 Codex 的实时语音模式"],
  ["Start or stop recording this screen to a replayable file (omp play)", "开始或停止录屏为可回放文件（omp play）"],
  ["Freeze all agents (main, subagents, advisor) until resumed", "冻结所有智能体（主、子代理、顾问）直到恢复"],
  ["Forget every file and folder approval Ask and remember has recorded", "清除 Ask 记录的所有文件与目录批准"],
  ["Quit the application", "退出应用"],
  ["Manage marketplace plugin sources and installed plugins", "管理插件市场来源与已安装插件"],
  ["View and manage installed plugins", "查看并管理已安装插件"],
  ["Reload plugin skills, commands, agents, and MCP (restart for extension hooks/tools)", "重新加载插件技能、命令、代理与 MCP（扩展挂钩/工具需重启）"],
  ["View or modify the agent's todo list", "查看或修改智能体的待办列表"],
  ["Session management commands", "会话管理命令"],
  ["Show async background jobs status", "显示后台异步任务状态"],
  ["Show provider usage and limits", "显示服务商用量与限额"],
  ["Launch the local stats dashboard", "启动本地统计面板"],
  ["Show changelog entries", "显示更新日志"],
  ["Show all keyboard shortcuts", "显示所有键盘快捷键"],
  ["Show tools currently visible to the agent", "显示智能体当前可见的工具"],
  ["Browse context usage and detailed content", "浏览上下文用量与详细内容"],
  ["Open Extension Control Center dashboard", "打开扩展控制中心面板"],
  ["Open the agents hub (per-agent model, prewalk, and advisor)", "打开代理中心（每个代理的模型、预走与顾问）"],
  ["Open the git UI (split diff viewer, staging, commit composer)", "打开 git 界面（分屏差异、暂存、提交编辑器）"],
  ["Open a session local:// file in $EDITOR (picker when no name given)", "用 $EDITOR 打开会话 local:// 文件（未给名称时选择）"],
  ["Open the live Agent Hub (subagents, including finished ones)", "打开实时 Agent Hub（子代理，含已完成的）"],
  ["Rewind to a previous message in a new session, keeping this one unchanged", "回退到某条旧消息并开新会话，保持当前会话不变"],
  ["Fork this session, or open it in a multiplexer pane or window", "分叉本会话，或在复用器窗格/窗口中打开"],
  ["Navigate session tree (switch branches)", "浏览会话树（切换分支）"],
  ["Manage MCP servers (add, list, remove, test)", "管理 MCP 服务（添加、列出、删除、测试）"],
  ["Search, install, and update registry skills; review learned skills", "搜索、安装并更新注册表技能；查看已学习技能"],
  ["Create an immutable security scan plan", "创建不可变的安全扫描计划"],
  ["Start a planned or newly planned native scan", "启动已计划或新计划的原生扫描"],
  ["Show native scan operation status", "显示原生扫描运行状态"],
  ["Cancel a running native scan", "取消正在运行的原生扫描"],
  ["List stored project security scans", "列出已存储的项目安全扫描"],
  ["Render a scan or security:// resource", "呈现扫描或 security:// 资源"],
  ["Import SARIF or a Codex Security bundle", "导入 SARIF 或 Codex Security 包"],
  ["Export a canonical bundle, SARIF, or report", "导出规范包、SARIF 或报告"],
  ["Validate one finding with OMP-native tools", "用 OMP 原生工具校验单个发现项"],
  ["Compare finding lineage across two scans", "对比两次扫描的发现项谱系"],
  ["Set a finding disposition with rationale", "设置发现项处置及理由"],
  ["Configure sign-in and web search providers", "配置登录与网页搜索服务商"],
  ["Set or replace the goal", "设置或替换目标"],
  ["Show current goal details", "显示当前目标详情"],
  ["Pause the current goal", "暂停当前目标"],
  ["Resume a paused goal", "恢复已暂停的目标"],
  ["Drop the current goal", "放弃当前目标"],
  ["Adjust the token budget", "调整 token 预算"],
  ["Flex tier, or Anthropic low priority at the session limit (auto)", "flex 档；Anthropic 在会话限额时转为低优先级（自动）"],
  ["Standard service; stop Anthropic low priority", "标准服务；停止 Anthropic 低优先级"],
  ["Show slow mode status", "显示慢速模式状态"],
  ["List skills in the prompt for this session", "在本会话提示词中列出技能"],
  ["Omit the skills listing for this session", "本会话不列出技能"],
  ["Show skill listing status", "显示技能列表状态"],
  ["Enable larger context windows", "启用更大的上下文窗口"],
  ["Use default or standard-pricing context windows", "使用默认或标准计价的上下文窗口"],
  ["Show extended context status", "显示扩展上下文状态"],
  ["Return to the planning model and re-arm the handoff (default prewalk.from \\u2192 prewalk.into)", "回到规划模型并重新启用交接（默认 prewalk.from \\u2192 prewalk.into）"],
  ["Cancel this session's handoff without changing the active model", "取消本会话的交接，不改变当前模型"],
  ["List saved presets", "列出已保存的预设"],
  ["Save the current role models and thinking level", "保存当前角色模型与思考强度"],
  ["Apply a saved preset", "应用已保存的预设"],
  ["Delete a saved preset", "删除已保存的预设"],
  ["Enable the advisor", "启用顾问"],
  ["Disable the advisor", "停用顾问"],
  ["Show advisor status", "显示顾问状态"],
  ["Copy the advisor's transcript to clipboard", "复制顾问的会话记录到剪贴板"],
  ["Open the advisor configuration editor (TUI)", "打开顾问配置编辑器（TUI）"],
  ["Write a zip with the main transcript, LLM request JSON, and one file per subagent", "写出包含主会话记录、LLM 请求 JSON 及每个子代理一个文件的 zip"],
  ["Write a zip of anonymized session JSONL (contents redacted, metadata kept) plus subagents", "写出匿名化会话 JSONL（内容脱敏、保留元数据）加子代理的 zip"],
  ["Share a read-only link (guests can watch, not prompt)", "分享只读链接（访客可观看，不能提问）"],
  ["List active local Collab hosts (no links; use `omp collab link`)", "列出本地活动协作主机（不含链接；用 `omp collab link`）"],
  ["Show link + participants", "显示链接与参与者"],
  ["Stop sharing", "停止共享"],
  ["Switch to headless mode", "切换到无头模式"],
  ["Switch to visible mode", "切换到可见模式"],
  ["Add an SSH host", "添加 SSH 主机"],
  ["List all configured SSH hosts", "列出所有已配置的 SSH 主机"],
  ["Remove an SSH host", "删除 SSH 主机"],
  ["Show help message", "显示帮助信息"],
  ["Strip tool results + large blocks (default)", "去掉工具结果与大块内容（默认）"],
  ["Strip image blocks", "去掉图像块"],
  ["Drop all thinking blocks", "丢弃所有思考块"],
  ["Show current memory injection payload", "显示当前记忆注入内容"],
  ["Show memory backend statistics", "显示记忆后端统计"],
  ["Run memory backend diagnostics", "运行记忆后端诊断"],
  ["Show pending memory deltas awaiting consolidation", "显示等待合并的待处理记忆增量"],
  ["Run memory consolidation now", "立即运行记忆合并"],
  ["Clear persisted memory data and artifacts", "清除持久化记忆数据与产物"],
  ["Alias for clear", "clear 的别名"],
  ["Enqueue memory consolidation maintenance", "将记忆合并维护加入队列"],
  ["Alias for enqueue", "enqueue 的别名"],
  ["List mental models on the active bank", "列出当前记忆库中的心智模型"],
  ["Show one mental model (id required)", "显示单个心智模型（需要 id）"],
  ["Refresh auto-refresh models bank-wide, or one model by id", "刷新全库自动刷新的模型，或按 id 刷新一个"],
  ["Diff the change history of a mental model", "对比某个心智模型的历史变更"],
  ["Create any built-in mental models that are missing", "创建缺失的内置心智模型"],
  ["Delete a mental model from the bank (id required)", "从记忆库删除心智模型（需要 id）"],
  ["Re-pull the cached <mental_models> block", "重新拉取缓存的 <mental_models> 块"],
  ["Add a marketplace source", "添加插件市场来源"],
  ["Remove a marketplace source", "删除插件市场来源"],
  ["Update marketplace catalog(s)", "更新插件市场目录"],
  ["List configured marketplaces", "列出已配置的插件市场"],
  ["Browse available plugins", "浏览可用插件"],
  ["Install a plugin (interactive browser if no args)", "安装插件（无参数时打开交互浏览）"],
  ["Uninstall a plugin (selector if no args)", "卸载插件（无参数时打开选择器）"],
  ["List installed marketplace plugins", "列出已安装的市场插件"],
  ["Upgrade outdated plugins", "升级过期的插件"],
  ["Show usage guide", "显示用法指南"],
  ["List all installed plugins (npm + marketplace)", "列出所有已安装插件（npm + marketplace）"],
  ["Enable an installed plugin", "启用已安装插件"],
  ["Disable an installed plugin", "停用已安装插件"],
  ["Open todos in $EDITOR (Markdown round-trip)", "用 $EDITOR 打开待办（Markdown 往返）"],
  ["Copy todos as Markdown to clipboard", "以待办 Markdown 复制到剪贴板"],
  ["Show every phase and task in the HUD", "在 HUD 中展开所有阶段与任务"],
  ["Restore the bounded HUD preview", "恢复有界的 HUD 预览"],
  ["Write todos as Markdown to a file (default: TODO.md)", "将待办写为 Markdown 文件（默认 TODO.md）"],
  ["Replace todos from a Markdown file (default: TODO.md)", "从 Markdown 文件替换待办（默认 TODO.md）"],
  ["Append a task; phase fuzzy-matched or auto-created", "追加任务；阶段模糊匹配或自动创建"],
  ["Mark task in_progress (fuzzy-matched)", "将任务标记为进行中（模糊匹配）"],
  ["Mark task/phase/all completed (fuzzy-matched)", "将任务/阶段/全部标记为完成（模糊匹配）"],
  ["Mark task/phase/all abandoned (fuzzy-matched)", "将任务/阶段/全部标记为放弃（模糊匹配）"],
  ["Remove task/phase/all (fuzzy-matched)", "删除任务/阶段/全部（模糊匹配）"],
  ["Show session info and stats", "显示会话信息与统计"],
  ["Delete current session and return to selector", "删除当前会话并返回选择器"],
  ["Pin a stored OAuth account to the current provider for this session", "为本会话将已存 OAuth 账号固定到当前服务商"],
  ["Show full, untruncated command lines", "显示完整未截断的命令行"],
  ["Cancel a running background job", "取消运行中的后台任务"],
  ["Spend a saved provider rate-limit reset", "使用已保存的服务商速率限制重置"],
  ["Show complete changelog", "显示完整更新日志"],
  ["Show the last N releases (default 1)", "显示最近 N 个版本（默认 1）"],
  ["Open the fork in a new terminal pane", "在新终端窗格中打开分叉"],
  ["Open the fork in a new multiplexer window", "在新复用器窗口中打开分叉"],
  ["Alias for window", "window 的别名"],
  ["Add a new MCP server", "添加新的 MCP 服务"],
  ["List all configured MCP servers", "列出所有已配置的 MCP 服务"],
  ["Remove an MCP server", "删除 MCP 服务"],
  ["Test connection to a server", "测试与服务的连接"],
  ["Reauthorize OAuth for a server", "重新授权服务的 OAuth"],
  ["Remove OAuth auth from a server", "移除服务的 OAuth 授权"],
  ["Enable an MCP server", "启用 MCP 服务"],
  ["Disable an MCP server", "停用 MCP 服务"],
  ["Reconnect to a specific MCP server", "重新连接指定 MCP 服务"],
  ["Force reload MCP runtime tools", "强制重新加载 MCP 运行时工具"],
  ["List available resources from connected servers", "列出已连接服务提供的资源"],
  ["List available prompts from connected servers", "列出已连接服务提供的提示词"],
  ["Show notification capabilities and subscriptions", "显示通知能力与订阅"],
  ["Search the skill registry", "搜索技能注册表"],
  ["Install registry skills", "安装注册表技能"],
  ["List installed registry skills", "列出已安装的注册表技能"],
  ["Update registry skills within their ranges", "在允许范围内更新注册表技能"],
  ["Review learned (auto-learn) skills and their provenance", "查看已学习（自动学习）技能及其来源"],
  ["Delete a learned skill", "删除已学习技能"],
  ["Toggle builtin autoresearch mode, or pass off / clear, or a goal message.", "切换内置自动研究模式；可传 off / clear，或给一个目标消息。"],
  ["Join a shared collab session", "加入共享的协作会话"],
  ["Leave the collab session", "离开协作会话"],
  ["Move the current session to a different directory", "将当前会话移动到其他目录"],
  ["Move this session into a new worktree, changes included", "将会话移入新的工作树（含改动）"],
  ["Add a workspace directory to this session (multi-root)", "为本会话添加工作区目录（多根）"],
  ["Remove a workspace directory from this session", "从本会话移除工作区目录"],
  ["List this session's workspace directories", "列出本会话的工作区目录"],
  ["Exit the application", "退出程序"],
  ["Login with OAuth provider", "用 OAuth 服务商登录"],
  ["Logout from OAuth provider", "退出 OAuth 服务商登录"],
];

// Status words and hints shown around the transcript.
const STATUS_STRINGS = [
  ["Working\\u2026", "处理中\\u2026"],
  ["Thinking\\u2026", "思考中\\u2026"],
  ["Loading\\u2026", "加载中\\u2026"],
  ["Saving\\u2026", "保存中\\u2026"],
  ["Starting\\u2026", "启动中\\u2026"],
  ["Verifying\\u2026", "校验中\\u2026"],
  ["Sending\\u2026", "发送中\\u2026"],
  ["Submitting\\u2026", "提交中\\u2026"],
  ["Staging\\u2026", "暂存中\\u2026"],
  ["Generating\\u2026", "生成中\\u2026"],
  ["Refreshing\\u2026", "刷新中\\u2026"],
  ["Transcribing\\u2026", "转写中\\u2026"],
  ["to change thinking effort", "切换思考强度"],
];

// Commands declared as classes use `description="..."` instead of a
// `description:"..."` field.
const CLASS_STRINGS = [
  ["Generate a prompt to iterate on CI failures until the branch is green", "生成提示词，反复迭代 CI 失败直到分支变绿"],
  ["Launch interactive code review", "启动交互式代码审查"],
  ["Annotate a diff or text from a file, prompt, latest reply, or session", "为文件、提示词、最近回复或会话中的差异与文本添加批注"],
];

const SOFT_TARGETS = [
  ...COMMAND_STRINGS.map(([english, chinese]) => ({
    name: `命令说明：${english.slice(0, 40)}`,
    from: [`description:"${english}"`],
    to: `description:"${chinese}"`,
    soft: true,
  })),
  ...CLASS_STRINGS.map(([english, chinese]) => ({
    name: `内置命令：${english.slice(0, 40)}`,
    from: [`description="${english}"`],
    to: `description="${chinese}"`,
    soft: true,
  })),
  ...STATUS_STRINGS.map(([english, chinese]) => ({
    name: `状态词：${english}`,
    from: [`"${english}"`],
    to: `"${chinese}"`,
    soft: true,
  })),
];

const ALL_TARGETS = [...TARGETS, ...SOFT_TARGETS];

function patchSoftTargets(source, targets) {
  const replacements = new Map();
  const groups = new Map();
  for (const target of targets) {
    if (!target.soft) continue;
    const [from] = target.from;
    const split = from.indexOf('"') + 1;
    const prefix = from.slice(0, split);
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push(from.slice(split));
    replacements.set(from, esc(target.to));
  }
  if (!replacements.size) return source;
  const quote = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = [...groups].map(([prefix, choices]) =>
    `${quote(prefix)}(?:${choices.map(quote).join("|")})`).join("|");
  return source.replace(new RegExp(pattern, "g"), (match) => replacements.get(match));
}

const SETTINGS_TABS = [
  ["appearance", "Appearance", "Theme, composer, status line and how the transcript renders.", "外观", "主题、输入框、状态栏和会话记录的显示方式。"],
  ["model", "Model", "Thinking, sampling, the system prompt, retries and the helper models.", "模型", "思考、采样、系统提示词、重试和辅助模型。"],
  ["interaction", "Interaction", "Input, approvals, notifications, speech and what happens at startup.", "交互", "输入、审批、通知、语音和启动行为。"],
  ["context", "Context", "What the model sees, and when and how the conversation compacts.", "上下文", "模型能看到的内容，以及会话压缩的时机和方式。"],
  ["memory", "Memory", "What omp remembers across sessions and where it keeps it.", "记忆", "OMP 跨会话保留的内容及其存储位置。"],
  ["files", "Files", "How files are read, summarized and edited, and the language servers.", "文件", "文件读取、摘要、编辑和语言服务器。"],
  ["shell", "Shell", "The bash tool and the eval runtimes.", "命令行", "Bash 工具和 eval 运行时。"],
  ["tools", "Tools", "Which tools the model has, their limits and the external integrations.", "工具", "模型可用的工具、工具限制和外部集成。"],
  ["tasks", "Tasks", "Modes, subagents, isolation and custom commands.", "任务", "模式、子代理、隔离和自定义命令。"],
  ["providers", "Providers", "Services, provider protocols, timeouts and privacy.", "提供商", "服务、提供商协议、超时和隐私。"],
];

// The terminal renderer builds its own title, preview and keyboard help.
const SETTINGS_HINTS = 'a=`${b7(e,["left","right"])} to switch tabs`,l=`${i} to close`;if(Zz(t))return`${o} to change \\xB7 ${s} to jump tabs \\xB7 ${i} to exit search`;if(n?.body)return`${s} to switch tabs \\xB7 ${l}`;if(n?.sectionFocus)return`${tK(e,"select.up")}/${tK(e,"select.down")} to jump sections \\xB7 ${s}/${o} to settings \\xB7 ${a} \\xB7 ${l}`;let c=r.length>=2?`${s} to jump sections \\xB7 ${a}`:`${s} to switch tabs`;return`${o}/${b7(e,["space"])} to change \\xB7 ${c} \\xB7 Type to search \\xB7 ${l}`}';
const SETTINGS_HINT_LABELS = [
  ["to switch tabs", "切换页签"],
  ["to close", "关闭"],
  ["to change", "修改"],
  ["to jump tabs", "切换页签"],
  ["to exit search", "退出搜索"],
  ["to jump sections", "切换分组"],
  ["to settings", "进入设置项"],
  ["Type to search", "输入即搜索"],
];

const SETTINGS_PANEL = [
  ...SETTINGS_TABS.map(([id, label, lead, newLabel, newLead]) => [
    `页签 ${id}`,
    `${id}:{label:"${label}",lead:"${lead}"}`,
    `${id}:{label:"${newLabel}",lead:"${newLead}"}`,
  ]),
  ["面板标题", '"prefs",{title:"omp settings",pages:', '"prefs",{title:"OMP 设置",pages:'],
  ["搜索框", 'placeholder:"Search settings"', 'placeholder:"搜索设置"'],
  ["搜索空结果", '"No settings available":"No matching settings"', '"没有可用设置":"没有匹配的设置"'],
  ["终端面板标题", 'return{title:"Settings",values:', 'return{title:"设置",values:'],
  ["终端设置预览", 'n.fg("muted","Preview:"),...m]:[]', 'n.fg("muted","预览："),...m]:[]'],
  ["终端设置快捷键", SETTINGS_HINTS, SETTINGS_HINT_LABELS.reduce(
    (text, [english, chinese]) => text.replaceAll(english, chinese), SETTINGS_HINTS)],
].map(([name, from, to]) => [name, from, esc(to)]);

/** Match exactly the expected original or translated fragments inside the scope. */
function findSettingPatch(scope, offset, from, to, copies = 1) {
  const positions = (fragment) => {
    const matches = [];
    for (let index = scope.indexOf(fragment); index >= 0; index = scope.indexOf(fragment, index + fragment.length)) {
      matches.push(offset + index);
      if (matches.length > copies) break;
    }
    return matches;
  };
  const original = positions(from);
  const translated = positions(to);
  if (original.length === copies && !translated.length) {
    return original.map((start) => ({ start, end: start + from.length, to }));
  }
  return !original.length && translated.length === copies ? true : null;
}

function planSettings(source) {
  const changes = [];
  const unmatched = [];
  const partial = [];
  let translated = 0;
  let total = 0;
  let pending = 0;
  const completedOptions = new Set();
  const record = (name, patches, gaps) => {
    total++;
    if (patches === true) translated++;
    else if (patches) {
      changes.push(...patches);
      pending++;
    } else unmatched.push(name);
    if (patches && gaps) partial.push(name);
  };
  for (const [ids, rules] of display.options) {
    let covered = true;
    for (const [name, from, to, copies = 1] of rules) {
      const patches = findSettingPatch(source, 0, from, esc(to), copies);
      record(name, patches, false);
      covered &&= patches === true;
    }
    if (covered) for (const id of ids) completedOptions.add(id);
  }

  // The minifier may rename the schema registration function between releases.
  // Identify it by a stable setting ID and bound matches to one registration.
  const definitions = [...source.matchAll(/(?<![\w$])([\w$]+)\(\{id:"([\w.-]+)",/g)];
  const registrars = definitions.filter((match) => match[2] === "update.auto");
  if (registrars.length === 1) {
    const registrar = registrars[0][1];
    const entries = new Map();
    for (const [index, match] of definitions.entries()) {
      if (match[1] !== registrar) continue;
      const start = match.index + match[0].length - 1;
      const end = Math.min(definitions[index + 1]?.index ?? source.length, start + 16_384);
      const scope = source.slice(start, end);
      const id = match[2];
      const rule = Object.hasOwn(settingsTranslations, id) ? settingsTranslations[id] : null;
      if (!rule && !scope.includes(',ui:{tab:"')) continue;
      let patch = null;
      if (rule) {
        const [from, previous] = rule;
        const description = Object.hasOwn(display.descriptions, id) ? display.descriptions[id] : null;
        const to = description ? previous.replace(/get description\(\)\{return`[^`]+`\}/,
          () => `get description(){return\`${esc(description)}\`}`) : previous;
        patch = findSettingPatch(scope, start, from, to);
        if (!patch) {
          for (const older of rule.slice(3)) {
            if (older) {
              patch = findSettingPatch(scope, start, older, to);
              if (patch) break;
            }
          }
        }
        if (!patch && description) patch = findSettingPatch(scope, start, previous, to);
      }
      entries.set(id, entries.has(id) ? [null, 0] : [patch, rule?.[2]]);
    }
    for (const [id, [patch, gaps]] of entries) {
      record(id, patch, gaps && !completedOptions.has(id));
    }
  } else {
    unmatched.push("设置注册表");
  }
  for (const [name, from, to] of SETTINGS_PANEL) {
    record(name, findSettingPatch(source, 0, from, to), false);
  }
  for (const [name, from, to, copies = 1] of display.panel) {
    record(name, findSettingPatch(source, 0, from, esc(to), copies), false);
  }
  const status = { translated, total, pending, unmatched, partial };
  const menu = { translated: 0, total: display.commands.length, pending: 0, unmatched: [] };
  for (const [name, from, to, copies = 1] of display.commands) {
    const patches = findSettingPatch(source, 0, from, esc(to), copies);
    if (patches === true) menu.translated++;
    else if (patches) {
      changes.push(...patches);
      menu.pending++;
    } else menu.unmatched.push(name);
  }
  return { changes, status, menu };
}

function patchSettings(source, changes) {
  const pieces = [];
  let cursor = 0;
  for (const { start, end, to } of changes.sort((a, b) => a.start - b.start)) {
    if (start < cursor) throw new PatchError("plan", "设置汉化规则范围重叠，未写入 bundle。");
    pieces.push(source.slice(cursor, start), to);
    cursor = end;
  }
  pieces.push(source.slice(cursor));
  return pieces.join("");
}

// Bun's copyFileSync rejects paths that still contain `..` segments, and the
// launcher resolves the CLI as `<shim>/../install/...`, so normalize first.
const requestedBundle = options.bundle
  ? resolvePath(options.bundle)
  : join(
      process.env.BUN_INSTALL || join(homedir(), ".bun"),
      "install",
      "global",
      "node_modules",
      "@oh-my-pi",
      "pi-coding-agent",
      "dist",
      "cli.js",
    );
const bundle = existsSync(requestedBundle) ? realpathSync(requestedBundle) : requestedBundle;
const packageFile = join(dirname(bundle), "..", "package.json");
const backup = `${bundle}.zh-backup`;
const backupVersionFile = `${backup}.version`;
const lockFile = `${bundle}.zh-lock`;
const stagingFile = `${bundle}.zh-staging-${process.pid}`;
// Test hook: pause right before the pre-commit checks so a caller can prove a
// concurrent edit is detected. Never set by the console.
const commitDelayMs = Number(process.env.OMP_ZH_COMMIT_DELAY_MS || 0);

const doneFragment = (target) => esc(target.done ?? target.to);
const isDone = (source, target) => source.includes(doneFragment(target));

/** First replacement candidate present in the source, or null. */
function matchOf(text, target) {
  if (target.re) return target.re.test(text) ? target.re : null;
  return target.from.find((candidate) => text.includes(candidate)) ?? null;
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

class PatchError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

function readVersion() {
  if (!existsSync(packageFile)) {
    throw new PatchError("no-package", `bundle 缺少 package.json：${packageFile}`);
  }
  return JSON.parse(readFileSync(packageFile, "utf8")).version ?? "unknown";
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Serialize operations on one bundle. Stale locks older than two minutes are taken over. */
function withLock(body) {
  const deadline = Date.now() + Math.max(200, options.lockTimeoutMs);
  for (;;) {
    try {
      const fd = openSync(lockFile, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const age = existsSync(lockFile) ? Date.now() - statSync(lockFile).mtimeMs : 0;
      if (age > 120_000) {
        try {
          unlinkSync(lockFile);
        } catch {
          /* another process took it first */
        }
        continue;
      }
      if (Date.now() > deadline) {
        throw new PatchError("busy", "另一个顾问汉化操作正在进行，请稍后重试。");
      }
      sleep(100);
    }
  }
  try {
    return body();
  } finally {
    try {
      unlinkSync(lockFile);
    } catch {
      /* already gone */
    }
  }
}

/** Write the whole staged file, flush it, and verify it landed byte-for-byte. */
function writeStaging(content) {
  const fd = openSync(stagingFile, "w");
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const written = readFileSync(stagingFile);
  if (sha256(written) !== sha256(Buffer.from(content, "utf8"))) {
    throw new PatchError("stage-mismatch", "暂存结果校验失败，未写入 bundle。");
  }
}

/** Replace the bundle with the staged copy in one rename. */
function commit(before) {
  const now = readFileSync(bundle);
  if (sha256(now) !== before.hash) {
    throw new PatchError("changed", "bundle 在提交前被其他进程修改，已放弃写入。", {
      expected: before.hash,
      actual: sha256(now),
    });
  }
  const versionNow = readVersion();
  if (versionNow !== before.version) {
    throw new PatchError("changed", `bundle 版本在提交前变化（${before.version} → ${versionNow}），已放弃写入。`);
  }
  try {
    renameSync(stagingFile, bundle);
  } catch (error) {
    throw new PatchError("locked", `无法替换 bundle（${error.code || error.message}）。OMP 正在运行时会占用该文件，请关闭后重试。`);
  }
}

function plan(source) {
  // A matching English anchor takes precedence over a shared Chinese label.
  const pending = [];
  const done = [];
  const unmatched = [];
  for (const target of ALL_TARGETS) {
    if (matchOf(source, target) !== null) pending.push(target);
    else if (isDone(source, target)) done.push(target);
    else unmatched.push(target);
  }
  const strictUnmatched = unmatched.filter((target) => !target.soft);
  return { done, pending, unmatched, strictUnmatched };
}

function counts({ done }, menu) {
  const strict = done.filter((target) => !target.soft).length;
  return {
    strict, strictTotal: TARGETS.length,
    soft: done.length - strict + menu.translated,
    softTotal: SOFT_TARGETS.length + menu.total,
  };
}

function coverageMessage(count, settings) {
  return `卡片 ${count.strict}/${count.strictTotal}，命令与状态 ${count.soft}/${count.softTotal}，设置 ${settings.translated}/${settings.total}`;
}

function applyAction() {
  const version = readVersion();
  return withLock(() => {
    if (!existsSync(bundle)) throw new PatchError("missing", `未找到 OMP bundle：${bundle}`);
    const raw = readFileSync(bundle);
    const before = { hash: sha256(raw), version };
    const source = raw.toString("utf8");
    const beforeRules = plan(source);
    const advisorDrift = beforeRules.strictUnmatched.length > 0;
    const applicable = (target) => target.soft || !advisorDrift;
    const pending = beforeRules.pending.filter(applicable);
    const settings = planSettings(source);

    const unpatched = (rules, menu) => [
      ...rules.unmatched.map((target) => target.name),
      ...rules.pending.filter((target) => !applicable(target)).map((target) => target.name),
      ...menu.unmatched,
    ];
    if (!pending.length && !settings.changes.length) {
      const now = counts(beforeRules, settings.menu);
      const remaining = unpatched(beforeRules, settings.menu);
      const partial = remaining.length > 0 || settings.status.unmatched.length > 0;
      return {
        ok: !advisorDrift,
        code: advisorDrift ? "drift" : partial ? "partial" : "already",
        action,
        version,
        bundle,
        applied: 0,
        total: TARGETS.length,
        already: now.strict,
        strict: now,
        settings: settings.status,
        unmatched: remaining,
        message: advisorDrift
          ? `有 ${beforeRules.strictUnmatched.length} 条顾问卡片规则与当前 OMP 文案不匹配。`
          : `${coverageMessage(now, settings.status)}。`,
      };
    }
    let patched = settings.changes.length ? patchSettings(source, settings.changes) : source;
    patched = patchSoftTargets(patched, pending);
    for (const target of pending) {
      if (target.soft) continue;
      if (target.re) {
        const global = new RegExp(target.re.source, target.re.flags.includes("g") ? target.re.flags : `${target.re.flags}g`);
        patched = patched.replace(global, (...args) => esc(target.build(args)));
        continue;
      }
      const match = matchOf(patched, target);
      if (!match) continue;
      // Same description can be registered more than once (CLI + TUI, or two
      // namespaces); replace every occurrence so no English copy survives.
      patched = patched.split(match).join(esc(target.to));
    }
    const check = plan(patched);
    const left = check.pending.filter(applicable);
    if (check.strictUnmatched.length !== beforeRules.strictUnmatched.length || left.length) {
      throw new PatchError("plan", "顾问卡片、命令或状态规则的结果校验未通过，未写入 bundle。");
    }
    const verified = planSettings(patched);
    const verifiedSettings = verified.status;
    if (verified.changes.length ||
        verifiedSettings.translated !== settings.status.translated + settings.status.pending ||
        verified.menu.translated !== settings.menu.translated + settings.menu.pending) {
      throw new PatchError("plan", "设置或命令界面文案的结果校验未通过，未写入 bundle。");
    }

    const backupVersion = existsSync(backupVersionFile) ? readFileSync(backupVersionFile, "utf8").trim() : "";
    if (!existsSync(backup) || backupVersion !== version) {
      copyFileSync(bundle, backup);
      writeFileSync(backupVersionFile, version);
    }

    writeStaging(patched);
    if (commitDelayMs > 0) sleep(commitDelayMs);
    commit(before);

    const now = counts(check, verified.menu);
    const remaining = unpatched(check, verified.menu);
    return {
      ok: true,
      code: remaining.length || verifiedSettings.unmatched.length ? "partial" : "applied",
      action,
      version,
      bundle,
      applied: pending.length + settings.status.pending + settings.menu.pending,
      total: TARGETS.length,
      already: 0,
      strict: now,
      settings: verifiedSettings,
      unmatched: remaining,
      message: `已恢复 OMP 汉化（${coverageMessage(now, verifiedSettings)}）。新启动的 OMP 会话生效。`,
    };
  });
}

function restoreAction() {
  const version = readVersion();
  return withLock(() => {
    if (!existsSync(backup)) throw new PatchError("no-backup", `没有备份：${backup}`);
    const backupVersion = existsSync(backupVersionFile) ? readFileSync(backupVersionFile, "utf8").trim() : "";
    if (backupVersion !== version) {
      throw new PatchError("version", `备份属于 OMP ${backupVersion || "未知版本"}，当前是 ${version}；拒绝还原。`);
    }
    const raw = readFileSync(bundle);
    const before = { hash: sha256(raw), version };
    const backupRaw = readFileSync(backup);
    writeStaging(backupRaw);
    const staged = readFileSync(stagingFile);
    if (sha256(staged) !== sha256(backupRaw)) {
      throw new PatchError("stage-mismatch", "暂存还原结果校验失败，未写入 bundle。");
    }
    if (commitDelayMs > 0) sleep(commitDelayMs);
    commit(before);
    return {
      ok: true,
      code: "restored",
      action,
      version,
      bundle,
      applied: 0,
      total: TARGETS.length,
      already: 0,
      unmatched: [],
      message: `已还原 OMP ${version} 的同版本 bundle。新启动的 OMP 会话生效。`,
    };
  });
}

function checkAction() {
  const version = readVersion();
  const source = readFileSync(bundle, "utf8");
  const rules = plan(source);
  const { pending, unmatched, strictUnmatched } = rules;
  const { status: settings, menu } = planSettings(source);
  const now = counts(rules, menu);
  const pendingCount = pending.length + settings.pending + menu.pending;
  const partial = unmatched.length > 0 || settings.unmatched.length > 0 || menu.unmatched.length > 0;
  return {
    ok: strictUnmatched.length === 0 && pending.filter((target) => !target.soft).length === 0,
    code: strictUnmatched.length ? "drift" : pendingCount ? "pending" : partial ? "partial" : "already",
    action,
    version,
    bundle,
    applied: 0,
    total: TARGETS.length,
    already: now.strict,
    strict: now,
    settings,
    pending: pendingCount,
    unmatched: [...unmatched, ...pending.filter((target) => strictUnmatched.length && !target.soft)]
      .map((target) => target.name).concat(menu.unmatched),
    message:
      strictUnmatched.length
        ? `${strictUnmatched.length} 条顾问卡片规则与当前 OMP 文案不匹配。`
        : `${coverageMessage(now, settings)}；${pendingCount} 处待补。`,
  };
}

function run() {
  try {
    if (!existsSync(bundle)) {
      return { ok: false, code: "missing", action, version: "", bundle, message: `未找到 OMP bundle：${bundle}` };
    }
    if (action === "restore") return restoreAction();
    if (action === "check") return checkAction();
    return applyAction();
  } catch (error) {
    if (error instanceof PatchError) {
      return { ok: false, code: error.code, action, bundle, message: error.message, ...error.extra };
    }
    return { ok: false, code: "error", action, bundle, message: String(error?.message || error) };
  } finally {
    if (action !== "check") {
      try {
        unlinkSync(stagingFile);
      } catch {
        /* no staging */
      }
    }
  }
}

const result = run();
if (jsonMode) {
  console.log(JSON.stringify(result));
} else if (action === "check") {
  const source = existsSync(bundle) ? readFileSync(bundle, "utf8") : "";
  console.log(`OMP ${result.version || "?"} · ${bundle}`);
  for (const target of ALL_TARGETS) {
    const state = isDone(source, target) ? "已替换" : matchOf(source, target) ? "待补" : "未匹配";
    if (state === "已替换" && target.soft) continue;
    console.log(`${state === "已替换" ? "✓" : state === "待补" ? "·" : "✗"} ${state.padEnd(3)} ${target.name}`);
  }
}
if (!jsonMode) {
  console.log(result.message);
  if (result.unmatched?.length) console.log(`未匹配：${result.unmatched.join("、")}`);
  if (result.settings?.unmatched.length) console.log(`设置未匹配：${result.settings.unmatched.join("、")}`);
  if (result.settings?.partial.length) console.log(`设置含原文：${result.settings.partial.join("、")}`);
}
process.exit(result.ok ? 0 : 1);
