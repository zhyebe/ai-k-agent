# Axiom 桌面交易工作流设计

本设计适用于 Electron 单机版。每个任务默认运行 1 条工作流，可设为 1 至 20 条。上限约束同机浏览器页面和模型并发带来的资源消耗。每条独立预测、监控并管理一次入场产生的持仓，确认全部离场后才能开启下一轮。模型以可成交价差为目标，评估同时记录盈利与亏损。

## Codex 模块映射

参考 openai/codex 的提交 8b691145b6f097f6d3136205387bec1275d6b90b，以下源码路径以 codex-rs 为根。实现采用 Node ESM，供现有本机 API 和 Electron 调用。

| Codex 源码 | 本项目位置 | 职责 |
| --- | --- | --- |
| core/src/session/turn.rs 的 run_turn、run_sampling_request | server/agent/turn.mjs、server/provider.mjs | 每轮组装指令和行情，模型可连续调用多个工具。工具返回携带原调用 ID，下次采样带回结果，最终消息解析成计划。Chat、Responses、Anthropic、Gemini 使用各自原生消息格式。 |
| core/src/tools/registry.rs、router.rs、orchestrator.rs | server/agent/tools.mjs、server/agent/browser.mjs | 按名称和参数派发，区分模型可见的只读工具与受控的登录、下单、撤单、平仓。按任务授权检查，限制超时，支持中断，记录结果。 |
| ext/skills/src/loader/discovery.rs、metadata.rs 和 core/src/agents_md.rs | server/agent/turn.mjs | 应用根至 agent 目录依次加载 AGENTS.md，同层 override 优先。发现已批准经验及 ego-browser 的 SKILL.md，先注入名称和说明，按需加载正文。根目录根据模块位置解析，兼容打包版。 |
| core/src/compact.rs | server/agent/turn.mjs | 限制行情、经验、历史字节数。仅成组移除旧调用和结果，保留当前持仓、有效计划、期限与最新证据。 |
| protocol/src/protocol.rs 的 EventMsg、rollout/src/recorder.rs | server/agent/rollout.mjs、server/store.mjs、scripts/replay-agent.mjs | 记录每条工作流的开始、工具结果、计划、触发、成交、对账、异常、中断和结果，推送到现有输出流。 |
| core/src/session/turn.rs 的取消令牌及工具审批 | server/agent/workflow.mjs、server/index.mjs | 每条工作流独立 AbortController 与代次。LIVE 任务显式启动代表自动执行授权。单次分析、PAPER 和 SHADOW 只分析或模拟。停止禁止新入场，在途对账与已有持仓离场继续。 |

## 每条工作流的状态机

1. READ 打开配置站点，LOGIN 验证账户或使用本机托管凭据登录，COLLECT 读取所选品种、时间、盘口、K 线、当前委托及持仓明细。每轮重新执行，包括复用已登录会话的轮次。
2. PREDICT_ENTRY 让模型返回 WAIT 或 BUY/SELL。有效计划包含 entryMin、entryMax、target、stop、hardStop、invalidBelow、invalidAbove、ttlSec 和 reason。单价对应相等的上下界。期限自采样时刻计算，计划过期、失效或 WAIT 时在同一轮继续读行情和预测。模型故障按本条退避。
3. WAIT_ENTRY 监控实际可成交盘口。买入看卖盘，卖出看买盘，考虑配置量和档位深度。触发后重新核对品种、数量、方向、时效和交易开关。写入唯一意图并持久化成功后才允许提交。ENTRY_PENDING 核对委托和成交，任何时刻本条最多一笔在途入场。拒绝或过期时撤销仍挂着的本单，只有明确终态并核实零成交才可在同一轮重新预测。提交未知时保留意图，持续查证。
4. 第一次正成交立即锁死本轮后续入场。部分成交归入同一笔，撤余量并持续核实撤单期间的新成交。HOLDING 按最新数据请求离场预测 UPDATE 或 EXIT。模型请求异步执行，盯价循环持续运行。每次更新只作用于当前轮和当前持仓，原硬止损和最晚离场时刻持续生效。止损、硬止损、目标、主动离场、期限届满任一触发都进入 EXIT_PENDING。触发后持续执行，价格变化引发重新报价。
5. EXIT_PENDING 按明细单号和剩余数量转让。超时先查委托、持仓和成交，拒绝或撤单核实后重试。部分成交扣减残量，冻结或仍在途的数量先对账。确认本轮入场已终结、离场已终结且全部持仓清零后才 SETTLED，记录实际成交盈亏。继续运行时生成新 roundId，从 READ 重新开始。
6. 停止单条或全部时，空仓且无在途即可 STOPPED。已有持仓或未决意图进入只对账、撤本单余量和离场的状态，完成后停止。重启恢复这类工作流，禁止擅自恢复新开仓。退出和安装更新前提示用户仍有持仓或未决委托。外部停市、账户受限、网络中断或证据缺失时持续显示阻塞并重试，实际成交取决于交易端。

