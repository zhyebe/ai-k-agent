# Axiom Agent v1.1 安装与使用

## 安装

macOS 使用对应架构的 DMG，将 Axiom Agent 拖入 Applications；Windows 使用 setup.exe，或解压后运行 portable.exe。安装包自带 Node.js 运行环境，不需要数据库或部署服务器。

交易工作流还需要以下三项，缺任一项时所有模式（SHADOW、PAPER、LIVE 和单次分析）都无法运行：

1. **Ego Browser 命令行 `ego-browser`**。按 Ego Browser 官方渠道安装。查找顺序：环境变量 `AXIOM_EGO_BROWSER`（须为绝对路径）、`PATH`，macOS 再查 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`；Windows 查找 `ego-browser.exe`。
2. **AI Provider**：在「连接器」填写接口地址和 API Key，点击「验证」确认模型可用后在任务中选用。程序只强制要求地址和密钥已保存，未验证的 Provider 会在运行时报模型错误。
3. **目标网站凭据**：在任务的目标连接中配置本机托管的账号密码。工作流由 Ego Browser 自动登录，未配置时报 `CREDENTIAL_REF_NOT_FOUND`。目前只支持已审核的 `haohan-readonly` 站点适配器。

### 检查 Ego Browser

在终端运行：

```bash
ego-browser skill
```

正常输出是版本匹配的使用指南，含 `usage guide v<版本号>` 和结尾标记 `[ego-browser:skill] end of guide`。工作流启动时执行同一检查：

| 错误码 | 含义 | 处理 |
| --- | --- | --- |
| `EGO_NOT_INSTALLED` | 找不到命令 | 安装，或把 `AXIOM_EGO_BROWSER` 设为可执行文件的绝对路径 |
| `EGO_GUIDE_UNAVAILABLE` | 指南无法读取或格式不对 | 在终端确认上面的命令能完整输出 |
| `EGO_GUIDE_INCOMPATIBLE` | 版本缺少 TaskSpace、等待、弹窗回执或用户接管接口 | 升级 Ego Browser |
| `EGO_SKILL_INVALID` | `~/.claude/skills/ego-browser/SKILL.md` 或 `~/.codex/skills/ego-browser/SKILL.md` 存在但内容不是 ego-browser 技能 | 修复或移除该文件；文件不存在不影响运行 |

macOS 从访达启动的应用拿不到 shell 的 `PATH`，命令装在其他位置时请使用 `AXIOM_EGO_BROWSER`。

## 数据目录

正式安装版默认位置：

- macOS：`~/Library/Application Support/Axiom Agent/standalone/`
- Windows：`%APPDATA%\Axiom Agent\standalone\`

源码开发版通常使用 `axiom-agent` 作为应用目录名。目录实际由 Electron `app.getPath("userData")` 决定，引擎通过 `AXIOM_DATA_DIR` 指向其中的 `standalone`。

加密文件（用 `.axiom-secret` 解密，丢失密钥即无法读取）：

- `credentials.vault.json`：目标网站凭据。
- `agent-browser/*.ledger.enc`：每个账户一份浏览器写入账本，记录账户指纹、每笔写入前的持仓与委托基线、是否已派发、已关联的委托号和持仓明细单号。
- `rollouts/<任务哈希>/<lane>/*.enc`：失败时的截图和页面快照。

普通文件：

- `workspace.json`：任务、经验、事件，以及每条工作流的检查点（轮次、阶段、计划、持仓、未决意图、离场进度）。其中 AI Provider 的 API Key 单独加密。
- `rollouts/<任务哈希>/<lane>/events.jsonl`：逐条工作流事件，已脱敏的明文 JSONL，可直接回放统计。

目标网站登录状态由 Ego Browser 的 TaskSpace 保存，不在 Axiom 数据目录内。每条工作流使用独立 TaskSpace，用户正在操作或已交给用户的空间不会被程序收回。`browser-profiles` 只供旧的内嵌浏览器连接测试使用，工作流不读取。

备份或迁移时，退出应用后整体复制 `standalone` 目录，必须保留 `.axiom-secret`。缺失密钥、损坏数据或磁盘不可写时应用会明确报错。账本无法解密或格式不对时报 `LEDGER_UNREADABLE` 并阻塞，不会当作空账本继续，请恢复原始备份，不要删除密钥或账本后继续使用旧数据。

## 从旧版本升级

- v0.3 服务端数据不会自动导入。需要的 AI 配置在本机重新填写，经验可通过「导入经验」添加。
- 新工作区不再预置旧版闪 K 交易技能 `ai-trading-decision`。已有工作区保留原记录，但工作流不会加载这个内置技能和内容未改动的副本；编辑过的经验照常提供。
- v1.0 任务若留有结果未明的旧委托（待核实、提交中、等待成交），启动报 `TASK_LEGACY_UNRESOLVED`。请先在目标页核对委托与持仓，再在任务中确认人工接管，之后才能启动。
- 旧版本工作流检查点中已记录的离场成交会并入本轮离场进度，剩余数量保持不变。

## 运行

- 启动、单次分析都需要先选择 Provider。新任务默认 SHADOW。
- AI 每轮可见技能名称和说明，需要时调用 `load_skill` 读取正文，不会把全部经验原文随行情发送。
- 登录遇到验证码、短信或人机验证时，程序把 TaskSpace 交给用户并报 `LOGIN_MANUAL_REQUIRED`。用户在 Ego Browser 中完成后交还控制权，工作流再继续。用户接管期间报 `EGO_USER_CONTROL`，程序不操作页面，只按退避重试检查。
- 同一凭据登录到另一个网站账户，而原账户仍有未结写入或持仓时报 `ACCOUNT_MISMATCH` 并阻塞。

## 重启与退出

退出应用前，桌面先暂停新入场，若仍有持仓或未决委托会提示：退出期间不盯价、不对账、不离场，止损和目标不会执行。

重新打开后：

- 有持仓或未决意图的工作流自动恢复，进入只对账和离场的状态，不开新仓。崩溃前处于提交中的意图一律按未知处理，只对账，不重发。
- 其余任务保持暂停，原运行模式保留，选择模型后手动重新启动。
- 离场后无法证明持仓已清零时持续对账（`FLAT_UNVERIFIED`）；本单明细确认仍在时按剩余可证数量继续离场，该轮盈亏记为未知。

## 网络

工作台和本机配置无需网络；在线模型、目标网站与更新下载需要各自的网络连接。检查更新失败不影响本机工作区。

## 源码启动与打包

```bash
npm install
npm run dev
```

无需 `.env`。桌面应用忽略历史 `AXIOM_API_URL`、`connection.json`、MySQL/MongoDB 和登录配置。本机引擎仅绑定 `127.0.0.1`，操作系统分配空闲端口，应用自动连接。

```bash
npm run check
npm test
npm run test:standalone
npm run dist:mac
npm run dist:win
```

`npm start` 构建并打开桌面应用。`npm run dev:web` 仅用于开发界面；`npm run dev:api` 和部署脚本属于历史服务器维护入口，单机版无需运行。
