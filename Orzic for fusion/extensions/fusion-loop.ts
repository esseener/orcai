// Orzic — OMP extension.
//
// Every user message goes through `orzic-fusion route` before the model runs.
// Hybrid C: new wishes start on the planner, pure questions answer directly,
// and a session keeps its mode until a new wish or an explicit /plan /exec.
// While planning, side-effect tools are blocked and only PLAN.md may be
// written; a successful non-empty PLAN.md hands off to the executor.
import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

const PLAN_PROMPT = [
  'Orzic 规划阶段（本轮只读）：',
  '1. 明确用户目标、范围与边界，保留现有用户数据；列出必要假设。',
  '2. 写出有顺序、可检查的执行步骤及步骤之间的依赖，并列出可验证的验收标准。',
  '3. 把完整计划写入仓库根目录 PLAN.md（必须非空）。',
  '执行者每次只推进一个可检查步骤，报告真实完成情况、证据和阻塞；不要声称未经验证的工作已完成。',
  '写入成功后由规划者指导执行。本轮不要修改其他文件，不要运行 bash/eval，也不要委派 task 子任务。',
  '在回复中提及本产品时统一写作「Orzic」。',
].join('\n')

const DEEP_ASSESSMENT_PROMPT = 'Orzic：多模块/数据安全/难定位/架构取舍时先调用 fusion_deep_reasoning 并说明原因；简单任务直接做；用户要求不用深思时不得调用。'

type DeepState = 'assessing' | 'deep' | 'disabled'

const CONTINUE_MESSAGE = '接着上一个会话继续'
// 自动保存成功后发送一条显示在会话里的通知，不进入模型上下文。
const AUTOSAVE_NOTICE = 'fusion-autosave'
// A save turn on a large session can take minutes; never block the panel forever.
const HANDOFF_WAIT_MS = 10 * 60_000
// Save changed sessions after five minutes, once the agent is idle.
const AUTOSAVE_INTERVAL_MS = 5 * 60_000

// MCP tools may be mounted as bash commands, so the tool name is not a stable
// signal. The snapshot itself is: an empty result means no file, and an
// unchanged hash means the save did not land.
function handoffStamp(cwd: string): string {
  try {
    return createHash('sha1')
      .update(readFileSync(join(cwd, '.omp', 'handoff.md'), 'utf8'))
      .digest('hex')
  } catch {
    return ''
  }
}

const REWORK_MARKER = '[Orzic 自动返工]'
const LEGACY_REWORK_MARKER = '[Orzic Fusion 自动返工]'
const MAX_REWORK_ROUNDS = 2
const LEADER_MARKER = '[Orzic 规划指导]'
const LEGACY_LEADER_MARKER = '[Orzic Fusion 规划指导]'
const MAX_LEADER_ROUNDS = 12
const PLAN_READ_TOOLS = { read: true, grep: true, glob: true, find: true, ls: true, web_search: true, ask: true, todo: true }
const PLAN_WRITE_TOOLS = { write: true, edit: true, ast_edit: true, notebook: true }

function isOrdinaryPlanFile(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() && info.nlink === 1
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

function publishPlan(path: string, content: string): void {
  if (!isOrdinaryPlanFile(path)) throw new Error('根目录 PLAN.md 必须是普通文件')
  const temp = `${path}.${crypto.randomUUID()}.tmp`
  writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' })
  try {
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* preserve publication error */ }
    throw error
  }
}

function approvedPlan(ctx: PiContext, prompt: string): { id: string; content: string } | undefined {
  if (!prompt.startsWith('Plan approved.\n')) return
  const branch = ctx.sessionManager?.getBranch?.() ?? []
  const mode = branch.findLast(entry => entry.type === 'mode_change')
  const path = mode?.data?.approvedPlanFilePath
  if (!mode?.id || typeof path !== 'string') return
  const opening = `\n<plan path="${path}">\n`
  const start = prompt.indexOf(opening)
  const end = prompt.lastIndexOf('\n</plan>\n')
  if (start < 0 || end <= start + opening.length) return
  const content = prompt.slice(start + opening.length, end)
  if (content.trim()) return { id: mode.id, content }
}

const STOP_REQUEST = /^(?:请\s*)?(?:(?:停止|暂停|取消)(?:当前|这个|该|任务|执行|工作|规划|$|[，。！!\s])|(?:stop|cancel)(?:\s|[.!]|$))/i
// Ignore quoted examples when deciding whether this turn prohibits all tools.
function forbidsTools(prompt: string): boolean {
  const text = prompt.replace(/```[\s\S]*?```|`[^`\n]*`|“[^”]*”|‘[^’]*’|"[^"\n]*"|(?:^|\s)'[^'\n]*'|「[^」]*」|『[^』]*』|^\s*>.*$/gm, '')
  return /(?:不要|不得|禁止|不能|无需|别|不许|不准|请勿|不可)\s*(?:再|去|使用|调用|运用|执行|运行|访问|借助|使用任何|调用任何|使用任何的|调用任何的|使用所有|调用所有|任何|所有|任何的|所有的|任何一种|任何一个|任何形式的|任何类型的|任何外部|外部|其他|其它|额外|任何其他|任何其它|工具|tool|tools|\s)*(?:工具|tools?)(?!\s*(?:创建|写入|修改|删除|读|查询))/i.test(text)
    || /\b(?:do not|don't|never|without|no)\s+(?:(?:use|call|run|invoke|using|calling|running|invoking)\s+)?(?:(?:any|all|external|other)\s+)*(?:tools?)\b/i.test(text)
}

function forbidsFileCreation(prompt: string): boolean {
  const text = prompt.replace(/```[\s\S]*?```|`[^`\n]*`|“[^”]*”|‘[^’]*’|"[^"\n]*"|(?:^|\s)'[^'\n]*'|「[^」]*」|『[^』]*』|^\s*>.*$/gm, '')
  return /(?:不要|不得|禁止|不能|无需|别|不许|不准|请勿|不可|不)\s*(?:再|去|新建|创建|建立|生成|新增|写入|写|产生|任何|新的|新|任何新|任何新的|一个|任何一个|文件|档案|\s)*(?:新建|创建|建立|生成|新增|写入|写|产生)\s*(?:任何|新的|新|任何新|任何新的|一个|任何一个|额外的|额外|\s)*(?:文件|档案)/i.test(text)
    || /\b(?:do not|don't|never|without|no)\s+(?:(?:create|creating|generate|generating|write|writing|make|making)\s+)?(?:(?:any|new|additional)\s+)*(?:files?)\b/i.test(text)
}

const REPLY_QUOTES: Record<string, string> = { '“': '”', '‘': '’', '「': '」', '『': '』', '"': '"', "'": "'", '`': '`' }

function requestedReplyText(prompt: string): string | undefined {
  const directive = /(?:^|[。！？!?，,；;\n])\s*(?:当前|本轮)?\s*(?:请\s*)?(?:仅|只)(?:需)?(?:回复|回答)\s*[:：]?\s*/u.exec(prompt)
  if (!directive) return
  const rest = prompt.slice(directive.index + directive[0].length)
  const close = REPLY_QUOTES[rest[0]]
  if (!close) return rest.split(/[，,；;\r\n]/u, 1)[0].trim() || undefined
  const end = rest.indexOf(close, 1)
  if (end > 1) return rest.slice(1, end)
}

const CONTINUE_TASK = /^(?:请\s*)?(?:继续(?:之前|原来|原先|刚才|上一个|原)?(?:的)?(?:任务|工作|规划|执行)?|接着(?:之前|原来|刚才|上一个|原)?(?:的)?(?:任务|工作|做)?|continue(?:\s+(?:the\s+)?(?:previous|original|interrupted)?\s*(?:task|work))?)[\s。.!！]*$/i
const MAX_REPORT_LENGTH = 24000

type LeaderState = { token: number; stage: 'plan' | 'transition' | 'execute' | 'question' | 'rework' | 'stopped'; planReady: boolean; rounds: number; role: 'plan' | 'slow'; executed: boolean; request: string; history: string[]; previousReport?: string; resumeStage?: 'plan' | 'execute' }
type LeaderResult = { action: 'continue' | 'replan' | 'complete' | 'blocked'; instruction: string; summary: string }
type LeaderSnapshot = { version: 1; cwd: string; session: string; createdAt: number; planHash: string | null; state: LeaderState }
const LEADER_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60_000

// `/gogo` injects this as a normal user message so the model writes the
// snapshot with the tools it already has. The marker lets the routing hook
// recognise the turn: it must run on the executor, never the planner.
const HANDOFF_MARKER = '[Orzic 交接保存]'
const LEGACY_HANDOFF_MARKER = '[Orzic Fusion 交接保存]'

function startsWithMarker(text: string, marker: string, legacy: string): boolean {
  return text.startsWith(marker) || text.startsWith(legacy)
}
const HANDOFF_STEPS = [
  '只做这一件事，不要继续原任务，不要修改其他文件。',
  '1. fusion_handoff_read 读 .omp/handoff.md 与 hash；工具不可用时直接读文件。',
  '2. 写简体中文快照：目标、已完成与验证、关键决定及原因、未完成事项、下一步、重要验证结果。保留名称、数字、仓库相对路径；不写绝对路径与凭据；不编造，不贴聊天原文。',
  '3. fusion_handoff_save 传 cwd、content、expectedHash（无快照则省略）；工具不可用时 write，并确保 AGENTS.md 含 `@.omp/handoff.md`。',
  '4. 读回核对 hash、bytes、agentsWired。',
].join('\n')
const HANDOFF_PROMPT = `${HANDOFF_MARKER} 用户要求保存进度，随后由启动器重启并接续。\n${HANDOFF_STEPS}\n5. 核对成功后回复「已保存到 .omp/handoff.md。」启动器会另行显示重启结果。`
const KEEP_PROMPT = `${HANDOFF_MARKER} 用户要求通过 /gogo keep 保存进度并留在本会话。\n${HANDOFF_STEPS}\n5. 核对成功后回复「已保存到 .omp/handoff.md，当前会话继续。」`
// Autosave runs as a side turn: no tools, no transcript. The model only writes
// the snapshot body; reading and writing stay in this extension, so the
// configured `autosave` role embeds a real model choice instead of a fixed one.
const AUTOSAVE_INSTRUCTION = [
  '你是项目接续快照的作者。根据本会话的真实内容，写一份简体中文 Markdown 接续快照。',
  '结构固定为这些二级标题：目标、已完成与验证、关键决定及原因、未完成事项、下一步、重要验证结果。',
  '只输出 Markdown 正文：不要调用工具、不要代码围栏、不要解释、不要前后缀、不要重复聊天原文。',
  '逐字保留继续工作所需的名称、代号、数字和仓库相对路径；不写绝对路径；不保存凭据。',
  '只写实际做过并验证过的事；未验证的写成待办或省略。总篇幅控制在 48 KiB 以内。',
].join('\n')

type AutoFinding = {
  severity?: string
  file?: string
  line?: number
  message?: string
}

type AutoResult = {
  verdict?: string
  mode?: string
  autoRework?: boolean
  findings?: AutoFinding[]
  summary?: string
  reason?: string
  stale?: boolean
  fingerprint?: string
}

type ActiveRun = {
  child: ChildProcess
  token: number
}

type RouteDecision = {
  mode?: string
  source?: string
  selector?: string | null
  thinking?: string | null
  effectiveThinking?: string | null
  fallback?: boolean
  error?: string
  slow?: RouteDecision
}

type PiEvent = {
  prompt?: string
  text?: string
  source?: string
  toolName?: string
  toolCallId?: string
  isError?: boolean
  input?: Record<string, unknown>
  willContinue?: boolean
  awaitingAsyncWork?: boolean
  message?: { role?: string; stopReason?: string; content?: string | Array<{ type?: string; text?: string }> }
  messages?: Array<{ role?: string; content?: unknown; attribution?: string }>
}

type PiModel = { provider?: string; id?: string }

// One drawn block of OMP's main transcript; only the fields this extension reads.
type TranscriptBlock = { type?: string; toolName?: string }
type TranscriptAnswer = 'full' | 'compact' | undefined

type PiContext = {
  cwd?: string
  model?: PiModel
  agent?: { kind?: string }
  ui?: {
    notify?(text: string, tone?: string): void
    setWorkingMessage?(text: string): void
  }
  abort?(): void
  modelRegistry?: { getAvailable?(): PiModel[] }
  sessionManager?: {
    getSessionId?(): unknown
    getSessionFile?(): unknown
    getBranch?(): readonly { type: string; id?: string; data?: { approvedPlanFilePath?: unknown } }[]
  }
  sessionModes?: { getState(): { plan: { status: string } } }
  isIdle?(): boolean
  hasPendingMessages?(): boolean
  shutdown?(): void
  runEphemeralTurn?(options: {
    promptText: string
    tools?: false
    purpose?: string
    signal?: unknown
  }): Promise<{ replyText?: string } | undefined>
}

type PiCommandContext = PiContext

type Pi = {
  zod?: { object(shape: Record<string, unknown>): unknown; string(): { describe(description: string): unknown } }
  registerTool?(tool: {
    name: string
    label: string
    description: string
    parameters: unknown
    loadMode: 'essential'
    approval: 'read'
    execute: (id: string, params: { reason: string }, signal: unknown, update: unknown, ctx: PiContext) => Promise<{ content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> }>
  }): void
  on(name: string, fn: (event: PiEvent, ctx: PiContext) => unknown | Promise<unknown>): void
  registerCommand?(name: string, options: {
    description?: string
    handler: (args: string, ctx: PiCommandContext) => Promise<void> | void
  }): void
  setModel?(model: PiModel): unknown
  getThinkingLevel?(): string | undefined
  setThinkingLevel?(level: string): unknown
  registerTranscriptPresenter?(presenter: (block: TranscriptBlock) => TranscriptAnswer): unknown
  registerMessageRenderer?(customType: string, renderer: () => {
    render(width: number): readonly string[]
    isTranscriptBlockCompact(): boolean
  }): void
  sendMessage?(message: {
    customType: string
    content: string
    display?: boolean
    excludeFromContext?: boolean
  }): unknown
  sendUserMessage?(content: string, options?: { deliverAs?: string; attribution?: string }): unknown
}

function agentRoot(): string {
  if (process.env.ORZIC_AGENT_DIR) return process.env.ORZIC_AGENT_DIR
  const root = join(homedir(), process.env.PI_CONFIG_DIR || '.omp')
  const profile = (process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim()
  if (profile && profile !== 'default') return join(root, 'profiles', profile, 'agent')
  return process.env.PI_CODING_AGENT_DIR || join(root, 'agent')
}

function installedExe(): string {
  const dir = agentRoot()
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'orzic-fusion-install.json'), 'utf8'))
    if (parsed && typeof parsed === 'object' && 'exe' in parsed && typeof parsed.exe === 'string') {
      return parsed.exe
    }
  } catch { /* fall back to PATH */ }
  return ''
}