## 隔离、对账和恢复

- 同一任务内 lane 从 1 开始。每条拥有独立状态、轮次、模型上下文、计时器、浏览器页面、停止标记和 JSONL。任务层仅汇总展示。每条最新行情和历史经验只进入该条上下文。重试退避上限为数秒。看门狗按最后一次有效进展检测挂起，撤销旧代次并从持久化检查点恢复，迟到回调无法再次写单。
- 账号级队列只串行操作表单、提交和撤单，同账号跨任务共用。离场优先，排队和持锁均限时。提交前校验代次和中断信号。超时释放后，原写操作隔离，意图继续按未知对账。分析、行情监控和成交轮询在锁外。
- 持仓归属依赖本次写入回执关联的委托号、成交记录和完整持仓明细单号。持久化本轮意图、写前基线、关联标识、累计成交量、未平数量、有效计划和退出触发。按账户检查单号唯一归属。禁止按同向汇总、提示文案、孤立的数量变化、空白表格判定归属或全部成交。仅允许整行转让的站点必须证明这一明细行全部属于本单且数量正好匹配。仅有合并汇总时报告限制并持续核对，禁止操作他人持仓。无法证明归属的旧任务保留原始未知状态，阻止重复开仓。
- 每次浏览器工具调用执行参数校验、观察、操作、条件等待、结果复核。页面变化后重新抓取 snapshot，优先语义控件与精确单号。按操作预挂可能的弹窗、新页和下载监听。失败分类 success、retryable、fatal，写入脱敏事件。截图与 snapshot 使用现有本机加密能力保存到本条目录，登录敏感信息和凭据不得进入模型、命令行参数、日志或公开状态。用户接管时停止操作，等待控制权恢复。
- 工作流读取本机 ego-browser 的 SKILL.md 和版本匹配的 CLI 指南，使用受控脚本通过 ego-browser nodejs 执行。每条独立 TaskSpace。浏览器允许时复用同账号登录状态，每轮仍要核对身份，丢页或崩溃优先原空间重建，正常结束按指南 finish。单次分析使用单独的只读空间。所有模式依赖 Ego Browser，缺少 CLI 报 EGO_NOT_INSTALLED。现有 Electron 链路缺少同等的逐条空间与单号归属保证，交易期间切换浏览器还可能重放未知提交，因此工作流只使用 Ego。
- 工作流将意图保存在本机任务检查点。浏览器以账户为单位在 agent-browser 目录另存加密账本，包括账户指纹、提交前的明细和委托基线、已派发状态、已关联的单号。本机重启后按同一意图核对两份记录。证据缺失、延迟或冲突时保持 UNKNOWN，重复查询次数和等待时长均不能证明零成交。只有确定操作未派发或取得本单明确拒绝、撤销且成交为零的证据，才能释放入场名额。
- 退出与安装更新前，桌面先临时阻止新入场，再读取敞口并提示。取消退出仅解除本次临时限制，保留手动停止标记。退出期间本机引擎停机，持仓管理在重启后恢复。外部停市、手动关闭全局交易开关、账户受限、用户接管或网络不可用时，界面说明阻塞，成交时间和利润均取决于交易端与市场。

