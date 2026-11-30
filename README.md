# Orzic for Fusion · OMP（oh-my-pi）工作流与中文界面

**Orzic** 是面向 Windows 的 OMP（oh-my-pi）桌面控制台和 MCP 服务。在同一个地方配置 `modelRoles`、`defaultThinkingLevel` 和路由开关。安装 Fusion 扩展后，OMP 支持按轮模型路由、`PLAN.md` 规划门禁、按工作区开启的验收和 `/gogo` 会话接续。

![Orzic Windows 控制台首页，双列 Agent 列表中可见 OMP 的查看配置按钮](Orzic%20for%20fusion/screenshots/fusion-home-920.png)

## 安装与启动

在 Windows x64 上准备 Rust MSVC 工具链和 `llvm-rc.exe` 或 Windows SDK 的 `rc.exe`。桌面优先使用 WebView2，运行时不可用时回退到 Edge 应用窗口。从仓库根目录运行：

```powershell
Set-Location 'Orzic for fusion'
cargo build --locked --release
New-Item -ItemType Directory -Force .\bin | Out-Null
Copy-Item .\target\release\orzic-fusion.exe .\bin\orzic-fusion.exe
.\bin\orzic-fusion.exe
```

`target\release` 是 Cargo 的构建输出。把 EXE 放在稳定路径后再安装扩展或注册客户端，例如上述 `bin` 目录，以免 `cargo clean` 清除已登记的文件。无参数双击或运行 EXE 会打开桌面。MCP 客户端用同一个 EXE 加 `mcp` 参数启动 stdio 服务，桌面可以独立关闭。发布脚本可以从指定提交构建并生成 SHA-256 清单。[构建、升级与命令](Orzic%20for%20fusion/README.md#构建与运行)

## OMP 按轮模型路由与 PLAN.md 规划门禁

1. 安装 OMP 后，从稳定路径运行 `.\bin\orzic-fusion.exe install-omp`，再打开新终端。该命令登记 `fusion-loop.ts` 并安装 Windows 的 `omp` 启动器。[OMP 安装命令](Orzic%20for%20fusion/README.md#omp-安装与启动)
2. 从「Agent 与 MCP → OMP → 查看配置」为规划、执行、验收及其他角色选择模型和思考档位。角色级档位写入 `modelRoles`，留空时沿用 `defaultThinkingLevel`。
3. 启用「规划路由」后，新改动请求可先进入规划。Fusion 规划先写入非空 `PLAN.md`，再按步骤交给执行模型。需要换进程接续时，在 `omp` 中输入 `/gogo` 保存项目快照并重新打开 OMP，`/gogo keep` 保存后留在当前会话。

[角色与思考强度](Orzic%20for%20fusion/README.md#角色与思考强度) · [路由与规划门禁](Orzic%20for%20fusion/README.md#按轮模型路由与-planmd-规划门禁) · [会话接续](Orzic%20for%20fusion/README.md#会话内存与交接)

## OMP 中文界面（OMP Chinese localization）

OMP `19.3.0` 的 Windows Bun 安装可在 OMP 详情使用「恢复 OMP 汉化」，然后重启 OMP。补丁覆盖顾问卡片、设置界面、斜杠命令说明及活动状态中的已匹配文案。命令标识、触发词、主题名、声线名和第三方插件自带文案保留原样。[适用条件、检查和还原](Orzic%20for%20fusion/README.md#omp-中文界面omp-chinese-localization)

## MCP 与其他客户端

| 客户端 | 接入能力 |
| --- | --- |
| OMP（oh-my-pi） | 扩展提供按轮路由、规划门禁与验收。可另注册 `fusion` MCP 工具 |
| OpenCode | MCP 注册、角色模型与 variant、Fusion 管理的受控会话及手动验收 |
| Codex | MCP 注册、角色模型与 effort、Fusion 管理的受控会话及手动验收 |
| Zed | MCP 注册、OMP 角色映射为 Agent profile、路由建议。切换 profile 由用户在 Zed 选择 |
| Claude Desktop、Cursor、Windsurf、Antigravity、Gemini CLI 等 | MCP 注册，另支持自定义 JSON `mcpServers` 客户端 |

[OpenCode 接入](Orzic%20for%20fusion/README.md#opencode-接入) · [Codex 接入与 Windows TOML 示例](Orzic%20for%20fusion/README.md#codex-接入) · [Zed 接入](Orzic%20for%20fusion/README.md#zed-接入) · [验证记录](Orzic%20for%20fusion/README.md#验证记录)
