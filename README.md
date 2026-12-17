# Axiom Agent v1.1

Axiom 是 macOS / Windows 单机工作流 Agent。安装后直接进入工作台。交易任务由 AI 工作流给出入场和离场计划，程序负责核对和执行。不承诺盈利。

任务、Provider、经验与目标网站凭据保存在本机。运行引擎随应用启动、随应用退出；无需另装 Node.js、MySQL、MongoDB 或 Docker。访问行情网站、在线 AI 和 GitHub 更新仍需网络；打开工作台和编辑本机配置不依赖外部服务。

## 使用

所有模式（SHADOW、PAPER、LIVE、单次分析）都需要以下三项：

1. 安装 Ego Browser 命令行 `ego-browser`，工作流通过它打开站点、登录、读行情和下单。在终端运行 `ego-browser skill` 能输出完整使用指南即可用。查找路径和错误码见 [安装说明](docs/install.md#检查-ego-browser)。
2. 在「连接器」添加 AI Provider（接口地址和 API Key），点击「验证」确认模型可用。
3. 在任务的目标连接中配置本机托管的目标网站凭据，由工作流自动登录。目前只支持 `haohan-readonly` 站点适配器。

然后新建任务，选择 Provider 和并发数（1 至 20 条工作流）。新任务默认 SHADOW，读取真实行情并本地模拟成交，不下单。PAPER 同样只模拟。LIVE 任务显式启动即授权自动下单。

Axiom 本身没有登录、注册、授权码或管理后台。已保存的 AI 配置与模型选择重启后保留。

## 开发

需要 Node.js 20+。无需复制 `.env` 或启动数据库。

```bash
npm install
npm run dev
```

开发命令启动 Vite 与 Electron；本机引擎由 Electron 自动管理。仅打开浏览器开发地址不会创建单机工作区。

运行构建后的桌面界面：

```bash
npm start
```

检查与打包：

```bash
npm run check
npm test
npm run test:standalone
npm run dist:mac
npm run dist:win
```

`test:standalone` 包含本机存储与运行引擎测试，以及真实 Electron 的免登录启动、AI 配置、模型调用和重启恢复检查；运行前需 `npm run build`，并具备桌面显示环境。

## 本机数据

数据位于 Electron `userData` 下的 `standalone` 目录：

- `workspace.json`：任务、AI Provider、经验、最近订单与事件。
- `.axiom-secret`：首次启动生成的本机加密密钥。
- `credentials.vault.json`：加密的目标网站凭据。

- `agent-browser/*.ledger.enc`：每个账户一份加密的浏览器写入账本，含账户指纹、写前基线、派发状态和已关联单号。
- `rollouts/<任务哈希>/<lane>/events.jsonl`：每条工作流的脱敏事件，明文 JSONL；同目录 `*.enc` 是加密的失败截图和页面快照。

工作流检查点（阶段、计划、持仓、未决意图）随任务保存在 `workspace.json`。API Key 与目标网站密码使用 AES-256-GCM 加密，界面只显示脱敏信息。备份或迁移时，退出应用后整体复制数据目录，必须保留 `.axiom-secret`。目标网站登录状态由 Ego Browser 的 TaskSpace 保存，不在数据目录内；模型选择保存在应用本地存储。

数据通过串行写入、文件同步和原子替换保存。读写失败明确报错，不会切换成内存数据或演示仓储。账本无法读取时报 `LEDGER_UNREADABLE` 并阻塞，不会当作空账本。

v1.0 起使用独立本机工作区，不自动下载 v0.3 服务端的数据，也不沿用旧服务器地址、登录令牌或数据库环境配置。需要的 AI 配置在本机重新填写，经验可通过「导入经验」添加。v1.0 任务若留有结果未明的旧委托，启动报 `TASK_LEGACY_UNRESOLVED`，需先在目标页核对并确认人工接管。

## AI 与经验

支持 OpenAI Compatible / Chat Completions、Responses、Anthropic 和 Gemini。模型验证、模型列表及分析请求由桌面直接发往配置的 AI 服务。

可导入 Markdown / TXT / JSON，或粘贴专家经验。AI 每轮只看到已审核经验和 ego-browser 技能的名称与说明，需要时调用 `load_skill` 读取正文。新工作区不再预置旧版闪 K 交易技能 `ai-trading-decision`；已有工作区保留原记录，但工作流不加载它及内容未改动的副本，编辑过的经验照常提供。

## 交易工作流

每条工作流独立运行一轮：读取站点和账户，AI 返回 BUY / SELL / WAIT 及入场区间、目标、止损、硬止损、失效价和期限，程序按可成交盘口等待触发，核对品种、方向、数量、报价时效、深度和授权后提交。成交后 AI 持续更新离场计划，原硬止损和最晚离场时刻持续生效。确认本轮持仓清零后结算并开始新一轮。

- 持仓只按本次写入关联的委托号、成交和持仓明细单号归属，不按同向汇总或整账户判断。同账户的写操作串行执行，离场优先。
- 提交结果未知时持续对账，取得终态证据前不重新入场。离场失败按退避持续重试。离场后无法证明持仓清零时继续对账，不结算；本单明细确认仍在时按剩余可证数量继续离场，该轮盈亏记为未知。
- 停止单条或全部时停止开新仓，已有持仓和未决委托继续对账和离场。重启只恢复有风险敞口的工作流，进入只离场状态，提交中的意图按未知只对账不重发；其余任务保持暂停。退出或安装更新前提示仍有持仓，退出期间不执行止损和目标。
- 用户在 Ego Browser 接管空间（`EGO_USER_CONTROL`）或登录需人工验证（`LOGIN_MANUAL_REQUIRED`）时，程序不操作页面，等用户交还控制权。Ego 不可用、凭据缺失、账户不一致、账本不可读等错误在工作台显示并按退避重试，不会改用其他浏览器。

### 回放

```bash
node scripts/replay-agent.mjs <events.jsonl> [...]
node scripts/replay-agent.mjs --mode LIVE <events.jsonl> [...]
```

输出入场命中率、止盈命中率、毛盈亏、盈利因子、最大回撤和未知盈亏轮数，口径见 [发布说明](docs/release-v1.1.0.md#回放)。统计不含手续费和滑点；SHADOW / PAPER 是模拟成交，不代表实盘收益。

已知限制：自动化测试只用隔离 fixture 和 mock，未在真实站点和账户上验证；目前只接入 `haohan-readonly` 一个站点适配器。

设计见 [桌面交易工作流设计](docs/agent-workflows.md)。

安装与数据路径见 [安装说明](docs/install.md)，变更见 [v1.1.0 发布说明](docs/release-v1.1.0.md)，历史版本见 [v1.0.16](docs/release-v1.0.16.md)、[v1.0.0](docs/release-v1.0.0.md)。仓库的后台、数据库适配器和部署脚本用于 v0.3 历史维护。