## 交易规则取舍

| 现有策略 | 桌面新路径决定及原因 |
| --- | --- |
| algorithm-strategy、entry-policy、trading-policy | 移除本地预测、方向裁决和形态概率门槛。市场特征只供 AI 参考。 |
| flash-k、candle-confirmation | K 线形态可作上下文。移除等待影线、定 K 和二次许可，执行依据可成交报价。 |
| exit-policy、summary-exit-policy | 移除固定利润点数、组合全平、亏损方优先、盈利方计时、模型二次许可。保留报价、持仓方向、价格和盈亏换算。 |
| order-cancellation-policy、旧倒计时和建议弹窗 | 移除全账户撤单和重复决策。仅处置已归属本条的在途单。 |
| 模式、时段、停止、连接器、账户与品种核对、数量、报价时效和深度、止损和对账 | 保留执行安全边界。模型只能给出计划。应用在实际写入前复核授权与订单精度。 |

## 接口合同和文件分工

工作包 A、B、C 按下列合同独立开发。三包完成后执行集成审核、必要修复及验证。保持服务端旧调用的兼容性，桌面交易入口只调用新控制器。

### A 工作流、预测和回放

负责 server/agent/{workflow,turn,tools,rollout}.mjs、server/provider.mjs、scripts/replay-agent.mjs、tests/agent-workflow*.test.mjs、tests/agent-turn*.test.mjs，可增加 server/agent 下仅供此包的交易状态和对账模块。沿用 runTurn、requestAgentStep、recorder、writeOrder。向 C 导出如下接口，任务为 store 的可变对象。

- startWorkflows(task, options = {})、stopWorkflows(task, lane = null)、resumeWorkflows(task, options = {})、analyzeWorkflow(task, options = {}) 均可 await。前三者返回 task，启动和恢复仅调度后台循环。analyzeWorkflow 返回含 task、run、route 的分析结果，杜绝写交易。shutdownWorkflows() 中断并持久化全部在途。hasExposure(task) 同步返回持仓或未决写入状态。
- 任务字段 concurrency 为正整数，缺省 1。workflowLanes 为数组，行含 lane、roundId、phase、running、stopRequested、plan、position、grossPnl、exitRetryCount、lastError。plan 使用上述字段及 expires 毫秒时间戳，position 含 side、quantity、entryPrice、positionOrderId。允许额外私有对账字段。A 更新 monitoringEnabled、status、stopLocked、nextTrigger、decision 和 market，使用 store 的 persistTask、appendAgentOutput、addEvent 等推动现有界面。monitoringEnabled 覆盖只离场状态。
- JSONL 行含 at、roundId、type、data，各条分别写入 AXIOM_DATA_DIR 下 rollouts。entry_plan 表示一个可执行预测，entry_filled 每轮首次正成交只计一次，exit_plan 记录每次更新，settled 每轮一次。按成交命中预测数除以入场预测数、达到有效止盈的已平轮次除以已平轮次统计命中率。按已平实际成交价差和数量统计毛盈亏、总盈利除总亏损绝对值、权益峰值至后续谷值的最大回撤。未知独立计数，零分母返回 null。经验反馈携带本条近期结果，区分影子模拟与实盘。

### B 浏览器与逐单证据

负责 server/agent/browser.mjs、需要的 server/agent/ego*.mjs、站点适配 server/{browser,haohan,tools,desktop-browser,trade-controls,order-controls}.mjs 和 electron/browser-*.cjs、tests/agent-browser*.test.mjs、tests/fixtures/agent-browser*。向 A 导出 createWorkflowBrowser({task,lane,emit,diagnose,skills})，允许 await。emit(type,data) 与 recorder.diagnose({screenshot,snapshot}) 由 A 提供。每个实例提供以下异步方法，signal 为 AbortSignal。