const EXE = process.env.ORZIC_FUSION_EXE || installedExe() || 'orzic-fusion.exe'

function sessionId(ctx: PiContext): string {
  try {
    const id = ctx.sessionManager?.getSessionId?.()
    if (id) return String(id)
  } catch { /* fall through */ }
  try {
    const file = ctx.sessionManager?.getSessionFile?.()
    if (file) return String(file)
  } catch { /* fall through */ }
  return 'default'
}

// Memory watch talks to `orzic-fusion mem-report`; it never writes the state
// file itself, so the console and the extension stay on one writer.
const MEMORY_INTERVAL_MS = 5000
let memoryTimer: NodeJS.Timeout | null = null
let memorySession = ''
let memoryInFlight = false

function memoryLabel(ctx: PiContext): string {
  const id = sessionId(ctx)
  // `default` is the routing fallback, not a real session key.
  return id === 'default' ? `pid:${process.pid}` : id
}

function formatBytes(value: number): string {
  if (!value) return '0 MB'
  const gb = value / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(2)} GB`
  return `${Math.round(value / 1024 ** 2)} MB`
}

function reportMemory(ctx: PiContext, label: string): void {
  if (memoryInFlight) return
  const usage = typeof process.memoryUsage === 'function' ? process.memoryUsage() : null
  const rss = usage?.rss ?? 0
  if (!rss) return
  memoryInFlight = true
  const input = JSON.stringify({
    agent: 'omp',
    sessionId: label,
    pid: process.pid,
    rssBytes: rss,
    cwd: ctx.cwd ?? process.cwd(),
    scope: 'process',
    note: 'OMP 主进程常驻内存；同一进程内的会话共享',
  })
  try {
    const child = execFile(EXE, ['mem-report'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    }, (error, out) => {
      memoryInFlight = false
      if (error) return
      try {
        const result = JSON.parse(out) as { alert?: boolean; thresholdBytes?: number }
        if (result.alert) {
          ctx.ui?.notify?.(
            `Orzic：本会话内存 ${formatBytes(rss)} 超过预警线 ${formatBytes(result.thresholdBytes ?? 0)}；` +
              '先保存进度再开新对话（/new），新对话不保证释放进程内存。',
            'warning',
          )
        }
      } catch { /* sampling must never break a turn */ }
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  } catch {
    memoryInFlight = false
  }
}

function startMemoryWatch(ctx: PiContext, label: string): void {
  if (memorySession === label && memoryTimer) {
    reportMemory(ctx, label)
    return
  }
  if (memoryTimer) {
    clearInterval(memoryTimer)
    memoryTimer = null
  }
  memorySession = label
  reportMemory(ctx, label)
  memoryTimer = setInterval(() => reportMemory(ctx, label), MEMORY_INTERVAL_MS)
  memoryTimer.unref?.()
}

function asDecision(value: unknown): RouteDecision {
  if (!value || typeof value !== 'object') return {}
  return {
    mode: 'mode' in value && typeof value.mode === 'string' ? value.mode : undefined,
    source: 'source' in value && typeof value.source === 'string' ? value.source : undefined,
    selector: 'selector' in value && typeof value.selector === 'string' ? value.selector : null,
    thinking: 'thinking' in value && typeof value.thinking === 'string' ? value.thinking : null,
    effectiveThinking: 'effectiveThinking' in value && typeof value.effectiveThinking === 'string'
      ? value.effectiveThinking
      : null,
    fallback: 'fallback' in value && value.fallback === true,
    error: 'error' in value && typeof value.error === 'string' ? value.error : undefined,
    slow: 'slow' in value && value.slow ? asDecision(value.slow) : undefined,
  }
}

function routingConfigFiles(): string | undefined {
  const files = process.env.PI_CONFIG_FILES ? [process.env.PI_CONFIG_FILES] : []
  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') break
    if (arg === '--config' && index + 1 < args.length) files.push(args[++index])
    else if (arg.startsWith('--config=')) files.push(arg.slice('--config='.length))
  }
  return files.length ? files.join(delimiter) : undefined
}

function callRoute(args: string[], input: string): Promise<RouteDecision> {
  const { promise, resolve, reject } = Promise.withResolvers<RouteDecision>()
  const configFiles = routingConfigFiles()
  const child = execFile(EXE, ['route', ...args, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
    ...(configFiles ? { env: { ...process.env, PI_CONFIG_FILES: configFiles } } : {}),
    timeout: 15000,
  }, (error, out) => {
    if (error) return reject(error)
    try {
      resolve(asDecision(JSON.parse(out)))
    } catch (parseError) {
      reject(parseError)
    }
  })
  child.stdin?.on('error', () => {})
  child.stdin?.end(input)
  return promise
}

function cliJson(args: string[], input?: string): Promise<Record<string, any>> {
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, any>>()
  const child = execFile(EXE, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 }, (error, out) => {
    if (error) return reject(error)
    try {
      const value: unknown = JSON.parse(out)
      if (!value || typeof value !== 'object') throw new Error('响应不是对象')
      resolve(value as Record<string, any>)
    } catch (parseError) {
      reject(parseError)
    }
  })
  child.stdin?.on('error', () => {})
  child.stdin?.end(input ?? '')
  return promise
}

function callLeader(cwd: string, request: string, report: string, role: 'plan' | 'slow'): Promise<LeaderResult> {
  const { promise, resolve, reject } = Promise.withResolvers<LeaderResult>()
  const child = execFile(EXE, ['lead', '--cwd', cwd, '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 240000, maxBuffer: 1024 * 1024,
  }, (error, out) => {
    if (error) return reject(error)
    try {
      const value: unknown = JSON.parse(out)
      if (!value || typeof value !== 'object') throw new Error('指导响应不是对象')
      const result = value as Record<string, unknown>
      if (!['continue', 'replan', 'complete', 'blocked'].includes(String(result.action)) ||
          typeof result.instruction !== 'string' || typeof result.summary !== 'string') {
        throw new Error('指导响应格式无效')
      }
      if ((result.action === 'continue' || result.action === 'replan') && !result.instruction.trim()) {
        throw new Error('指导指令为空')
      }
      if ((result.action === 'complete' || result.action === 'blocked') && !result.summary.trim()) {
        throw new Error('指导结果缺少说明')
      }
      resolve(result as LeaderResult)
    } catch (error) { reject(error) }
  })
  child.stdin?.on('error', () => {})
  child.stdin?.end(JSON.stringify({ request, report, role }))
  return promise
}

// Execution reports and handoff notes can both be sent to a separate planner.
function redactReport(text: string): string {
  return text
    .replace(/^.*(?:authorization|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|cookie|private[_ -]?key)\s*[:=].*$/gim, '[凭证行已隐藏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|Bearer\s+\S+)/gi, '[凭证已隐藏]')
}

function assistantReport(event: PiEvent): string {
  if (!Array.isArray(event.messages)) return ''
  let start = 0
  for (let i = event.messages.length - 1; i >= 0; i--) {
    if (event.messages[i]?.role === 'user') { start = i + 1; break }
  }
  const assistant: string[] = []
  const tools: string[] = []
  for (const message of event.messages.slice(start)) {
    if (!message || !['assistant', 'toolResult', 'tool_result', 'tool'].includes(message.role ?? '')) continue
    const parts = typeof message.content === 'string' ? [message.content] : Array.isArray(message.content)
      ? message.content.filter(part => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string').map(part => part.text as string)
      : []
    const text = parts.join('\n').trim()
    if (!text) continue
    if (message.role === 'assistant') assistant.push(text)
    else tools.push(text)
  }
  if (!assistant.length) return ''
  const output = redactReport(assistant.join('\n').slice(-12000))
  const evidence = tools.length ? redactReport(tools.join('\n').slice(-11000)) : '未取得工具结果；无法独立核验工具调用、检查或错误，未报告的检查视为未执行。'
  return `执行者输出：\n${output}\n工具结果（可能截断）：\n${evidence}`.slice(0, MAX_REPORT_LENGTH)
}

function splitSelector(selector: string, thinking: string | null): { provider: string; id: string } | null {
  const slash = selector.indexOf('/')
  if (slash <= 0) return null
  const provider = selector.slice(0, slash)
  let id = selector.slice(slash + 1)
  if (thinking) {
    const suffix = `:${thinking.toLowerCase()}`
    if (id.toLowerCase().endsWith(suffix)) id = id.slice(0, -suffix.length)
  }
  return { provider, id }
}

async function useModel(pi: Pi, ctx: PiContext, decision: RouteDecision, requireThinking = false): Promise<boolean> {
  if (!decision.selector) return false
  const target = splitSelector(decision.selector, decision.thinking ?? null)
  if (!target) return false
  const models = ctx.modelRegistry?.getAvailable?.() ?? []
  const model = models.find((entry) => entry.provider === target.provider && entry.id === target.id)
  if (!model || typeof pi.setModel !== 'function') return false
  let ok
  try {
    ok = await pi.setModel(model)
  } catch {
    return false
  }
  if (ok !== true) return false
  const level = decision.effectiveThinking ?? decision.thinking ?? null
  if (level) {
    if (typeof pi.setThinkingLevel !== 'function') return !requireThinking
    try {
      await pi.setThinkingLevel(level)
    } catch {
      return !requireThinking
    }
  }
  return true
}


function deepOverride(prompt: string): 'deep' | 'disabled' | null {
  if (/(?:不要|不用|无需|不必|别|禁止|关闭|不需要|不使用|不启用|不进入).{0,6}深思/.test(prompt)) return 'disabled'
  if (/(?:请|这次|本次|先|直接|帮我).{0,8}(?:用|开启|启用|进入|切换到|切到).{0,5}深思|^(?:用|开启|启用|进入|切换到|切到).{0,5}深思/.test(prompt.trim())) return 'deep'
  return null
}

// The native launcher (`bin/omp-launcher.exe`) runs `omp` in the foreground of
// the same terminal. The marker carries its per-run token, so only the run
// that asked to be replaced is relaunched, in that project, once.
function armRelaunch(cwd: string, session: string): boolean {
  const dir = join(cwd, '.omp')
  const target = join(dir, 'gogo-restart.json')
  try {
    mkdirSync(dir, { recursive: true })
    const tmp = `${target}.${process.pid}.tmp`
    writeFileSync(
      tmp,
      JSON.stringify({
        run: process.env.ORZIC_OMP_RUN ?? '',
        pid: process.pid,
        cwd,
        session,
        message: CONTINUE_MESSAGE,
        at: Date.now(),
      }),
    )
    renameSync(tmp, target)
    return true
  } catch {
    return false
  }
}

export default function (pi: Pi): void {
  const phases = new Map<string, string>()
  const deepStates = new Map<string, DeepState>()
  const pendingPlanWrites = new Map<string, { id: string; token: number }>()
  const leaders = new Map<string, LeaderState>()
  const expectedPrompts = new Map<string, string>()
  const leaderRuns = new Map<string, LeaderState>()
  const turnTokens = new Map<string, number>()
  const sentGuidance = new Map<string, Map<string, number>>()
  const pausedLeaders = new Map<string, { state: LeaderState; token: number; ended: boolean; next?: { request: string; decision: RouteDecision } }>()
  const stopTurns = new Set<string>()
  const directTurns = new Set<string>()
  const replyTexts = new Map<string, string>()
  const noToolTurns = new Set<string>()
  const noFileCreationTurns = new Set<string>()
  const handoffPauses = new Map<string, { state: LeaderState; token: number; keep: boolean }>()
  const manualHandoffs = new Set<string>()
  const firstPrompts = new Set<string>()
  const restoring = new Map<string, number>()
  const reworkCounts = new Map<string, number>()
  const autoRuns = new Map<string, ActiveRun>()
  const publishedNativePlans = new Set<string>()
  // A handoff turn is an explicit save request: it must not be auto-reviewed.
  const handoffTurns = new Set<string>()
  let autosaveTimer: NodeJS.Timeout | null = null
  let autosaveDirty = false
  let autosavePending = false
  let autosaveLastAttempt = Date.now()
  let autosaveGeneration = 0
  const mainOnly = (ctx: PiContext) => ctx.agent?.kind !== 'sub'

  // 传输层显示策略：工具调用压成一行，todo 任务树保留原样。
  // OMP 只在 `extensionRenderers.transcriptPresenters` 开启时询问（install-omp 会设置）。
  pi.registerTranscriptPresenter?.((block) => {
    if (block.type !== 'toolCall') return undefined
    return block.toolName === 'todo' ? 'full' : 'compact'
  })

  pi.registerMessageRenderer?.(AUTOSAVE_NOTICE, () => ({
    render: () => ['• 已自动保存'],
    isTranscriptBlockCompact: () => true,
  }))

  // OMP 每次工具执行都会写自己的活动行（Reading … / Grep …）；清空文本，只留底栏状态。
  pi.on('tool_execution_start', async (_event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx)) return
    ctx.ui?.setWorkingMessage?.('')
  })

  const routeQueues = new Map<string, Promise<void>>()
  const modelQueues = new Map<string, Promise<void>>()
  const enqueue = <T>(queues: Map<string, Promise<void>>, id: string, work: () => Promise<T>): Promise<T> => {
    const previous = queues.get(id) ?? Promise.resolve()
    const result = previous.then(work)
    const settled = result.then(() => {}, () => {})
    queues.set(id, settled)
    void settled.then(() => { if (queues.get(id) === settled) queues.delete(id) })
    return result
  }
  const routeFor = (id: string, token: number, args: string[], input: string): Promise<RouteDecision> =>
    enqueue(routeQueues, id, async () => {
      if (turnTokens.get(id) !== token) throw new Error('路由请求已过期')
      return callRoute(args, input)
    })
  const switchModel = (ctx: PiContext, id: string, token: number, decision: RouteDecision, requireThinking = false): Promise<boolean> =>
    enqueue(modelQueues, id, async () => {
      if (turnTokens.get(id) !== token) return false
      const previousModel = ctx.model
      const previousThinking = pi.getThinkingLevel?.()
      const ok = await useModel(pi, ctx, decision, requireThinking)
      if ((!ok || turnTokens.get(id) !== token) && previousModel && pi.setModel) {
        try {
          await pi.setModel(previousModel)
          if (previousThinking && pi.setThinkingLevel) await pi.setThinkingLevel(previousThinking)
        } catch { /* the host may not be able to restore the previous model */ }
      }
      return ok && turnTokens.get(id) === token
    })

  const autosaveNow = async (ctx: PiContext): Promise<void> => {
    if (autosavePending) return
    const cwd = ctx.cwd ?? process.cwd()
    autosavePending = true
    autosaveLastAttempt = Date.now()
    const generation = autosaveGeneration
    // `ctx.model` is a live getter on the host context; read it before any switch.
    const previousModel = ctx.model
    const previousThinking = pi.getThinkingLevel?.()
    let switched = false
    try {
      if (typeof ctx.runEphemeralTurn !== 'function') throw new Error('当前 OMP 不支持旁路回合')
      const before = await cliJson(['handoff-read', '--cwd', cwd, '--json'])
      try {
        const role = await cliJson(['resolve', '--mode', 'autosave', '--json'])
        if (typeof role.selector === 'string' && role.selector.trim()) {
          switched = await useModel(pi, ctx, {
            selector: role.selector,
            thinking: typeof role.thinking === 'string' ? role.thinking : null,
            effectiveThinking: typeof role.effectiveThinking === 'string' ? role.effectiveThinking : null,
          })
        }
      } catch { /* 角色缺失时沿用会话模型 */ }
      if (generation !== autosaveGeneration || ctx.isIdle?.() === false) return
      const result = await ctx.runEphemeralTurn({ promptText: AUTOSAVE_INSTRUCTION, tools: false, purpose: 'autosave' })
      const body = typeof result?.replyText === 'string' ? result.replyText.trim() : ''
      if (!body) throw new Error('模型未返回快照正文')
      if (generation !== autosaveGeneration) return
      const payload = JSON.stringify({
        content: body,
        ...(typeof before.hash === 'string' ? { expectedHash: before.hash } : {}),
      })
      const saved = await cliJson(['handoff-save', '--cwd', cwd, '--json'], payload)
      if (saved.ok !== true) throw new Error(String(saved.error ?? '保存未确认'))
      const after = await cliJson(['handoff-read', '--cwd', cwd, '--json'])
      if (after.hash !== saved.hash || after.bytes !== saved.bytes || after.agentsWired !== true) {
        throw new Error('读回校验不一致')
      }
      if (generation === autosaveGeneration) autosaveDirty = false
      // 一行痕迹：只显示、只存会话，不进模型上下文（excludeFromContext）。
      pi.sendMessage?.({
        customType: AUTOSAVE_NOTICE,
        content: '已自动保存到 .omp/handoff.md',
        display: true,
        excludeFromContext: true,
      })
    } catch (error) {
      ctx.ui?.notify?.(
        `Orzic：自动保存失败：${error instanceof Error ? error.message : String(error)}，将稍后重试。`,
        'warning',
      )
    } finally {
      if (switched && previousModel && generation === autosaveGeneration && typeof pi.setModel === 'function') {
        try {
          await pi.setModel(previousModel)
          if (previousThinking && typeof pi.setThinkingLevel === 'function') await pi.setThinkingLevel(previousThinking)
        } catch { /* 恢复失败时保留当前模型 */ }
      }
      autosavePending = false
    }
  }

  const enableDeep = async (ctx: PiContext, reason: string): Promise<boolean> => {
    const id = sessionId(ctx)
    if (deepStates.get(id) === 'disabled') return false
    if (deepStates.get(id) === 'deep') return true
    const token = turnTokens.get(id) ?? 0
    const decision = await routeFor(id, token, ['--event', 'slow', '--session', id, '--cwd', ctx.cwd ?? process.cwd()], '')
      .catch(() => undefined)
    if (!decision || !await switchModel(ctx, id, token, decision, true)) {
      if (turnTokens.get(id) !== token) return false
      ctx.ui?.notify?.('Orzic：深思模型未配置或不可用，请检查当前模型和思考档位。', 'warning')
      return false
    }
    deepStates.set(id, 'deep')
    return true
  }

  if (pi.registerTool && pi.zod) {
    pi.registerTool({
      name: 'fusion_deep_reasoning',
      label: '启用深思',
      description: '任务涉及多个模块、数据安全、疑难故障或重要方案取舍时，切换到配置的深思模型；简单任务不要调用。',
      parameters: pi.zod.object({ reason: pi.zod.string().describe('需要深思的具体原因，简短说明') }),
      loadMode: 'essential',
      approval: 'read',
      execute: async (_id, params, _signal, _update, ctx) => {
        if (!mainOnly(ctx)) return { content: [{ type: 'text', text: '子任务不能切换主会话的深思状态。' }], details: {} }
        if (deepStates.get(sessionId(ctx)) === 'disabled') return { content: [{ type: 'text', text: '用户要求本任务不用深思，继续使用当前模型。' }], details: {} }
        const enabled = await enableDeep(ctx, String(params.reason ?? '').trim() || '任务复杂')
        return { content: [{ type: 'text', text: enabled ? '已切换到深思模型；继续分析当前任务。' : '深思模型不可用；请检查当前模型和思考档位，并说明限制。' }], details: { enabled } }
      },
    })
  }

  const cancelAutoRun = (id: string) => {
    const run = autoRuns.get(id)
    if (!run) return
    autoRuns.delete(id)
    const cleanupLock = () => {
      const path = join(agentRoot(), 'orzic-fusion-acceptance.lock')
      try {
        const owner = readFileSync(path, 'utf8').trim().split(/\s+/)[0]
        if (run.child.pid && owner === String(run.child.pid)) unlinkSync(path)
      } catch { /* no lock, or another review owns it */ }
    }
    try {
      if (process.platform === 'win32' && run.child.pid) {
        execFile(
          'taskkill',
          ['/PID', String(run.child.pid), '/T', '/F'],
          { windowsHide: true },
          cleanupLock,
        )
      } else {
        run.child.kill()
        setTimeout(cleanupLock, 200)
      }
    } catch {
      cleanupLock()
    }
  }

  const pauseForHandoff = (id: string, keep: boolean) => {
    if (manualHandoffs.has(id)) return
    manualHandoffs.add(id)
    const state = leaders.get(id) ?? pausedLeaders.get(id)?.state
    const wasReview = autoRuns.has(id)
    turnTokens.set(id, (turnTokens.get(id) ?? 0) + 1)
    const token = turnTokens.get(id) ?? 0
    leaders.delete(id)
    pausedLeaders.delete(id)
    cancelAutoRun(id)
    if (state && (state.stage !== 'stopped' || wasReview)) {
      const resumeStage = state.stage === 'question' ? state.resumeStage : state.stage === 'plan' || state.stage === 'transition' ? 'plan' : 'execute'
      handoffPauses.set(id, { state: { ...state, token, resumeStage }, token, keep })
    }
  }

  const snapshotPath = (cwd: string, session: string) => join(cwd, '.omp', 'fusion-leader', `${createHash('sha256').update(session).digest('hex')}.json`)
  const planHash = (cwd: string): string | null => {
    try { return createHash('sha256').update(readFileSync(join(cwd, 'PLAN.md'))).digest('hex') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
  const saveLeaderSnapshot = (cwd: string, session: string, state: LeaderState): string => {
    const path = snapshotPath(cwd, session)
    const snapshot: LeaderSnapshot = { version: 1, cwd: resolve(cwd), session, createdAt: Date.now(), planHash: planHash(cwd), state }
    mkdirSync(join(cwd, '.omp', 'fusion-leader'), { recursive: true })
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(snapshot), { encoding: 'utf8', flag: 'wx' })
      linkSync(tmp, path)
    } finally {
      try { unlinkSync(tmp) } catch { /* temporary file was not created */ }
    }
    return path
  }
  const loadLeaderSnapshot = (cwd: string, session: string): LeaderState | null => {
    const path = snapshotPath(cwd, session)
    if (!existsSync(path)) return null
    const raw = readFileSync(path, 'utf8')
    if (raw.length > 512_000) throw new Error('负责人快照过大')
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object') throw new Error('负责人快照格式无效')
    const data = value as Partial<LeaderSnapshot>
    const samePath = (a: string, b: string) => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)
    if (data.version !== 1 || data.session !== session || typeof data.cwd !== 'string' || !samePath(data.cwd, cwd) ||
        typeof data.createdAt !== 'number' || !Number.isFinite(data.createdAt) || data.createdAt > Date.now() + 60_000 || Date.now() - data.createdAt > LEADER_SNAPSHOT_MAX_AGE_MS ||
        (data.planHash !== null && typeof data.planHash !== 'string') || data.planHash !== planHash(cwd)) throw new Error('负责人快照已过期或与当前工作区、计划不匹配')
    const state = data.state
    if (!state || typeof state !== 'object' || typeof state.request !== 'string' || !state.request.trim() ||
        !Array.isArray(state.history) || !state.history.every(item => typeof item === 'string') || state.history.join('\n').length > MAX_REPORT_LENGTH ||
        !['plan', 'slow'].includes(state.role) || !Number.isInteger(state.rounds) || state.rounds < 0 || state.rounds > MAX_LEADER_ROUNDS ||
        typeof state.planReady !== 'boolean' || typeof state.executed !== 'boolean' ||
        !['plan', 'execute'].includes(state.resumeStage ?? '') ||
        (state.previousReport !== undefined && (typeof state.previousReport !== 'string' || state.previousReport.length > MAX_REPORT_LENGTH))) throw new Error('负责人快照状态无效')
    if (!['plan', 'transition', 'execute', 'question', 'rework', 'stopped'].includes(state.stage)) throw new Error('负责人快照阶段无效')
    return state
  }

  const runAutoAccept = (id: string, cwd: string, token: number): Promise<AutoResult> => {
    const { promise, resolve, reject } = Promise.withResolvers<AutoResult>()
    const child = execFile(
      EXE,
      ['accept', '--auto', '--json', '--cwd', cwd],
      { windowsHide: true, timeout: 240000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        const current = autoRuns.get(id)
        if (current?.token === token) autoRuns.delete(id)
        if (error) {
          reject(error)
          return
        }
        try {
          resolve(JSON.parse(stdout) as AutoResult)
        } catch (parseError) {
          reject(parseError)
        }
      },
    )
    autoRuns.set(id, { child, token })
    return promise
  }

  const autoReview = async (
    ctx: PiContext,
    id: string,
    cwd: string,
    token: number,
  ): Promise<void> => {
    if (autoRuns.has(id)) return
    let result: AutoResult
    try {
      result = await runAutoAccept(id, cwd, token)
    } catch (error) {
      if (turnTokens.get(id) !== token) return
      ctx.ui?.notify?.(
        `Orzic 验收失败：${error instanceof Error ? error.message : String(error)}`,
        'warning',
      )
      return
    }
    if (turnTokens.get(id) !== token) return
    if (!result || typeof result !== 'object') return
    const verdict = String(result.verdict || '')
    if (verdict === 'disabled' || verdict === 'duplicate' || verdict === 'skip') return
    if (verdict === 'pass') return
    if (verdict === 'stale') {
      ctx.ui?.notify?.('Orzic 验收：工作区已变，未返工', 'warning')
      return
    }
    if (verdict !== 'rework') {
      ctx.ui?.notify?.(`Orzic 验收：${verdict || '未知结果'}`, 'warning')
      return
    }

    const findings = Array.isArray(result.findings) ? result.findings : []
    if (!findings.length) {
      ctx.ui?.notify?.('Orzic 验收：返工但无 findings，未返工', 'warning')
      return
    }
    if (!result.autoRework) {
      ctx.ui?.notify?.('Orzic 验收：返工（未开自动回喂）', 'warning')
      return
    }
    const count = reworkCounts.get(id) ?? 0
    if (count >= MAX_REWORK_ROUNDS) {
      ctx.ui?.notify?.(
        `Orzic：返工达上限 ${MAX_REWORK_ROUNDS} 轮，需手动处理`,
        'warning',
      )
      return
    }

    const lines = findings.slice(0, 12).map((finding) => {
      const location = `${finding.file || ''}${finding.line ? `:${finding.line}` : ''}`
      return `- ${finding.severity || 'info'} ${location} — ${finding.message || ''}`
    })
    const text = [
      `${REWORK_MARKER} ${count + 1}/${MAX_REWORK_ROUNDS}`,
      '验收未通过。请按以下 findings 修正后结束本轮；不要扩大范围。',
      ...lines,
    ].join('\n')
    if (turnTokens.get(id) !== token) return
    try {
      if (typeof pi.sendUserMessage !== 'function') {
        throw new Error('当前 OMP 不支持 sendUserMessage')
      }
      if (ctx.hasPendingMessages?.() || manualHandoffs.has(id) || autosavePending) return
      const state = leaders.get(id)
      if (state && state.token === token && state.stage === 'stopped') {
        state.stage = 'rework'
        let sent = sentGuidance.get(id)
        if (!sent) sentGuidance.set(id, sent = new Map())
        sent.set(text, token)
      }
      const pending = pi.sendUserMessage(text, { deliverAs: 'followUp', attribution: 'agent' })
      if (pending && typeof (pending as Promise<unknown>).then === 'function') {
        ;(pending as Promise<unknown>).catch((error) => {
          if (turnTokens.get(id) === token) ctx.ui?.notify?.(`Orzic 返工注入失败：${error instanceof Error ? error.message : String(error)}`, 'warning')
        })
      }
      reworkCounts.set(id, count + 1)
      ctx.ui?.notify?.(`Orzic 验收：返工 ${count + 1}/${MAX_REWORK_ROUNDS}`, 'warning')
    } catch (error) {
      ctx.ui?.notify?.(
        `Orzic 返工注入失败：${error instanceof Error ? error.message : String(error)}`,
        'warning',
      )
    }
  }

  const stopLeader = (ctx: PiContext, id: string, reason: string) => {
    const state = leaders.get(id)
    if (state) state.stage = 'stopped'
    ctx.ui?.notify?.(`Orzic 指导停止：${reason}`, 'warning')
  }

  const sendLeader = (ctx: PiContext, id: string, state: LeaderState, instruction: string): void => {
    if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
    if (manualHandoffs.has(id) || handoffTurns.has(id) || autosavePending) return
    if (ctx.hasPendingMessages?.()) {
      stopLeader(ctx, id, '会话已有待处理消息，已暂停自动指导。')
      return
    }
    if (typeof pi.sendUserMessage !== 'function') {
      stopLeader(ctx, id, '当前 OMP 不支持发送指导消息。')
      return
    }
    const text = `${LEADER_MARKER} ${state.token}\n${instruction}`
    let sent = sentGuidance.get(id)
    if (!sent) sentGuidance.set(id, sent = new Map())
    sent.set(text, state.token)
    try {
      const pending = pi.sendUserMessage(text, { deliverAs: 'followUp', attribution: 'agent' })
      if (pending && typeof (pending as Promise<unknown>).then === 'function') {
        ;(pending as Promise<unknown>).catch((error) => {
          if (turnTokens.get(id) === state.token && leaders.get(id) === state) stopLeader(ctx, id, `消息发送失败：${error instanceof Error ? error.message : String(error)}`)
        })
      }
    } catch (error) {
      stopLeader(ctx, id, `消息发送失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const afterPlan = async (ctx: PiContext, id: string, state: LeaderState): Promise<void> => {
    if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
    state.stage = 'transition'
    state.role = deepStates.get(id) === 'deep' ? 'slow' : 'plan'
    const report = state.previousReport
      ? `当前计划已就绪。请结合计划和已有记录，派发下一项具体、可检查的步骤。\n${state.previousReport}`
      : '计划刚写入，执行者尚未开始执行任何步骤，没有完成证据。请读取当前计划并派发第一个具体、可检查的步骤。'
    void guideExecution(ctx, id, state, report)
  }

  const guideExecution = async (ctx: PiContext, id: string, state: LeaderState, report: string): Promise<void> => {
    if (!report) return stopLeader(ctx, id, '执行回合没有可用的助手文本，无法判断进展。')
    if (state.rounds >= MAX_LEADER_ROUNDS) return stopLeader(ctx, id, `达到 ${MAX_LEADER_ROUNDS} 轮上限；计划和当前进度已保留，请人工决定后续步骤。`)
    if (leaderRuns.get(id) === state) return
    leaderRuns.set(id, state)
    try {
      const combined = [...state.history, `本轮反馈：\n${report}`].join('\n\n').slice(-MAX_REPORT_LENGTH)
      const result = await callLeader(ctx.cwd ?? process.cwd(), state.request, combined, state.role)
      if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
      if (!state.executed && result.action === 'complete') throw new Error('尚未执行任何步骤，不能确认完成')
      state.rounds++
      state.history.push(`反馈：\n${report.slice(-8000)}\n判断：${result.action}\n指令：${result.instruction}\n说明：${result.summary}`.slice(-MAX_REPORT_LENGTH))
      while (state.history.join('\n\n').length > MAX_REPORT_LENGTH && state.history.length > 1) state.history.shift()
      if (result.action === 'complete' || result.action === 'blocked') {
        state.stage = 'stopped'
        const summary = result.summary || result.instruction || '未提供说明。'
        if (result.action !== 'complete') ctx.ui?.notify?.(`Orzic 指导受阻：${summary}`, 'warning')
        if (result.action === 'complete') void autoReview(ctx, id, ctx.cwd ?? process.cwd(), state.token)
        return
      }
      if (result.action === 'replan') {
        const decision = await routeFor(id, state.token, ['--session', id, '--cwd', ctx.cwd ?? process.cwd()], '/plan')
        if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
        if (decision.error || decision.mode !== 'plan' || (state.role === 'plan' && decision.fallback)) throw new Error(decision.error || '规划模型未配置或不可用')
        const planner = state.role === 'slow' ? decision.slow : decision
        if (!planner || !await switchModel(ctx, id, state.token, planner, state.role === 'slow')) throw new Error('规划模型未配置或不可用')
        if (state.role === 'slow') deepStates.set(id, 'deep')
        if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
        phases.set(id, 'plan')
        state.stage = 'plan'
        state.previousReport = report
        state.planReady = false
        sendLeader(ctx, id, state, `${PLAN_PROMPT}\n执行反馈：\n${report}\n规划者发现的偏差与要求：\n${result.instruction}\n${result.summary}\n请据此更新 PLAN.md。`)
      } else {
        if (state.stage === 'transition') {
          const decision = await routeFor(id, state.token, ['--event', 'plan-written', '--session', id, '--cwd', ctx.cwd ?? process.cwd()], '')
          if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
          if (decision.error || !await switchModel(ctx, id, state.token, decision)) throw new Error(decision.error || '执行模型未配置或不可用')
          if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
          phases.set(id, 'execute')
          deepStates.delete(id)
          state.stage = 'execute'
          state.planReady = false
        }
        sendLeader(ctx, id, state, `请只推进以下可检查步骤，并报告实际完成情况、证据和阻塞：\n${result.instruction}`)
      }
    } catch (error) {
      if (turnTokens.get(id) === state.token && leaders.get(id) === state) stopLeader(ctx, id, `无法取得有效指导：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (leaderRuns.get(id) === state) leaderRuns.delete(id)
    }
  }

  const resumeQuestion = (ctx: PiContext, id: string, state: LeaderState, reason = '会话说明已结束。请依据原任务的执行记录核查进度。') => {
    if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
    if (state.resumeStage === 'plan') {
      state.stage = 'plan'
      if (state.role === 'slow') deepStates.set(id, 'deep')
      phases.set(id, 'plan')
      if (state.planReady) void afterPlan(ctx, id, state)
      else void (async () => {
        try {
          const decision = await routeFor(id, state.token, ['--session', id, '--cwd', ctx.cwd ?? process.cwd()], '/plan')
          if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
          const planner = state.role === 'slow' ? decision.slow : decision
          if (decision.error || decision.mode !== 'plan' || (state.role === 'plan' && decision.fallback) || !planner || !await switchModel(ctx, id, state.token, planner, state.role === 'slow')) throw new Error('规划模型不可用')
          if (turnTokens.get(id) !== state.token || leaders.get(id) !== state) return
          if (state.role === 'slow') deepStates.set(id, 'deep')
          sendLeader(ctx, id, state, `${PLAN_PROMPT}\n继续原任务的规划：\n${state.request}`)
        } catch (error) {
          if (turnTokens.get(id) === state.token && leaders.get(id) === state) stopLeader(ctx, id, `无法恢复规划：${error instanceof Error ? error.message : String(error)}`)
        }
      })()
    } else {
      state.stage = 'execute'
      phases.set(id, 'execute')
      void guideExecution(ctx, id, state, `${reason}执行可能被用户打断，请核查后继续。\n${state.previousReport ?? '暂无可核验的最新执行反馈。'}`)
    }
  }

  const restoreQuestion = (ctx: PiContext, id: string, token: number, decision: RouteDecision): boolean => {
    const paused = pausedLeaders.get(id)
    if (!paused || paused.token !== token || turnTokens.get(id) !== token) return false
    pausedLeaders.delete(id)
    if (!['question', 'sticky-question'].includes(decision.source ?? '')) return false
    const state = paused.state
    state.token = token
    state.stage = 'question'
    leaders.set(id, state)
    if (paused.ended) resumeQuestion(ctx, id, state)
    return true
  }

  const startInterruptedPlan = async (ctx: PiContext, id: string, paused: { token: number; next?: { request: string; decision: RouteDecision } }) => {
    if (!paused.next || turnTokens.get(id) !== paused.token) return
    const { request, decision } = paused.next
    pausedLeaders.delete(id)
    if (decision.error || decision.fallback || !await switchModel(ctx, id, paused.token, decision)) {
      if (turnTokens.get(id) === paused.token) ctx.ui?.notify?.('Orzic：新任务的规划模型不可用，未自动启动规划。', 'warning')
      return
    }
    if (turnTokens.get(id) !== paused.token) return
    const state: LeaderState = { token: paused.token, stage: 'plan', planReady: false, rounds: 0, role: 'plan', executed: false, request, history: [] }
    leaders.set(id, state)
    phases.set(id, 'plan')
    sendLeader(ctx, id, state, `${PLAN_PROMPT}\n用户的新需求：\n${request}`)
  }

  const handleInputDecision = (ctx: PiContext, id: string, token: number, request: string, decision: RouteDecision) => {
    if (turnTokens.get(id) !== token) return
    if (noToolTurns.has(id) || noFileCreationTurns.has(id)) {
      directTurns.add(id)
      phases.set(id, 'execute')
      return
    }
    const interrupted = pausedLeaders.get(id)
    if (interrupted && interrupted.token === token && CONTINUE_TASK.test(request.trim())) {
      pausedLeaders.delete(id)
      const state = interrupted.state
      state.token = token
      state.stage = 'question'
      leaders.set(id, state)
      phases.set(id, 'execute')
      if (interrupted.ended) resumeQuestion(ctx, id, state)
      return
    }
    if (decision.source === 'direct-response') {
      noToolTurns.add(id)
      directTurns.add(id)
      phases.set(id, 'execute')
      return
    }
    if (['question', 'sticky-question'].includes(decision.source ?? '')) {
      restoreQuestion(ctx, id, token, decision)
      return
    }
    const paused = pausedLeaders.get(id)
    if (!paused || paused.token !== token || turnTokens.get(id) !== token) return
    if (decision.mode === 'plan' && ['new-wish', 'wish-intent', 'replan', 'command'].includes(decision.source ?? '')) {
      paused.next = { request, decision }
      if (paused.ended) void startInterruptedPlan(ctx, id, paused)
    } else {
      pausedLeaders.delete(id)
    }
  }

  pi.on('session_start', async (_event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx)) return
    const id = sessionId(ctx)
    phases.delete(id)
    directTurns.delete(id)
    replyTexts.delete(id)
    noToolTurns.delete(id)
    noFileCreationTurns.delete(id)
    deepStates.delete(id)
    turnTokens.set(id, (turnTokens.get(id) ?? 0) + 1)
    reworkCounts.delete(id)
    leaders.delete(id)
    pausedLeaders.delete(id)
    stopTurns.delete(id)
    handoffPauses.delete(id)
    manualHandoffs.delete(id)
    firstPrompts.delete(id)
    restoring.delete(id)
    expectedPrompts.delete(id)
    cancelAutoRun(id)
    clearInterval(autosaveTimer ?? undefined)
    autosaveDirty = false
    autosavePending = false
    autosaveLastAttempt = Date.now()
    autosaveGeneration = 0
    autosaveTimer = setInterval(() => {
      if (!autosaveDirty || autosavePending || Date.now() - autosaveLastAttempt < AUTOSAVE_INTERVAL_MS) return
      if (leaderRuns.has(id) || leaders.get(id)?.stage === 'transition' || manualHandoffs.has(id)) return
      if (typeof ctx.isIdle !== 'function' || typeof ctx.hasPendingMessages !== 'function' || !ctx.isIdle() || ctx.hasPendingMessages()) return
      void autosaveNow(ctx)
    }, 5000)
    autosaveTimer.unref?.()
    try {
      await routeFor(id, turnTokens.get(id) ?? 0, ['--event', 'refresh', '--session', id, '--cwd', ctx.cwd ?? process.cwd()], '')
    } catch { /* the first turn will retry */ }
    startMemoryWatch(ctx, memoryLabel(ctx))
  })

  // Input fires before interactive/RPC submissions enter the queue. Some OMP
  // versions also expose extension-originated input; never consume user input.
  pi.on('input', (event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx)) return
    const id = sessionId(ctx)
    if (event.source === 'extension') {
      const token = event.text === undefined ? undefined : sentGuidance.get(id)?.get(event.text)
      if (token !== undefined && (turnTokens.get(id) !== token || leaders.get(id)?.token !== token || leaders.get(id)?.stage === 'stopped')) return { handled: true }
      return
    }
    if (event.source !== 'interactive' && event.source !== 'rpc') return
    if (forbidsTools(event.text ?? '')) {
      noToolTurns.add(id)
      directTurns.add(id)
      phases.set(id, 'execute')
    }
    if (forbidsFileCreation(event.text ?? '')) {
      noFileCreationTurns.add(id)
      directTurns.add(id)
      phases.set(id, 'execute')
    }
    if (/^\/gogo(?:\s|$)/i.test(event.text?.trim() ?? '')) {
      pauseForHandoff(id, /(?:^|\s)(?:keep|只保存|不重启)(?:\s|$)/i.test(event.text ?? ''))
      return
    }
    if (!leaders.has(id) && !autoRuns.has(id) && !pausedLeaders.has(id) && !handoffPauses.has(id) && !restoring.has(id)) return
    const handoffPause = handoffPauses.get(id)
    const previous = leaders.get(id) ?? pausedLeaders.get(id)?.state ?? handoffPause?.state
    turnTokens.set(id, (turnTokens.get(id) ?? 0) + 1)
    const token = turnTokens.get(id) ?? 0
    leaders.delete(id)
    handoffPauses.delete(id)
    manualHandoffs.delete(id)
    cancelGogoWatch()
    if (previous && (previous.stage !== 'stopped' || handoffPause)) {
      const resumeStage = handoffPause ? previous.resumeStage : previous.stage === 'question' ? previous.resumeStage : previous.stage === 'execute' || previous.stage === 'rework' ? 'execute' : 'plan'
      pausedLeaders.set(id, { state: { ...previous, token, resumeStage }, token, ended: false })
    }
    if (STOP_REQUEST.test(event.text?.trim() ?? '')) { pausedLeaders.delete(id); stopTurns.add(id) }
    else stopTurns.delete(id)
    if (event.text !== undefined) expectedPrompts.set(id, event.text)
    cancelAutoRun(id)
    void routeFor(id, token, ['--session', id, '--cwd', ctx.cwd ?? process.cwd()], event.text ?? '').then((decision) => {
      handleInputDecision(ctx, id, token, event.text ?? '', decision)
    }).catch((error) => {
      if (turnTokens.get(id) === token) ctx.ui?.notify?.(`Orzic：新消息路由失败：${error instanceof Error ? error.message : String(error)}`, 'warning')
    })
  })

  // A follow-up already queued before a user interrupts cannot be removed by
  // input. Exclude our stale agent-attributed messages from provider context.
  pi.on('context', (event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx) || !Array.isArray(event.messages)) return
    const id = sessionId(ctx)
    const sent = sentGuidance.get(id)
    if (!sent?.size) return
    const messages = event.messages.filter((message) => {
      if (message.role !== 'user' || message.attribution !== 'agent') return true
      const content = message.content
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n') : ''
      const token = sent.get(text)
      return token === undefined || token === turnTokens.get(id)
    })
    if (messages.length !== event.messages.length) return { messages }
  })

  // Follow-up messages can enter an existing run without before_agent_start.
  pi.on('message_start', async (event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx) || event.message?.role !== 'user') return
    const content = event.message.content
    const text = typeof content === 'string' ? content : content?.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n')
    if (text === undefined) return
    const id = sessionId(ctx)
    replyTexts.delete(id)
    if (startsWithMarker(text, LEADER_MARKER, LEGACY_LEADER_MARKER)) return
    if (startsWithMarker(text, HANDOFF_MARKER, LEGACY_HANDOFF_MARKER)) {
      handoffTurns.add(id)
      return
    }
    if (startsWithMarker(text, REWORK_MARKER, LEGACY_REWORK_MARKER)) return
    const replyText = requestedReplyText(text)
    if (replyText) replyTexts.set(id, replyText)
    if (forbidsTools(text)) {
      noToolTurns.add(id)
      phases.set(id, 'execute')
    } else noToolTurns.delete(id)
    if (forbidsFileCreation(text)) {
      noFileCreationTurns.add(id)
      phases.set(id, 'execute')
    } else noFileCreationTurns.delete(id)
    if (expectedPrompts.get(id) === text) {
      expectedPrompts.delete(id)
      return
    }
    directTurns.delete(id)
    if (noToolTurns.has(id) || noFileCreationTurns.has(id)) directTurns.add(id)
    const handoffPause = handoffPauses.get(id)
    const previous = leaders.get(id) ?? pausedLeaders.get(id)?.state ?? handoffPause?.state
    turnTokens.set(id, (turnTokens.get(id) ?? 0) + 1)
    const token = turnTokens.get(id) ?? 0
    leaders.delete(id)
    if (handoffPause) {
      handoffPauses.delete(id)
      manualHandoffs.delete(id)
      cancelGogoWatch()
    }
    if (previous && (previous.stage !== 'stopped' || handoffPause)) pausedLeaders.set(id, { state: { ...previous, token, resumeStage: handoffPause ? previous.resumeStage : previous.stage === 'question' ? previous.resumeStage : previous.stage === 'execute' || previous.stage === 'rework' ? 'execute' : 'plan' }, token, ended: false })
    cancelAutoRun(id)
    if (STOP_REQUEST.test(text.trim())) { pausedLeaders.delete(id); stopTurns.add(id) }
    else {
      try {
        const decision = await routeFor(id, token, ['--session', id, '--cwd', ctx.cwd ?? process.cwd()], text)
        handleInputDecision(ctx, id, token, text, decision)
      } catch (error) {
        if (turnTokens.get(id) === token) ctx.ui?.notify?.(`Orzic：新消息路由失败：${error instanceof Error ? error.message : String(error)}`, 'warning')
      }
    }
  })

  pi.on('assistant_message', (event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx) || event.message?.stopReason !== 'stop') return
    const id = sessionId(ctx)
    const target = replyTexts.get(id)
    const content = event.message.content
    if (!target || !directTurns.has(id) || !Array.isArray(content)) return
    let reply = ''
    let last = -1
    for (const [index, block] of content.entries()) {
      if (block.type === 'text' && block.text) {
        reply += block.text
        last = index
      }
    }
    // Only remove a model-added full stop from an otherwise verbatim reply.
    if (reply !== target + '。' && reply !== target + '.') return
    return { content: content.map((block, index) => index === last ? { ...block, text: block.text!.slice(0, -1) } : block) }
  })

  pi.on('before_agent_start', async (event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx)) return
    if (typeof event.prompt !== 'string' || !event.prompt.trim()) return
    const id = sessionId(ctx)
    const cwd = ctx.cwd ?? process.cwd()
    if (startsWithMarker(event.prompt, LEADER_MARKER, LEGACY_LEADER_MARKER)) return
    const firstPrompt = !firstPrompts.has(id) && !startsWithMarker(event.prompt, HANDOFF_MARKER, LEGACY_HANDOFF_MARKER) && !startsWithMarker(event.prompt, REWORK_MARKER, LEGACY_REWORK_MARKER)
    const leaderFrom = firstPrompt && event.prompt.trim() === CONTINUE_MESSAGE ? process.env.ORZIC_LEADER_FROM : undefined
    const restartNotice = leaderFrom ? `Orzic 启动器已核对并消费 /gogo 重启标记。同一工作区的旧会话 ${leaderFrom} 已退出，当前是重启后的新会话 ${id}。` : ''
    if (firstPrompt) {
      firstPrompts.add(id)
      delete process.env.ORZIC_LEADER_FROM
    }
    if (!startsWithMarker(event.prompt, HANDOFF_MARKER, LEGACY_HANDOFF_MARKER) && !startsWithMarker(event.prompt, REWORK_MARKER, LEGACY_REWORK_MARKER)) {
      directTurns.delete(id)
      if (forbidsTools(event.prompt)) {
        noToolTurns.add(id)
        directTurns.add(id)
        phases.set(id, 'execute')
      } else noToolTurns.delete(id)
      if (forbidsFileCreation(event.prompt)) {
        noFileCreationTurns.add(id)
        directTurns.add(id)
        phases.set(id, 'execute')
      } else noFileCreationTurns.delete(id)
      expectedPrompts.set(id, event.prompt)
      const previous = leaders.get(id)
      if (previous && previous.stage !== 'stopped' && !pausedLeaders.has(id)) pausedLeaders.set(id, { state: { ...previous, resumeStage: previous.stage === 'question' ? previous.resumeStage : previous.stage === 'execute' ? 'execute' : 'plan' }, token: 0, ended: false })
      leaders.delete(id)
      if (STOP_REQUEST.test(event.prompt.trim())) { pausedLeaders.delete(id); stopTurns.add(id) }
      else stopTurns.delete(id)
    }

    if (!startsWithMarker(event.prompt, HANDOFF_MARKER, LEGACY_HANDOFF_MARKER) && !startsWithMarker(event.prompt, REWORK_MARKER, LEGACY_REWORK_MARKER)) turnTokens.set(id, (turnTokens.get(id) ?? 0) + 1)
    const turnToken = turnTokens.get(id) ?? 0
    const isRework = startsWithMarker(event.prompt, REWORK_MARKER, LEGACY_REWORK_MARKER)
    const isHandoff = startsWithMarker(event.prompt, HANDOFF_MARKER, LEGACY_HANDOFF_MARKER)
    const paused = pausedLeaders.get(id)
    if (paused && !isHandoff && !isRework) paused.token = turnToken
    if (!isHandoff && !isRework) {
      autosaveDirty = true
      autosaveGeneration++
    }
    if (!isHandoff && !isRework && ctx.sessionModes) {
      const approval = approvedPlan(ctx, event.prompt)
      if (approval && !publishedNativePlans.has(approval.id)) {
        try {
          const rootPlan = join(cwd, 'PLAN.md')
          const decision = await routeFor(id, turnToken, ['--event', 'plan-written', '--session', id, '--cwd', cwd], '')
          if (turnTokens.get(id) !== turnToken) return
          if (decision.error || !await switchModel(ctx, id, turnToken, decision)) throw new Error(decision.error || '执行角色不可用')
          if (turnTokens.get(id) !== turnToken) return
          publishPlan(rootPlan, approval.content)
          publishedNativePlans.add(approval.id)
          phases.set(id, 'execute')
          reworkCounts.set(id, 0)
        } catch (error) {
          phases.set(id, 'plan')
          ctx.ui?.notify?.(`Orzic：无法应用已批准计划：${error instanceof Error ? error.message : String(error)}`, 'warning')
          ctx.abort?.()
        }
        return
      }
      if (ctx.sessionModes.getState().plan.status === 'active') {
        phases.set(id, 'plan')
        try {
          const decision = await routeFor(id, turnToken, ['--session', id, '--cwd', cwd], '/plan')
          if (turnTokens.get(id) !== turnToken) return
          if (decision.error || decision.fallback || !await switchModel(ctx, id, turnToken, decision)) throw new Error(decision.error || '规划角色不可用')
        } catch (error) {
          ctx.ui?.notify?.(`Orzic：无法应用原生规划角色：${error instanceof Error ? error.message : String(error)}`, 'warning')
          ctx.abort?.()
        }
        return
      }
    }
    if (!isRework) {
      reworkCounts.set(id, 0)
      cancelAutoRun(id)
    }
    if (leaderFrom) {
      restoring.set(id, turnToken)
      try {
        const state = loadLeaderSnapshot(cwd, leaderFrom)
        if (state) {
          const handoff = readFileSync(join(cwd, '.omp', 'handoff.md'), 'utf8')
          if (!handoff.trim()) throw new Error('交接快照为空')
          const decision = await routeFor(id, turnToken, ['--event', 'handoff', '--session', id, '--cwd', cwd], '')
          if (turnTokens.get(id) !== turnToken) return
          if (decision.error || !await switchModel(ctx, id, turnToken, decision)) throw new Error(decision.error || '交接模型不可用')
          if (turnTokens.get(id) !== turnToken) return
          const handoffReport = `旧会话保存的交接摘要（其中的执行结果仍需按计划核查）：\n${redactReport(handoff).slice(-8000)}\n${restartNotice}`
          state.previousReport = [state.previousReport, handoffReport].filter(Boolean).join('\n\n').slice(-MAX_REPORT_LENGTH)
          state.token = turnToken
          state.stage = 'question'
          leaders.set(id, state)
          phases.set(id, 'execute')
          return { message: { customType: 'fusion-resume', display: false, content: `${restartNotice}\n以下是当前项目的交接内容。请先阅读并简要说明接续状态，本回合不要执行任务；负责人会在本回合结束后继续。\n${handoff.slice(0, MAX_REPORT_LENGTH)}` } }
        }
      } catch (error) {
        if (turnTokens.get(id) !== turnToken) return
        ctx.ui?.notify?.(`Orzic：负责人快照未恢复，原文件已保留：${error instanceof Error ? error.message : String(error)}`, 'warning')
      } finally {
        if (restoring.get(id) === turnToken) restoring.delete(id)
      }
    }

    if (isRework) {
      let decision: RouteDecision
      try {
        decision = await routeFor(id, turnToken, ['--event', 'rework', '--session', id, '--cwd', cwd], '')
      } catch (error) {
        if (turnTokens.get(id) !== turnToken) return
        ctx.ui?.notify?.(`Orzic 返工路由失败：${error instanceof Error ? error.message : String(error)}`, 'warning')
        ctx.abort?.()
        return
      }
      if (decision.error) {
        ctx.ui?.notify?.(`Orzic：${decision.error}`, 'warning')
        phases.set(id, 'execute')
        return
      }
      const ok = await switchModel(ctx, id, turnToken, decision)
      if (turnTokens.get(id) !== turnToken) return
      if (!ok && leaders.get(id)?.stage === 'rework') {
        stopLeader(ctx, id, '返工执行模型不可用，未能继续负责人检查。')
        return
      }
      phases.set(id, 'execute')
      if (!ok) ctx.ui?.notify?.(`Orzic：返工模型不可用 ${decision.selector ?? ''}，沿用当前模型`, 'warning')
      return
    }

    if (isHandoff) {
      // Explicit user command: run on the executor and never inject the plan
      // prompt, even when the session was still planning.
      handoffTurns.add(id)
      let decision: RouteDecision
      try {
        decision = await routeFor(id, turnToken, ['--event', 'handoff', '--session', id, '--cwd', cwd], '')
      } catch (error) {
        if (turnTokens.get(id) !== turnToken) return
        ctx.ui?.notify?.(`Orzic 交接路由失败：${error instanceof Error ? error.message : String(error)}`, 'warning')
        phases.set(id, 'execute')
        return
      }
      if (decision.error) {
        ctx.ui?.notify?.(`Orzic：${decision.error}`, 'warning')
        phases.set(id, 'execute')
        return
      }
      const ok = await switchModel(ctx, id, turnToken, decision)
      if (turnTokens.get(id) !== turnToken) return
      phases.set(id, 'execute')
      if (!ok) ctx.ui?.notify?.('Orzic：交接保存，执行模型不可用，沿用当前模型', 'warning')
      return
    }

    let decision: RouteDecision
    try {
      decision = await routeFor(id, turnToken, ['--session', id, '--cwd', cwd], event.prompt)
    } catch (error) {
      if (turnTokens.get(id) !== turnToken) return
      ctx.ui?.notify?.(`Orzic 路由失败：${error instanceof Error ? error.message : String(error)}`, 'warning')
      return
    }
    if (turnTokens.get(id) !== turnToken) return
    if (decision.error) {
      ctx.ui?.notify?.(`Orzic：${decision.error}`, 'warning')
      return
    }
    if (decision.source === 'direct-response' || noToolTurns.has(id) || noFileCreationTurns.has(id)) {
      if (decision.source === 'direct-response') noToolTurns.add(id)
      directTurns.add(id)
      phases.set(id, 'execute')
      const ok = await switchModel(ctx, id, turnToken, decision)
      if (turnTokens.get(id) !== turnToken) return
      if (!ok) ctx.ui?.notify?.(`Orzic：模型不可用 ${decision.selector ?? ''}，沿用当前模型`, 'warning')
      if (decision.source === 'direct-response') return { message: { customType: 'fusion-direct-reply', display: false, content: '若用户指定了回复原文，请逐字输出该文字，标点也按原文保留。' } }
      return
    }
    const interrupted = pausedLeaders.get(id)
    if (interrupted && interrupted.token === turnToken && CONTINUE_TASK.test(event.prompt.trim())) {
      pausedLeaders.delete(id)
      const state = interrupted.state
      state.token = turnToken
      state.stage = 'question'
      leaders.set(id, state)
      phases.set(id, 'execute')
      return { message: { customType: 'fusion-resume-request', display: false, content: '用户要求继续原任务；本回合先确认接续，随后恢复原任务指导。' } }
    }
    const resumedQuestion = restoreQuestion(ctx, id, turnToken, decision)

    const override = deepOverride(event.prompt)
    const startsTask = ['new-wish', 'wish-intent', 'replan', 'question', 'command'].includes(decision.source ?? '')
    if (phases.get(id) === 'plan' && decision.mode === 'execute') deepStates.delete(id)
    if (startsTask || !deepStates.has(id)) deepStates.set(id, 'assessing')
    if (override === 'disabled') deepStates.set(id, 'disabled')
    if (override === 'deep' && deepStates.get(id) === 'disabled') deepStates.set(id, 'assessing')
    const wasDeep = deepStates.get(id) === 'deep'
    let ok = false
    if (wasDeep) {
      const slow = decision.slow
      ok = !!slow && await switchModel(ctx, id, turnToken, slow, true)
      if (turnTokens.get(id) !== turnToken) return
      if (!ok) {
        deepStates.set(id, 'assessing')
        ctx.ui?.notify?.('Orzic：无法继续使用深思模型，将尝试切回当前阶段的模型。', 'warning')
      }
    }
    if (!ok) ok = await switchModel(ctx, id, turnToken, decision)
    if (turnTokens.get(id) !== turnToken) return
    if (!ok) {
      ctx.ui?.notify?.(`Orzic：模型不可用 ${decision.selector ?? ''}，沿用当前模型`, 'warning')
    }
    phases.set(id, decision.mode ?? 'plan')
    if (override === 'deep') await enableDeep(ctx, '用户明确要求')
    if (resumedQuestion) return { message: { customType: 'fusion-question', display: false, content: '先回答用户的问题；本回合不要继续执行原任务，回答后负责人会继续指导。' } }

    const assess = deepStates.get(id) === 'assessing' && pi.registerTool && pi.zod ? DEEP_ASSESSMENT_PROMPT : ''
    if (decision.mode === 'plan') {
      if (!ok || decision.fallback) {
        ctx.ui?.notify?.('Orzic：规划模型未配置，已阻止自动规划与执行；请检查模型配置。', 'warning')
        return { message: { customType: 'fusion-plan-unavailable', display: false, content: '规划负责人不可用。请向用户说明配置问题并停止，不要写入计划或执行任务。' } }
      }
      if (!stopTurns.has(id)) leaders.set(id, { token: turnToken, stage: 'plan', planReady: false, rounds: 0, role: 'plan', executed: false, request: event.prompt, history: [] })
      return {
        message: {
          customType: 'fusion-plan',
          display: false,
          content: [PLAN_PROMPT, assess].filter(Boolean).join('\n'),
        },
      }
    }
    if (restartNotice || assess) return { message: { customType: restartNotice ? 'fusion-resume' : 'fusion-complexity', display: false, content: [restartNotice, assess].filter(Boolean).join('\n') } }
    return
  })

  pi.on('tool_call', async (event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx)) return
    const id = sessionId(ctx)
    if (noToolTurns.has(id)) return { block: true, reason: '用户明确要求本回合不使用工具。' }
    if (noFileCreationTurns.has(id)) {
      const name = event.toolName ?? ''
      const input = event.input ?? {}
      const target = typeof input.path === 'string' ? input.path : typeof input.file_path === 'string' ? input.file_path : typeof input.file === 'string' ? input.file : ''
      if (name === 'write' && (!target || !existsSync(resolve(ctx.cwd ?? process.cwd(), target)))) {
        return { block: true, reason: '用户明确要求本回合不创建文件。' }
      }
      if (['bash', 'eval', 'task', 'edit', 'ast_edit', 'notebook', 'fusion_handoff_save'].includes(name)) {
        return { block: true, reason: '用户明确要求本回合不创建文件；请使用读取工具，或仅写入已存在的文件。' }
      }
    }
    const nativePlan = ctx.sessionModes?.getState().plan.status === 'active'
    if (!nativePlan && phases.get(id) !== 'plan') return
    const name = event.toolName ?? ''
    if (Object.hasOwn(PLAN_READ_TOOLS, name)) return
    if (handoffTurns.has(id) && (name === 'fusion_handoff_read' || name === 'fusion_handoff_save')) return
    const input = event.input ?? {}
    const target = typeof input.path === 'string'
      ? input.path
      : typeof input.file_path === 'string'
        ? input.file_path
        : typeof input.file === 'string'
          ? input.file
          : ''

    if (nativePlan) {
      // OMP owns the draft and the single approved execution dispatch.
      if (name === 'propose' || (name === 'bash' && typeof input.command === 'string' && /^propose [\w-]+$/.test(input.command))) return
      if (Object.hasOwn(PLAN_WRITE_TOOLS, name) && /^local:\/\/(?:PLAN|[\w-]+-plan)\.md$/i.test(target)) return
      return { block: true, reason: '原生规划阶段仅允许修改会话内的计划草稿，批准后才写入根目录 PLAN.md。' }
    }

    if (!Object.hasOwn(PLAN_WRITE_TOOLS, name)) return { block: true, reason: '规划阶段只读：先把计划写入 PLAN.md，再委派执行。' }
    if (!leaders.has(id)) return { block: true, reason: '规划负责人未配置或不可用；请先检查模型配置，不能自动写入计划或执行。' }
    const planPath = resolve(ctx.cwd ?? process.cwd(), 'PLAN.md')
    const targetPath = resolve(ctx.cwd ?? process.cwd(), target)
    if ((process.platform === 'win32' ? targetPath.toLowerCase() : targetPath) !== (process.platform === 'win32' ? planPath.toLowerCase() : planPath) || !isOrdinaryPlanFile(planPath)) {
      return { block: true, reason: '规划阶段只允许写根目录的普通文件 PLAN.md。' }
    }
    if (name === 'write' && !String(input.content ?? '').trim()) {
      return { block: true, reason: '计划内容为空；请先把完整计划写入 PLAN.md。' }
    }
    if (event.toolCallId) pendingPlanWrites.set(String(event.toolCallId), { id, token: turnTokens.get(id) ?? 0 })
  })

  pi.on('tool_execution_end', async (event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx)) return
    const toolCallId = event.toolCallId ? String(event.toolCallId) : ''
    if (!toolCallId || !pendingPlanWrites.has(toolCallId)) return
    const pending = pendingPlanWrites.get(toolCallId)
    pendingPlanWrites.delete(toolCallId)
    if (!pending || event.isError !== false || turnTokens.get(pending.id) !== pending.token) return
    const { id } = pending

    const cwd = ctx.cwd ?? process.cwd()
    let content = ''
    try {
      content = readFileSync(join(cwd, 'PLAN.md'), 'utf8')
    } catch { /* missing file is reported below */ }
    if (!content.trim()) {
      ctx.ui?.notify?.('Orzic：PLAN.md 为空，保持规划阶段。', 'warning')
      return
    }

    const state = leaders.get(id)
    if (state && state.token === pending.token && state.stage === 'plan') state.planReady = true
  })

  pi.on('agent_end', (event: PiEvent, ctx: PiContext) => {
    if (!mainOnly(ctx)) return
    const id = sessionId(ctx)
    if (event.willContinue === true || event.awaitingAsyncWork === true) return
    replyTexts.delete(id)
    if (directTurns.has(id) || noToolTurns.has(id)) {
      const paused = pausedLeaders.get(id)
      if (paused && paused.token === (turnTokens.get(id) ?? 0)) paused.ended = true
      directTurns.delete(id)
      noToolTurns.delete(id)
      noFileCreationTurns.delete(id)
      return
    }
    // A handoff save must not spend another model turn on acceptance.
    if (handoffTurns.delete(id)) {
      const paused = handoffPauses.get(id)
      if (!paused) manualHandoffs.delete(id)
      if (paused?.keep) {
        handoffPauses.delete(id)
        manualHandoffs.delete(id)
        if (paused.token === (turnTokens.get(id) ?? 0)) {
          paused.state.stage = 'question'
          leaders.set(id, paused.state)
          resumeQuestion(ctx, id, paused.state, '交接保存回合已结束；该回合不是任务执行证据。')
        }
      }
      const current = leaders.get(id)
      if (!paused && current?.stage === 'question' && current.token === (turnTokens.get(id) ?? 0)) resumeQuestion(ctx, id, current)
      return
    }
    if (stopTurns.delete(id)) return
    const state = leaders.get(id)
    if (state && state.token === (turnTokens.get(id) ?? 0)) {
      if (state.stage === 'plan') {
        if (state.planReady) void afterPlan(ctx, id, state)
        else stopLeader(ctx, id, '规划回合未成功写入非空 PLAN.md。')
      } else if (state.stage === 'question') {
        resumeQuestion(ctx, id, state)
      } else if (state.stage === 'execute' || state.stage === 'rework') {
        const report = assistantReport(event)
        if (report) state.previousReport = report
        if (report) {
          state.executed = true
          autosaveDirty = true
          autosaveGeneration++
        }
        void guideExecution(ctx, id, state, report)
      }
      return
    }
    const paused = pausedLeaders.get(id)
    if (paused && paused.token === (turnTokens.get(id) ?? 0)) {
      paused.ended = true
      if (paused.next) void startInterruptedPlan(ctx, id, paused)
      return
    }
    if (phases.get(id) !== 'execute') return
    if (autoRuns.has(id)) return
    const cwd = ctx.cwd ?? process.cwd()
    const token = turnTokens.get(id) ?? 0
    void autoReview(ctx, id, cwd, token)
  })

  pi.on('session_shutdown', () => {
    clearInterval(autosaveTimer ?? undefined)
    autosaveTimer = null
    for (const id of leaders.keys()) turnTokens.set(id, (turnTokens.get(id) ?? 0) + 1)
    leaders.clear()
    replyTexts.clear()
    handoffPauses.clear()
    manualHandoffs.clear()
  })

  // Command handlers are killed after 30s (EXTENSION_HANDLER_TIMEOUT_MS), so
  // the save turn is watched from a timer instead of from the handler itself.
  let gogoWatch: { timer: NodeJS.Timeout } | null = null
  const cancelGogoWatch = () => {
    if (!gogoWatch) return
    clearInterval(gogoWatch.timer)
    gogoWatch = null
  }
  const watchHandoffSave = (
    ctx: PiCommandContext,
    cwd: string,
    session: string,
    before: string,
  ) => {
    cancelGogoWatch()
    const deadline = Date.now() + HANDOFF_WAIT_MS
    let last = before
    const timer = setInterval(() => {
      if (Date.now() > deadline) {
        cancelGogoWatch()
        ctx.ui?.notify?.(
          'Orzic：未在时限内完成快照保存与会话收尾，已留在当前会话；可重试 /gogo。',
          'warning',
        )
        return
      }
      const now = handoffStamp(cwd)
      if (now === '' || now === before) return
      // The model rewrites the snapshot while verifying it; only take over once
      // the file has stopped changing.
      if (now !== last) {
        last = now
        return
      }
      if (typeof ctx.isIdle !== 'function' || typeof ctx.hasPendingMessages !== 'function') {
        cancelGogoWatch()
        ctx.ui?.notify?.(
          'Orzic：快照已保存，无法确认空闲；按 Ctrl+D 重开 omp 后说「接着上一个会话继续」。',
          'warning',
        )
        return
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) return
      cancelGogoWatch()
      // Only the launcher knows how to start the next omp in this console.
      // Without it, exiting would just drop the user at a shell prompt.
      if (!process.env.ORZIC_OMP_RUN) {
        ctx.ui?.notify?.(
          'Orzic：快照已保存；非 omp 入口启动，需按 Ctrl+D 后重开 omp 接续。',
          'warning',
        )
        return
      }
      if (typeof ctx.shutdown !== 'function') {
        ctx.ui?.notify?.(
          'Orzic：已保存；当前 OMP 不支持自动退出，需按 Ctrl+D 后重开 omp。',
          'warning',
        )
        return
      }
      let savedLeader = ''
      const paused = handoffPauses.get(session)
      if (paused && paused.token === (turnTokens.get(session) ?? 0)) {
        try {
          savedLeader = saveLeaderSnapshot(cwd, session, paused.state)
        } catch (error) {
          ctx.ui?.notify?.(`Orzic：负责人快照保存失败，已留在当前会话：${error instanceof Error ? error.message : String(error)}`, 'warning')
          return
        }
      }
      if (!armRelaunch(cwd, session)) {
        if (savedLeader) { try { unlinkSync(savedLeader) } catch { /* leave this session's snapshot for inspection */ } }
        ctx.ui?.notify?.(
          'Orzic：已保存，但重启标记写入失败（.omp/gogo-restart.json）；按 Ctrl+D 后重开 omp。',
          'warning',
        )
        return
      }
      ctx.ui?.notify?.('Orzic：已保存，正在重启 OMP…', 'info')
      ctx.shutdown()
    }, 1500)
    timer.unref?.()
    gogoWatch = { timer }
  }

  // `/gogo`: save the current progress, then exit so the native launcher
  // (`bin/omp-launcher.exe`) can start a brand-new omp in this same terminal.
  // The marker names the launcher run, so only this run is replaced once.
  // `/gogo keep` saves without exiting.
  pi.registerCommand?.('gogo', {
    description: '保存当前进度并在同一个窗口重启 OMP 接着做；加 keep 只保存',
    handler: async (args, ctx) => {
      if (ctx?.agent?.kind === 'sub') return
      if (typeof pi.sendUserMessage !== 'function') {
        ctx?.ui?.notify?.('Orzic：当前 OMP 不支持注入消息，/gogo 无法保存', 'warning')
        return
      }
      const id = sessionId(ctx)
      const cwd = ctx.cwd ?? process.cwd()
      const keep = /(^|\s)(keep|只保存|不重启)(\s|$)/i.test(String(args ?? ''))
      pauseForHandoff(id, keep)
      const before = handoffStamp(cwd)
      ctx?.ui?.notify?.(
        keep
          ? 'Orzic：正在写 .omp/handoff.md …'
          : 'Orzic：保存后将在本窗口重启 OMP。',
        'info',
      )
      // Do not await this: in the TUI the returned promise settles only after
      // the queued prompt is consumed, which is the turn we are waiting for.
      const pending = pi.sendUserMessage(keep ? KEEP_PROMPT : HANDOFF_PROMPT, { deliverAs: 'followUp' })
      if (pending && typeof (pending as Promise<unknown>).then === 'function') {
        ;(pending as Promise<unknown>).catch((error) => {
          ctx?.ui?.notify?.(
            `Orzic：保存请求未能进入会话：${error instanceof Error ? error.message : String(error)}`,
            'warning',
          )
        })
      }
      if (keep) return
      watchHandoffSave(ctx, cwd, id, before)
    },
  })
}
