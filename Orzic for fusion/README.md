# Orzic for Fusion · OMP（oh-my-pi）配置与接入

Orzic 是面向 Windows 的 OMP 桌面控制台、扩展和 MCP 服务。控制台配置 `modelRoles`、`defaultThinkingLevel` 和路由开关。扩展负责按轮模型路由、`PLAN.md` 规划门禁及 `/gogo` 会话接续。保持可执行文件名 `orzic-fusion.exe`、MCP 服务名 `fusion` 和工具前缀 `fusion_`，以便已有客户端继续接入。

- [构建与运行](#构建与运行) · [OMP 安装与启动](#omp-安装与启动) · [OMP 中文界面](#omp-中文界面omp-chinese-localization)
- [角色与思考强度](#角色与思考强度) · [按轮模型路由与规划门禁](#按轮模型路由与-planmd-规划门禁) · [会话内存与交接](#会话内存与交接)
- [OpenCode](#opencode-接入) · [Codex](#codex-接入) · [Zed](#zed-接入) · [MCP 工具](#mcp-工具) · [验证记录](#验证记录)

## 当前范围

| 客户端 | 能力和接入方式 |
| --- | --- |
| OMP（oh-my-pi） | 控制台管理角色模型、思考强度、路由开关和 MCP 登记。扩展提供按轮路由、规划门禁、会话接续与可选的自动验收及返工 |
| OpenCode | MCP 登记，按回合应用模型与 variant，Fusion 私有配置下创建受控会话，支持手动验收 |
| Codex | MCP 登记，按回合应用模型与 effort，Fusion 创建并管理 Codex thread，支持手动验收 |
| Zed | MCP 登记和角色 profile 同步，返回每轮路由建议，由用户在 Zed 切换 profile |
| Claude Desktop、Cursor、Windsurf、Antigravity、Gemini CLI 等 | MCP 登记。也可手动添加标准 JSON `mcpServers` 目标 |

## 控制台布局

- 无参数启动时创建原生 WebView2 窗口，工作区充足时默认约 `920×640` DIP。顶栏可拖动，双击切换最大化，边缘可缩放。再次打开默认入口会唤起已有默认窗口。WebView2 不可用时回退到 Edge 应用窗口。
- 首页「Agent 与 MCP」按可用宽度排列，桌面双列，窄窗口单列。每项显示能力、MCP 登记状态和「查看配置」。「概览」汇总 Fusion 版本及各客户端能力。内容在顶栏下滚动。
- OMP 详情把路由开关、全局思考强度、规划／执行／验收分组和保存状态放在前面。MCP 注册、会话资源、OMP 环境和汉化状态折叠在下方。OpenCode 和 Codex 详情可在「角色模型」和「受控会话」之间切换。
- 控制台资源随 EXE 提供，页面通过本机 `127.0.0.1` 加载。右上角窗口控件、刷新和退出服务可直接操作。模型弹层支持 `Esc` 关闭并把焦点还给触发按钮。

![Orzic OMP 详情首屏，显示路由开关、全局思考强度、角色分组和已同步状态](screenshots/fusion-omp-920.png)

## OMP 安装与启动

先安装 OMP，再从稳定位置安装 Fusion 扩展。需要复现本文的中文界面时，使用 Windows 上 Bun 安装的 OMP `19.3.0`。构建并准备好 `bin` 后，从本项目目录运行以下命令。使用发布目录中的 EXE 时，请替换为对应路径。[oh-my-pi](https://github.com/can1357/oh-my-pi) · [构建与运行](#构建与运行)

```powershell
bun add -g @oh-my-pi/pi-coding-agent@19.3.0
.\bin\orzic-fusion.exe install-omp
```

`install-omp` 写入 OMP Agent 目录下的 `extensions/fusion-loop.ts` 并登记到 `extensions`，尝试启用 `extensionRenderers.transcriptPresenters`，同时安装 `%LOCALAPPDATA%\OrzicFusion\bin\omp.exe` 启动器并更新用户 `PATH`。打开新终端后运行 `omp --version`，再运行 `omp`。扩展记录安装时的 Fusion EXE 路径，移动 EXE 或更新扩展后从新位置重跑 `install-omp`，再重启 OMP。

启动器按 `ORZIC_OMP_EXE`、`%USERPROFILE%\.bun\bin\omp.exe`、WindowsApps、`PATH` 的顺序寻找真实 OMP。它会跳过自身。解析到 Bun 安装的入口时，启动同一套 Bun 下的 OMP `dist/cli.js`。`uninstall-omp` 移除已登记的 Fusion 扩展及其文件。

日常路由由扩展按需调用 Fusion CLI。注册 `fusion` MCP 后，客户端也可单独拉起 stdio 服务并调用工具。两个入口均可在关闭桌面窗口后使用。

## OMP 中文界面（OMP Chinese localization）

1. 在 Orzic 的 OMP 详情展开「恢复 OMP 汉化」，核对当前 OMP 安装和补丁状态，再点击同名按钮应用。更新 OMP 后可回到此处检查并重新应用。重启 OMP 进程后生效。
2. 此补丁按 OMP `19.3.0` 的 Windows Bun bundle 校对。桌面会按实际终端入口定位 Bun 和 `dist/cli.js`，并核对 `BUN_INSTALL`。独立 OMP EXE 内嵌了 bundle，无法通过此按钮修改。新版文案漂移时，查看「查看仍显示原文的项目」中的未匹配项。
3. 覆盖范围包括 `/settings` 页签、分组、名称、说明和匹配的内置选项，顾问卡片固定标签、活动状态、斜杠命令说明及部分 RPC/ACP 内置命令说明。「魔法关键词」包含组名、五项名称与说明及开关说明。设置 ID、选项值、命令标识，以及 `ultrathink`、`chillax`、`orchestrate`、`workflowz`、`jevify` 等触发词保持原样。主题名、声线名和第三方插件自带文案也保留原样。顾问建议正文由模型生成。

如果采用上述固定版本的 Bun 入口，可用 `omp config set update.auto false` 关闭自动安装更新，避免自动升级覆盖启动器或已应用的补丁。`startup.checkUpdate` 可继续用于检查并提示更新。手动升级后先检查新版本的匹配情况。

也可在项目目录检查或恢复同版本备份。以下 `$bundle` 指向默认 Bun 安装，若安装目录自定义，请指向终端实际使用的 `dist/cli.js` 并用对应的 Bun 执行。

```powershell
$bundle = Join-Path $env:USERPROFILE '.bun\install\global\node_modules\@oh-my-pi\pi-coding-agent\dist\cli.js'
bun .\tools\patch-omp-advisor-zh.mjs --check --bundle $bundle --json
# 需要恢复上游原文时执行，再重启 OMP
bun .\tools\patch-omp-advisor-zh.mjs --restore --bundle $bundle
```

应用补丁会保留 `cli.js.zh-backup` 和版本记录，`--restore` 校验同版本备份后还原。`--check` 查询匹配与应用状态。规则和词库随桌面 EXE 提供，来源与许可见 [omp-zh-settings.json](tools/omp-zh-settings.json)。桌面规则计数和实际终端显示见[验证记录](#验证记录)。

![Orzic 的恢复 OMP 汉化面板，显示三组补丁规则计数和保留原文提示](screenshots/fusion-omp-zh-920.png)

## OMP 设置备份与换机恢复

在 Orzic 的 OMP 详情打开「备份与换机恢复」，点击「备份或更新」。默认文件是 `%USERPROFILE%\.omp\agent\settings.omp-backup.json`。每次点击都会读取当时已经保存的设置，可反复更新同一文件。也可填入私有同步目录下以 `.omp-backup.json` 结尾的完整路径，由现有同步软件传输。

换机后安装 OMP 和新版 Orzic，执行 `install-omp`，再用「从备份恢复」选择备份路径。恢复会合并同名设置、角色、模型和主题，保留目标机已有的服务商认证和连接地址。已有配置的原始副本保存在目标机 `orzic-backup` 中。重开 OMP 后生效。若使用本机模型代理，在新机装好并启动代理。凭据重新登录或配置，MCP 按新机路径重新登记。

可从终端更新同一文件，便于接入现有定时任务。省略路径时使用默认文件。

```powershell
.\orzic-fusion.exe omp-backup 'D:\PrivateSync\settings.omp-backup.json'
.\orzic-fusion.exe omp-restore 'D:\PrivateSync\settings.omp-backup.json'
```

迁移文件包含支持的全局 OMP 设置、模型服务商和所选自定义主题。项目级 `.omp/config.yml` 随项目迁移。其他自定义扩展、MCP 命令、凭据、会话和本机补丁在各自的安装或登录流程处理。OMP 汉化可用控制台恢复，白框和中文标题按兼容版本应用。

## 会话内存与交接

支持会话资源的 Agent 在详情页提供「会话资源」，OMP 中默认折叠。

- **口径**：本机进程常驻内存（RSS / Windows Working Set），单位 GB/MB；不是 token、费用、会话文件或云端模型的上下文。采样时间与“进程级 / 本次运行”一起显示。
- **默认预警线**：1.75 GiB（1792 MiB），回落到 1.5 GiB 以下才重新武装；同一个进程的一次高占用只提醒一次。`ORZIC_FUSION_MEM_WARN_MB` / `ORZIC_FUSION_MEM_RESET_MB` 可改阈值，主要用于测试。
- **归属**：OMP 由已安装扩展每 5 秒上报本进程 RSS，进程内的多个会话共享这一个数字；OpenCode、Codex 只统计 Fusion 自己启动、并能确认 PID 的运行进程。只有 MCP 注册的客户端（Claude Desktop、Cursor 等）不显示用量，也不猜测。
- **失效**：样本 30 秒过期；读取时还会校验 PID 是否存活、进程创建时间是否一致，进程退出或 PID 复用后立即不再显示。
- **提醒行为**：超过预警线时，OMP 会话内会收到中文提示，详情卡显示“超过预警”。提醒只建议先整理进度再开新对话，不会自动创建会话、压缩、杀进程或删除历史；`/new` 会保留旧会话，`/handoff` 是原会话内压缩，不是新会话。
- **多会话**：同一 Agent 有多个已知会话或运行时，按会话分块显示（会话 ID + 阶段作小标题），不会把多组数据拼成一条；每块各自带工作区、内存和采样时间。
- **交接提纲**：点「复制交接提纲」得到目标 / 已完成 / 未完成 / 决策 / 关键文件 / 下一步的模板，附当前 Agent、会话、工作区、阶段和内存；未上报的字段留空由你补全，不伪造摘要。
- 路由和内存采样的子进程异步运行，避免等待期间卡住 OMP 的输入界面；路由结果仍在模型开始前生效，模型目录刷新仍可能影响开始响应的时间。
- **自动保存**：会话有新内容后，每隔五分钟在空闲时由模型整理并保存交接快照；保存会使用模型，可能产生调用费用。断电时只能恢复已完成保存的内容。`/gogo` 仍可主动保存并重启进程，`/gogo keep` 仍可立即保存。
- **`/gogo` 保存并接续**：在 OMP 输入 `/gogo`，模型整理并保存快照；文件稳定且会话空闲后，扩展写入重启标记并退出 OMP。Fusion 的 `omp.exe` 入口确认标记后在同一终端启动新的 OMP，并传入「接着上一个会话继续」。普通退出不会重启；`/gogo keep` 只保存不退出。
- **接续与负责人恢复**。启动器完成 `/gogo` 后，新 OMP 会话会收到实际重启的信息。任务仍由规划负责人指导时，Fusion 会核对来源会话、工作区、计划内容和快照时效，再把重启事实和交接摘要一并交给负责人。负责人据此判断该核查旧步骤还是派发下一步。`/gogo keep` 保存后会确认留在当前会话，并继续此前的指导。快照不匹配或保存失败时，面板会提示原因。
- **模型不可用时降级**：普通执行或返工角色的模型在本机不存在时，扩展提示并沿用当前模型；负责人指导中的规划或执行模型不可用时会停止指导并提示。交接快照使用仓库相对路径。
- 扩展通过内部命令 `orzic-fusion mem-report` 写入单一状态文件；控制台 API `GET /api/session-memory` 只读该文件。

## Advisor 输出语言

OMP 启动会话时读取 `WATCHDOG.md`。如果希望新生成的顾问建议使用简体中文，可在项目或 OMP Agent 目录的 `WATCHDOG.md` 加入语言要求。启动新 OMP 进程或在交互界面使用 `/restart` 重载。已记录的建议正文会按原文显示。Fusion 的 PASS/REWORK 验收由验收模型另行生成。

## 终端显示

安装扩展后，以下终端显示行为在加载该扩展的 OMP 会话中生效。

- `extensionRenderers.transcriptPresenters: true` 启用工具调用的紧凑显示。`install-omp` 会尝试写入该设置。
- 普通工具调用压成一行，`todo` 返回 `full` 保留任务树。自动保存通知使用按 `fusion-autosave` 类型注册的消息渲染器，在对话区显示一行 `• 已自动保存`。
- 状态栏下方不写 Fusion 状态行：保存、验收、返工都不再占用那一行；模型与思考档位只在底部状态栏内显示。
- `display.showTokenUsage` 为 `false` 时隐藏 token 用量行。开启时可查看宿主提供的时间、token、耗时和吞吐。
- 工具执行期间会清空活动行文案（`setWorkingMessage('')`），宿主自己的计时与 tok/s 尾部仍在。
- Herdr 左侧 Agents 面板的 Working/Idle、任务完成提示来自 Herdr 自身，不受 OMP 配置影响；Orzic 控制台和 `/export` 的 HTML 各有自己的渲染路径，不套用 presenter。
- 改完扩展或配置需要重启 OMP 进程（`/restart` 或退出后 `omp`），旧进程不会热加载。

## 架构

```mermaid
flowchart LR
  GUI["本地控制台<br/>127.0.0.1 + token"] --> Core
  MCP["MCP stdio 服务<br/>orzic-fusion.exe mcp"] --> Core
  Core["fusion 内核<br/>roles / state"] --> OMP["OMP 适配器<br/>omp config / models"]
  Core --> OC["OpenCode 适配器<br/>session.create / run / review"]
  Core --> CX["Codex 适配器<br/>exec / App Server / review"]
  Core --> Conn["连接器<br/>mcpServers + OpenCode mcp + Codex CLI"]
  OMP --> OmpCfg["~/.omp/agent/config.yml"]
  OC --> OcCfg["~/.config/opencode/opencode.json<br/>+ fusion-review.md"]
  CX --> CxCfg["~/.codex/config.toml<br/>+ Fusion 状态"]
  Conn --> Hosts["OMP / OpenCode / Codex / Claude / Cursor / ..."]
```

- `src/roles.rs`：选择器编解码、角色合并。**已知模型选择器优先于后缀拆分**，因此含 `:` 的模型 ID 不会被误判为思考强度。
- `src/route.rs`：每轮路由内核（混合 C）、会话粘性、角色缓存、OMP 扩展安装。
- `extensions/fusion-loop.ts` 在 OMP 消息入口调用 `route`，应用模型和思考强度，检查规划阶段的工具权限，并在 `PLAN.md` 写入成功后交接。
- `src/agents/omp.rs` 通过 `omp config list --json`、`omp models ls --json` 和 `omp --version` 读取状态，通过 `omp config set` 保存配置。OMP 的设置初始化可在缺少主配置时迁移旧配置。
- `src/agents/opencode.rs`：OpenCode v2 适配器。用 `opencode api session.create` 显式绑定工作区，`opencode run --format json` 跑规划/执行/验收；角色选择按回合应用 `--model provider/model#variant`。
- `src/agents/codex.rs` 通过 `model/list` 读模型和思考档，规划与验收使用只读 `codex exec`，执行使用 App Server 的 `thread/resume` 和 `turn/start`，再通过 `thread/read` 回读实际档位。
- `src/connectors.rs` 管理各客户端的 Fusion 登记。OMP 与通用客户端使用 `mcpServers`，OpenCode 使用现有 `mcp` 映射，Codex 通过 `codex mcp add/remove` 写入对应 TOML 条目。
- `src/mcp.rs`：JSON-RPC stdio 服务。
- `src/ui_server.rs` + `src/ui/`：仅监听 `127.0.0.1`，每次启动生成随机 token；页面关闭后自动退出。

## 三部门与角色分派

控制台按三个部门分组，每个角色独立保存模型与思考强度：

| 部门 | 角色 | 当前用途 |
| --- | --- | --- |
| 规划部 | `plan`（主）、`slow`（深度分析） | 新愿望先进入规划；`slow` 供深入调研 |
| 执行部 | `default`（主）、`smol`（轻量）、`autosave`（自动保存） | 按 `PLAN.md` 执行，`autosave` 留空时依次回退到 `smol` 和 `default` |
| 验收部 | `review`（主）、`advisor`（每轮顾问） | 角色可独立配置；自动验收/回喂可按工作区开启 |

OMP 里已有的其他角色会出现在「自定义角色」。每张角色卡独立保存，保存一个角色不会重置其他角色。

保存反馈：保存成功后按钮变为「已保存」，状态栏显示「已保存到 OMP · HH:MM:SS」；没有改动时显示「已同步」，按钮置灰表示当前没有待保存内容。

OMP 的路由先选择 `plan` 或 `default`。模型会根据任务范围、数据风险、故障不确定性和方案取舍判断是否需要深思；复杂时通过 `fusion_deep_reasoning` 切到 `slow` 并显示原因，查看项目后也可升级。简单任务保持原模型，不额外启动分类模型。可以说「这次用深思」或「这次不用深思」覆盖判断；深思模型不可用时会提示检查实际模型与档位。复杂度由模型判断，可能误判；切换到其他模型可能增加耗时和费用。`smol` 仍由 OMP 的子任务使用，`review` / `advisor` 由验收部独立配置。

新任务进入规划后，规划负责人先写出目标、可检查步骤与验收标准，并把计划保存为 `PLAN.md`。随后负责人派发一个步骤，执行模型报告结果和证据；负责人结合原始请求、计划、反馈和可获取的工作区差异，决定继续、重新规划、完成或报告阻碍。启用深思时由 `slow` 担任负责人，否则使用 `plan`。负责人调用会增加模型费用和等待时间；判断依赖可获得的反馈，不能保证模型不会误判。

用户的新消息优先：追问会暂时中断指导，回答后恢复原任务；新的任务按路由重新规划；明确停止则停止指导。负责人无法取得有效结果、模型不可用或达到 12 轮指导上限时会提示并停止，计划和已完成的工作保留。负责人判定完成后，若工作区启用了自动验收，仍会执行验收；启用自动返工时，返工结果会交回负责人检查。

用户明确要求只回复时，Fusion 直接处理该轮。对于明示的回复原文，如果模型仅多加了一个句号，扩展会在最终消息中移除它。工具权限按当轮要求生效，被打断的指导任务等待用户要求继续。复杂或含糊的措辞仍可能被误判。

## OpenCode 接入

控制台从 Agent 列表进入 **OpenCode** 详情，包含 MCP 注册、连接状态、三个角色模型和受控会话。

### MCP 注册

- 用户全局 `~/.config/opencode/opencode.json` 的扁平 `mcp.fusion` 示例。
  ```json
  {
    "mcp": {
      "fusion": {
        "type": "local",
        "command": ["C:\\Tools\\OrzicFusion\\bin\\orzic-fusion.exe", "mcp"],
        "disabled": false
      }
    }
  }
  ```
- 如已有 `mcp.servers`，则在该映射下写入 `fusion`。控制台写入前会备份配置，仅更新可识别的 Fusion 条目。发现同目录 JSONC、无效 JSON 或同名非 Fusion 条目时，会拒绝自动写入。
- `opencode mcp list` 用于确认连接状态。早期 OpenCode CLI `2.4.1` 的一次实测还调用了 `fusion_status`。该记录与下文基于 `--standalone` 的受控会话分开。

### 角色模型

- OpenCode 详情提供 `plan` / `execute` / `review` 三个角色，保存到 Fusion 状态 `~/.omp/agent/orzic-fusion-opencode.json`。
- 每轮通过 `opencode run --model provider/model#variant` 应用，不写 OMP `modelRoles`，也不改 OpenCode 根级默认模型。
- 模型目录在 Fusion 私有 OpenCode 配置中查询。variant 来自模型目录，模型或 variant 失效时保存会明确报错。
- 只读验收使用私有配置下的 `config/agents/fusion-review.md`，仅允许 read、glob、grep。验收时独立创建会话。

### 首次使用私有配置

受控会话使用 OpenCode CLI 2.4.2 的 `--standalone`。默认目录是 `~/.omp/agent/opencode-profile/`，也会随 `ORZIC_AGENT_DIR` 或 `PI_CODING_AGENT_DIR` 移动。配置在 `config/opencode.json`，数据库为 `opencode.db`。模型目录、凭据、缓存和日志均由私有 CLI 使用专用目录。

需要认证时，从终端运行 `orzic-fusion.exe opencode-auth [provider]`。自定义 provider 写入私有 `config/opencode.json`，再在控制台刷新模型目录。桌面和 TUI 的配置以及凭据继续保存在各自原有位置。旧共享服务内的会话和 Fusion 旧记录仍保留，进入新的执行链路前请重新规划。

### 受控会话

1. 填写工作区与任务，点「开始规划」。Fusion 在私有数据库中创建会话，绑定工作区后用 `plan` agent 运行。
2. 规划完成后按钮变为「确认并执行」；未确认不会进入执行。
3. 确认后，Fusion 在私有数据库中核对会话 ID 和工作区，再在同一会话用 `build` agent 和 `execute` 角色模型运行。
4. 执行完成后可点「验收」；Fusion 收集该工作区 diff，用 `fusion-review` 只读 agent 返回 PASS/REWORK。
5. 结果保存在 OpenCode 详情，不覆盖 OMP 上一次验收；OpenCode 当前不自动回喂。

### 边界

- 只管理 Fusion 创建的会话，不接管用户已打开的 OpenCode 终端/桌面会话。
- 受控入口和验收各自启动 `--standalone` CLI 进程，共用 Fusion 自己的数据库与配置。原生 Desktop 和 TUI 的服务、数据库、标签和日志由各客户端管理。
- 共享服务停机或返回错误时，Fusion 仍使用私有实例。私有实例或模型调用失败时，控制台显示该次调用的错误。
- OpenCode 自动验收/回喂尚未接入；当前只有手动验收。
- 只有用户显式注册 MCP 时会编辑全局纯 JSON 配置。受控入口禁用项目级 OpenCode 配置读取。

## Codex 接入

控制台从 Agent 列表进入 **Codex** 详情，包含 MCP 注册、连接状态、三个角色模型和受控会话。

### MCP 注册

在 Codex 详情注册 MCP，或在 `~/.codex/config.toml` 添加以下条目。把示例路径换成稳定安装目录下的 EXE 绝对路径。TOML 的单引号允许 Windows 反斜杠直接写入。

```toml
[mcp_servers.fusion]
command = 'C:\Tools\OrzicFusion\bin\orzic-fusion.exe'
args = ["mcp"]
```

用 `codex mcp get fusion --json` 核对命令、参数和启用状态。控制台经 `codex mcp add/remove` 修改 Fusion 的条目，写前备份到同目录的 `orzic-backup/`，遇到非 Fusion 同名条目时拒绝覆盖。`CODEX_HOME` 可覆盖默认配置目录。客户端实际连通测试见[验证记录](#验证记录)。

### 角色模型

- Codex 详情提供 `plan` / `execute` / `review`，保存到 Fusion 状态 `~/.omp/agent/orzic-fusion-codex.json`。
- 模型目录来自本机 App Server `model/list`，思考档来自每个模型的 `supportedReasoningEfforts`；保存和发回合前校验，失效时明确报错。
- 规划与验收用 `codex exec --ignore-rules --json -s read-only -c web_search=disabled -c mcp_servers={} -c plugins={}`。该调用关闭搜索、MCP 和插件，保留模型 provider 配置。执行用 App Server 恢复 thread 并运行，采用工作区写入沙箱。
- 执行后通过 `thread/read` 回读线程的 `model` / `reasoningEffort`，界面同时显示请求值和实际值；模型重路由事件也会记录。

### 受控会话

1. 填写工作区与任务，点「开始规划」。Fusion 用隔离 `codex exec` 创建 thread，规划只读。
2. 规划完成后按钮变为「确认并执行」；后端同时校验会话 ID、工作区、任务、计划指纹和阶段。
3. 确认后用 App Server 恢复同一 thread，以执行角色模型/effort 和 `workspaceWrite` 运行。
4. 执行完成后可点「验收」；Fusion 收集该工作区 diff，用独立隔离的 Codex 只读会话和严格 JSON schema 返回 PASS/REWORK。
5. 结果保存在 Codex 详情，不覆盖 OMP/OpenCode 上一次验收；Codex 当前不自动回喂。

### 边界

- 只管理 Fusion 创建的 thread，不接管用户已有 Codex 终端/桌面会话。
- 模型须能通过当前 Codex 登录和 provider 配置使用。设置失效时，界面显示错误。执行阶段允许当前配置的 MCP 与插件。
- Codex 自动验收/回喂尚未接入；当前只有手动验收。

## Zed 接入

通过 `context_servers.fusion` 注册 MCP，并把 OMP 的 `modelRoles` 投影成 Zed Agent profile。Windows 默认文件为 `%APPDATA%\Zed\settings.json`，可用 `ORZIC_ZED_SETTINGS` 指定。Fusion 对 JSONC 做定点修改，保留无关配置和注释，写前备份到同目录 `orzic-backup`。

```powershell
orzic-fusion.exe zed-sync            # 只查看映射与注册状态
orzic-fusion.exe zed-sync --preview  # 输出将要写入的差异，不动文件
orzic-fusion.exe zed-sync --apply    # 写入（先备份）
orzic-fusion.exe connect --target zed         # 只注册 MCP
orzic-fusion.exe connect --target zed --off   # 只移除 MCP
```

### 角色卡

在「Agent 与 MCP → Zed」的角色卡选择 provider、模型和思考强度，或运行 `orzic-fusion.exe zed-sync --apply` 同步 OMP 角色。Zed 的 `default_model` 使用映射后的 provider、model 和 effort。

| Profile | 角色 | 工具集 |
| --- | --- | --- |
| `fusion-plan` 规划 Plan | `plan` | 只读：写工具与终端关闭 |
| `fusion-default` 执行 Execute | `default` | 全部内置工具 |
| `fusion-review` 审查 Review | `review` → `advisor` → `default` | 只读 + `fusion_accept` |
| `fusion-slow` 深思 Slow | `slow` | 只读 |
| `fusion-advisor` 顾问 Advisor | `advisor` | 只读 |
| `fusion-smol` 轻量 Smol | `smol` | 全部内置工具 |

规划和审查 profile 通过 Zed 的工具配置关闭编辑与终端等工具。模型和思考档以 Zed 中可用的配置为准，映射受限时预览会提示。无法映射模型时，Fusion 保留 profile 中已有的模型，由用户在 Zed 中选择。

### 每轮判定

```json
{"name":"fusion_route","arguments":{"message":"...","sessionId":"zed-<id>","cwd":"...","client":"zed"}}
```

`client: "zed"` 的响应会附带 `zed` 字段，其中包含建议的 profile、provider、model、effort、可用状态和说明。用户在 Zed 的 profile 选择器应用建议。同步写入 `context_servers.fusion` 和 `agent.profiles.fusion-*`，`zed-set` 则写入显式指定的键。

### rust-analyzer 下载被限流

Zed 下载 Rust 语言服务器时若遇到 GitHub 限流，可用 Rust 工具链安装 `rust-analyzer`，再将 Zed 指向该二进制。

```powershell
rustup component add rust-analyzer
$analyzer = rustup which rust-analyzer
orzic-fusion.exe zed-set --path lsp.rust-analyzer.binary.path --value $analyzer
```

Zed 会在配置更新后重启语言服务器。

## OMP 终端接续与故障恢复

1. 先保存进度。可用 `/gogo keep` 或让模型调用 `fusion_handoff_save`，确认 `.omp/handoff.md` 已写入，并由 `AGENTS.md` 导入。
2. 在 OMP 交互终端按 `Ctrl+D` 退出旧进程，再从同一项目目录运行 `omp`。
3. 让新会话读取项目接续快照并继续。要找回旧对话，可用 `omp --resume` 或 `omp --restore`。

`/new` 在当前 OMP 进程创建新会话。需要释放旧进程的内存时，按上述步骤退出并重开。

角色、技能与 `.omp/` 下的其他配置不在接续快照工具范围内：它们随仓库文件或手动复制走，不由 `fusion_handoff_save` 覆盖。

## Windows 工作树运行目录

安装新版启动器后，可在选定的工作树运行：

```powershell
$env:ORZIC_WORKSPACE_MODE = 'local'
omp
```

启动器从当前目录找到最近的 Git 工作树，也可用绝对路径 `ORZIC_WORKSPACE_ROOT` 指定其内部的工作目录。对没有 Git 的项目，从项目根目录启动或设置该变量。从子目录启动同一个工作树时，使用同一个 `.orzic-runtime/`。其中的 `home/.omp/`、`daemon/`、`natives/`、`cache/`、`worktrees/`、`tmp/` 和 `build/` 分别存放该工作树的 OMP 数据、后台进程状态、原生模块、缓存、子工作树、临时文件和 Cargo 产物。接续正文和锁分别在 `.omp/handoff.md` 和 `.omp/fusion-handoff.lock`，可将锁加入 Git 忽略规则。

工作树模式使用独立的设置、登录和会话。首次使用时在 OMP 内登录。原设置和旧会话仍可通过普通启动入口访问。在当前终端执行 `Remove-Item Env:ORZIC_WORKSPACE_MODE` 后即可用 `omp --resume` 打开旧会话。`--profile` 选择的配置档也位于当前工作树的运行目录内。

`local` 管理默认写入位置。Shell、MCP、外部绝对路径和操作系统维护仍按调用账户的权限运行。`strict` 要求操作系统能约束整个进程树。当前 Windows 启动器无法建立该边界，选择 `strict` 时会报错并退出。

## 构建与运行

Windows x64 需要 Rust MSVC 工具链和 `llvm-rc.exe` 或 Windows SDK 的 `rc.exe`。从本项目目录运行 `cargo build --locked --release`，产物为 `target\release\orzic-fusion.exe`。可直接运行该文件测试。长期使用时，把 EXE 放到稳定路径，例如 `bin\orzic-fusion.exe`，再安装 OMP 扩展或登记 MCP。`cargo clean` 会清除 Cargo 产物目录。

无参数启动桌面控制台。MCP 客户端按登记的命令和参数启动 `orzic-fusion.exe mcp`，在标准输入输出上交换 JSON-RPC。控制台和 MCP 服务各自按需启动。

发布时从项目目录显式指定已提交的版本。脚本需要 PowerShell 7.3+，构建目标为 `x86_64-pc-windows-msvc`。

```powershell
$release = & ./tools/release.ps1 -Ref HEAD
$record = Get-Content (Join-Path $release 'release.json') -Raw | ConvertFrom-Json
$exe = Join-Path $release $record.artifact.file
if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $record.artifact.sha256) {
    throw '发布产物的 SHA-256 与记录不一致'
}
```

`-Ref` 可指定提交、标签或分支，脚本先解析出完整提交 ID，然后在当前工作树的 `target/` 下解包 Git 归档、执行锁定构建并清理本轮暂存。发布只包含 `orzic-fusion.exe` 和 `release.json`，默认写入 `dist/` 下按提交和产物哈希命名的新目录。`-OutputDirectory` 可另指定输出根目录。记录包含提交、源码树、工具链、目标架构、锁文件和扩展源码的 SHA-256，以及实际发布的 EXE 大小和 SHA-256。

```text
orzic-fusion.exe                启动桌面控制台（无参数）
orzic-fusion.exe --ui           启动控制台（--port <端口> --no-open）
orzic-fusion.exe mcp            启动 MCP stdio 服务
orzic-fusion.exe status         输出角色、模型与连接状态（JSON）
orzic-fusion.exe route          从 stdin 读取用户消息，输出本轮模式与模型
  --session <id> --cwd <仓库目录>
  --event refresh|plan-written|handoff|rework|reset
orzic-fusion.exe install-omp    安装并登记 OMP 扩展（每轮路由 + 规划门禁）
orzic-fusion.exe uninstall-omp  移除 OMP 扩展登记
orzic-fusion.exe accept         手动验收（--cwd <工作区目录>）
  --auto                        仅在已开启自动验收的工作区运行
  --json                        输出紧凑 JSON（供扩展调用）
orzic-fusion.exe connect        注册到目标平台
  --target omp,opencode,codex,zed,claude-desktop,cursor,windsurf,antigravity,gemini-cli | all
  --custom <mcpServers JSON 路径> --label <名称>
  --off                         断开而不是连接
```

升级时先核验新版 EXE 与 `release.json` 相符，再从新版目录启动控制台，按需重新注册 MCP 或运行新版的 `install-omp`。保留旧发布目录可从旧版重新登记和回滚。已在运行的进程继续使用原版本，需自行重连以加载新版。

桌面入口是 Windows GUI 子系统：双击只开 Orzic 窗口，不分配终端。`install-omp` 把同一程序复制成 `%LOCALAPPDATA%\OrzicFusion\bin\omp.exe` 时，会把该副本的 PE 头改回控制台子系统，这样 shell 会等待它，启动器与子 omp 共用同一控制台。

## 角色与思考强度

内置角色有 `plan`、`default`（执行）、`advisor`、`smol`、`slow`、`review` 和 `autosave`。`modelRoles` 中已有的其他角色会保留并显示在「自定义角色」。

保存格式：

```text
provider/model                     # 跟随全局 defaultThinkingLevel
provider/model:high                # 角色级思考强度
provider/namespace:model-id        # 模型 ID 自带冒号
provider/namespace:model-id:xhigh  # 再加角色级思考档位
```

解析顺序：

1. 整个字符串是模型目录中的已知选择器 → 模型，无角色级强度。
2. 否则，若末尾 `:<level>` 是合法强度且模型部分非空，则拆分。这样目录过期时仍可回读已保存的角色档位。
3. 其余情况保留整串作为模型选择器。

支持的强度：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`auto`。模型自身声明了 `thinking` 列表时，界面只显示该模型支持的档位；`reasoning: false` 的模型不显示强度选择。

### 按模型档位与 token 成本

- 每个角色独立保存 `provider/model:thinking`；改一个角色不会影响其他角色。
- 模型声明 `thinking` 档位时，角色卡只显示这些档位。
- 模型未声明档位时，显示 OMP 全局档位，并标注“模型未声明档位，按 OMP 全局档位”。
- `reasoning: false` 的模型显示“该模型不支持思考强度”，不会写入无效档位。
- 角色卡与模型选择器显示上下文窗口、输入/输出单价（每 1M token）。单价来自 OMP 模型目录；没有报价的模型显示“成本未知”。

模型目录来自 `omp models ls --json`，会随 provider 及认证状态变化。Fusion 缓存五分钟，也可以点「刷新模型」。OMP 配置快照按 `config.yml` 修改时间校验。打开详情时先读角色和开关，再补全模型目录和版本。界面中的费用是每百万 token 的单价，实际费用取决于上下文、思考强度与回合数。

## 按轮模型路由与 PLAN.md 规划门禁

扩展在 OMP 主会话的消息入口调用 `orzic-fusion.exe route`。默认规则按以下顺序判定。

1. `/plan`、`/exec` 显式指令最优先。
2. 回到规划短语（重新规划、评估、先别执行…）→ 规划。
3. 继续执行短语（继续、开始实现、按计划…）→ 执行；若当前在规划且 `PLAN.md` 未写入，仍留在规划。单独的「执行」「那你执行」也算执行意图，即使同时说了「我要…」；疑问句（怎么执行 / 什么时候执行 / 执行失败怎么办）仍按问题处理。
4. 同一轮出现“另外 / 再加 / 新增”等新需求 → 回到规划。
5. 纯问题（为什么、怎么、是否…且没有改动动词）→ 直接执行；规划阶段的问题仍由规划模型回答。
6. 新的改动请求（帮我、做一个、实现、修复、改成、按截图…）→ 规划。
7. 其余沿用当前模式；新会话默认规划。

**规划阶段**

- Fusion 的规划模式使用 `modelRoles.plan`，按配置回退到 `modelRoles.default`。模型不可用时会提示并停止该规划路径。
- Fusion 规划阶段限制有副作用的工具，常规文件写入仅允许当前工作区根目录的普通文件 `PLAN.md`。计划非空并成功写入后，由规划负责人逐步交接执行。
- 使用 OMP 原生规划模式时，由 OMP 管理会话内的计划草稿和批准后的执行派发。

**执行阶段**

- 使用 `modelRoles.default`。
- 新的改动请求会重新进入规划，避免“许愿式需求”被顺手做掉。
- 纯问答直接回答，不触发规划。

状态保存在 `~/.omp/agent/orzic-fusion-route.json`：规则、角色缓存、每个会话的模式。扩展安装在 `~/.omp/agent/extensions/fusion-loop.ts`，并登记到 OMP 的 `extensions` 配置。

## 手动验收

验收部里点「运行验收」：

1. 读取工作区 `git diff HEAD`，并附带未跟踪的文本文件（排除 `PLAN.md`、`.omp`、`_archive`、`node_modules`、`target`）。
2. 读取 `PLAN.md` 作为计划与验收标准。
3. 用 `review` 角色模型（未配置时回退 `advisor` / `default`）输出 JSON：`pass` 或 `rework` + findings。
4. 验收进程带一个 `orzic-judge.yml` overlay 关闭 advisor，避免评审时再触发顾问模型。
5. 结果保存到 `~/.omp/agent/orzic-fusion-acceptance.json`，刷新页面后仍显示。

命令行：

```text
orzic-fusion.exe accept --cwd <工作区目录>
```

MCP 工具：`fusion_accept`。

## 自动验收与回喂

默认关闭，按工作区开启。验收部勾选「自动验收此工作区」；需要自动返工时再勾「REWORK 自动回喂（最多 2 轮）」。设置保存在 `~/.omp/agent/orzic-fusion-auto.json`。

触发条件：

- OMP 主会话在 `execute` 阶段结束，且 `agent_end` 没有 `willContinue` / `awaitingAsyncWork`；
- 工作区有可验收 diff（只有 PLAN.md 或没有改动会 SKIP，不调用模型）；
- 与**该工作区**上次已接受的评审输入不同（指纹含规范化工作区、PLAN.md、diff、review 模型/思考档位；只有 pass/rework/skip 视为已验收，stale/failed 会重试）；
- 同一时间只允许一个验收（锁文件）。

结果：

- PASS / REWORK 显示在验收部；自动结果带「自动」标记。
- REWORK 且开启回喂时，findings 交回**原会话**，走 `default` 执行模型；最多 2 轮。
- 新用户消息会取消正在进行的自动评审；工作区在评审期间变化返回 STALE，不回喂。
- 关闭回喂时只显示结果。
- 多工作区各自保存最近指纹，交替验收不同工作区不会互相顶掉去重记录。
- 取消评审时，Windows 上已经发出的 OMP 请求可能已产生费用；Fusion 只停止后续结果注入。
- 评审对象是扩展收到的会话 cwd；同一 OMP 会话切换工作区时以当前 cwd 为准。

命令行（供扩展调用）：

```text
orzic-fusion.exe accept --auto --json --cwd <工作区>
```

自动验收需要重新运行 `install-omp` 并让 OMP 重新加载扩展（新会话或重启 OMP）。

## 标志与 Windows 图标

页面标志存于 `src/ui/logo.png`，Windows 图标存于 `src/app.ico`，由 `build.rs` 编译嵌入 EXE。原生 WebView2 与 Edge 回退使用各自的窗口装饰。控制台布局参考 Damir Sokolovsky 的设计（CC BY 4.0）。[unslop](https://github.com/heydamir/unslop)

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `fusion_status` | OMP 路径/版本、全部角色、路由开关、模型目录、连接器状态 |
| `fusion_models` | 列出模型与思考档位；`force=true` 重新抓取 |
| `fusion_roles_set` | 设置单个角色（`model` 为空即清除） |
| `fusion_save` | 批量保存角色 / 开关 / 全局强度 |
| `fusion_resolve` | 按 `plan`、`execute`、`review`、`smol` 或 `slow` 模式解析模型选择器 |
| `fusion_route` | 每轮路由：输入消息，返回 `plan/execute`、角色、模型与思考强度；`client=zed` 时额外返回 profile/provider/model/effort |
| `fusion_install_omp` | 安装并登记 OMP 每轮路由扩展 |
| `fusion_accept` | 手动验收：收集 diff，用 review 模型返回 PASS/REWORK |
| `fusion_zed_sync` | 把角色写进 Zed：注册 `context_servers.fusion` 并生成 `agent.profiles.fusion-*`；`status` / `preview` / `apply` / `set-role` |
| `fusion_handoff_read` | 读取项目接续快照 `.omp/handoff.md`（不存在、哈希、是否已接入 AGENTS.md） |
| `fusion_handoff_save` | 写入接续快照；首次写入自动在 `AGENTS.md` 加 `@.omp/handoff.md` 导入，带并发哈希校验 |
| `fusion_connect` | 查看 / 连接 / 断开 MCP 注册（含 OpenCode、Codex） |
| `fusion_open_console` | 启动控制台 |

资源：`fusion://status`、`fusion://models`。

### 项目接续快照

把"做到哪、为什么这么做、验证过什么、下一步"写进仓库内的 `.omp/handoff.md`，让它跟 Git 走，而不是留在某台机器的用户目录。

- 写入：模型调用 `fusion_handoff_save`，传 `cwd`、Markdown `content`，可带 `expectedHash`。快照上限 64 KiB；`expectedHash` 与当前内容不符时拒绝覆盖，避免两个会话互相覆盖。
- 读取：`fusion_handoff_read` 返回 `exists`、`content`、`hash`、`bytes`、`agentsWired`。
- 自动加载：首次保存在 `AGENTS.md` 追加一个带注释标记的 `@.omp/handoff.md` 导入块；OMP 启动时展开 `@` 导入（`src/system-prompt.ts` 对每个上下文文件调用 `expandAtImports`），因此同一台机器的新会话、或另一台机器克隆出的仓库，第一轮就能读到快照。已有 `AGENTS.md` 只追加、不重写，重复保存不会重复插入。
- 边界：只写 `.omp/handoff.md` 与 `AGENTS.md` 的导入块，不碰用户级 OMP 目录，不自动 `git add`/`commit`。逐字聊天记录、终端进程和运行中的子代理仍留在原机器；同机找回旧对话用 `omp --resume` / `--restore`。

接入示例（标准 `mcpServers`）：

```json
{
  "mcpServers": {
    "fusion": {
      "command": "C:\\Tools\\OrzicFusion\\bin\\orzic-fusion.exe",
      "args": ["mcp"]
    }
  }
}
```

Zed 可在「Agent 与 MCP」里直接注册/取消注册（`--target zed`），也可用 `zed-sync --apply` 一次写入 MCP 与角色卡；Codex 已可在它的 Agent 详情里直接注册/取消注册，也可复制 `[mcp_servers.fusion]` TOML。

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `ORZIC_AGENT_DIR` | 覆盖 Fusion 使用的 OMP Agent 目录。未设置时使用 `PI_CODING_AGENT_DIR`，否则默认 `~/.omp/agent` |
| `ORZIC_OMP_BIN` | 指定 Fusion 适配器查询版本、模型及配置时使用的 OMP 入口 |
| `ORZIC_OMP_EXE` | 指定 Windows `omp` 启动器和汉化操作解析的真实入口 |
| `ORZIC_OPENCODE_BIN` | 指定 `opencode` 可执行文件 |
| `ORZIC_CODEX_BIN` | 指定 `codex` 可执行文件 |
| `CODEX_HOME` | Codex 配置与认证目录（默认 `~/.codex`） |
| `ORZIC_FUSION_EXE` | 注册 MCP 时写入的路径（默认当前 exe） |

## 验证记录

### 正式 Windows 入口

以下验收对应 Fusion `0.1.0`、OMP `19.3.0` 和 Windows Bun 安装。正常登录环境中，`bin` 与 `target/release` 的 EXE 哈希相同。MCP 两个路径分别启动验证。

| 验收入口 | 结果 |
| --- | --- |
| `bin/orzic-fusion.exe` 无参数 | 原生窗口实测 `920×640`，96 DPI。首页首屏可打开 OMP 配置，OMP 详情可见路由、三个角色分组及「已同步」。本次模型目录返回 82 项，数量会随安装和登录的 provider 变化 |
| `target/release/orzic-fusion.exe mcp` | 独立 stdio 完成 MCP `initialize`、初始化通知、`tools/list`。列出 13 项工具并成功调用 `fusion_status` |
| `bin/orzic-fusion.exe mcp` | 独立完成同样的 stdio 握手与 `fusion_status` 调用 |
| Codex App Server | `codex mcp get fusion --json` 回读到登记的 `bin` 路径及 `mcp` 参数。App Server 用临时只读线程按该登记加载 13 项工具，实际调用 `fusion_status` 成功，过程未发起模型回合 |

三个工具调用均返回 `omp/19.3.0` 和同一 OMP Agent 配置路径。本轮正式入口复验中，Windows ETW 未记录 `config.yml` 或其暂存文件的写入、替换和重命名，受检配置与二进制的 SHA-256 前后一致。此前有一次正式配置哈希在测试时段内发生变化，写入者仍未确认。隔离迁移对照中，缺少 `config.yml` 而存在旧 `settings.json` 时，OMP 的设置初始化可创建 `config.yml`。

布局改版的隔离对照使用相同 `920×640` CSS 像素视口和数据。首页可滚动距离从 `1429px` 降至 `473px`，OMP 路由区顶部到保存条顶部从 `1582px` 缩至 `300px`。另验证了 390px 和 320px 视口无横向溢出，以及模型弹层关闭后焦点返回触发按钮。

### 汉化状态与终端显示

- **正式桌面补丁状态。** OMP `19.3.0` 显示顾问卡片 `12/12`、命令与状态 `281/281`、设置 `563/563`，另有 5 项包含原文选项。这里统计的是 bundle 规则的应用状态。隔离的同版本 Bun 副本验证了从桌面应用补丁及从同版本备份还原。
- **实际终端样本。** 较早的 OMP `19.3.0` 批次在终端看到「顾问」「1 条建议」、部分斜杠命令中文说明与「处理中…」。这些样本来自不同补丁批次。最新规则的终端画面仍待逐项复验，其中包括补齐「魔法关键词」后的设置页。

### 其他验证范围

- 在隔离目录验证了角色模型搜索与保存、思考强度修改、清除与还原、MCP 注册和撤销、受控会话的确认门禁及错误状态。OpenCode 与 Codex 的受控会话和手动验收有独立的临时仓库测试，和本次正式 MCP 连通验证分开。
- OMP 扩展的规划门禁及自动验收、最多两轮 REWORK 回喂和取消路径覆盖了事件模拟。`/gogo` 保存快照与新 OMP 进程读取快照有独立临时仓库的模型级实测。