- open(signal)、login(signal)、recover(signal)、close(signal)。成功返回 {ok:true}。仅允许已审核站点。由适配器本地解析凭据和加载 ego 技能。运行时失败返回 {ok:false,code} 或抛出错误码，明确暴露用户接管。
- observe(signal) 返回现有市场格式 {ok:true,symbol,symbolName,observedAt,orderBook,latest,history,ticks,account}，account 包含 positionsVerified、openOrdersVerified、positions、openOrders。positions 保持 positionOrderId、side、quantity、orderPrice、frozenQuantity、symbol 等字段。额外证据通过 reconcile 返回。
- submit(intent,signal)、cancel(intent,signal) 只操作精确单笔。intent 含 id、kind（ENTRY 或 EXIT）、symbol、symbolName、side（BUY 或 SELL，委托方向）、price、quantity、positionOrderId（离场）、orderId（已知时）、baseline（写前 account）、expires（毫秒）。允许附带 entryMin、entryMax 复核。返回 {ok:true,orderId?,positionOrderId?} 表示写请求，失败明确未点击时提供 {ok:false,code,definitelyNotSubmitted:true}，其余按未知对账。
- reconcile(intent,signal) 必须重新读取，返回 {status,orderId?,positionOrderId?,filledQuantity?,averagePrice?,remainingQuantity?,code?}。status 取 UNKNOWN、OPEN、PARTIAL、FILLED、CANCELLED、REJECTED。filledQuantity 是该委托累计成交，remainingQuantity 是该委托未成交量。FILLED、CANCELLED、REJECTED 必须有终态证据和持仓复核，明确零成交才写 0。PARTIAL 代表余量仍在途，部分成交后撤单返回 CANCELLED 及真实成交量。未知时禁止猜测。

### C 桌面入口、持久化和 UI

负责 server/{index,engine,store,persistence,local-persistence,runtime-config}.mjs、electron/main.cjs、src/{App.tsx,types.ts,styles.css,lib/api.ts}、scripts/standalone-smoke.cjs、tests/standalone*.test.mjs、tests/agent-api*.test.mjs。仅通过 A 的公开接口调用新工作流。若存在跨模块接入调整，以本合同为准。

- 桌面创建、编辑及恢复使用 AI，默认 SHADOW，选择 Provider 后启动。通过 POST /api/tasks/:taskId/stop 的可选整数 lane 停单条，省略停全部。复用当前认证、用户归属和任务广播。恢复时仅管理有风险敞口的条目。删除、切换品种或模式、更换目标及凭据不能绕开未决对账。在应用退出和更新前提示。
- 表单提供并发数，工作台各行显示本轮状态、AI 入场区间、离场目标、止损、持仓、盈亏、重试和最近错误。单条及全部停止按钮写清继续管理持仓。去掉新路径无效的旧策略说明，保留加密配置与本地模型偏好。

## 验证门槛

仅使用隔离 fixture 和 mock。两条同账号同品种同时运行，核对各自完整轮次、单号、数量、独立停止和故障隔离。覆盖拒单、撤单零成交、部分成交、未知提交、锁超时与离场优先、行情变化、模型超时、断页重建、登录过期、旧 ref、慢控件、弹框、看门狗和重启。检查中断和迟到回调，核实无重复入场或跨条平仓。集成后运行 npm run typecheck、npm test、npm run build、npm run test:standalone 和 node --test tests/agent-*.test.mjs。记录实际结果、失败和未验证边界。

版本工作包负责 package.json、package-lock.json、README.md 与 docs/release-v1.1.0.md。发布前逐项核对 1.1.0 版本号、安装条件、模拟与实盘行为、回放口径和以上检查结果。发布由顶层另行执行。
