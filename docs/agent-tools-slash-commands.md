# Agent 工具与 Slash 命令（实现设计，v0.3）

本文是 [docs/design.md](design.md) §7.6（目标 G6）的实现级设计：在本地 DSH 宿主中为 `dsh-remote-workspace` 注册一组 agent 工具（`remote_*`）和 `/remote-workspace` slash 命令（不设短别名），让模型与用户都能通过对话驱动远程工作区、远程插件管理与操作队列。

> 基线：DSH `0.4.0-rc.1`（本机桌面安装包解包核对：`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-commands`、`@deepseek-ai/dsh-user-approval`、`@deepseek-ai/dsh-sandbox-policy`、`@deepseek-ai/dsh-plugin-manager`）；插件版本 v0.2.x 的宿主服务与本地 HTTP API。
> 原则：**工具、slash 命令、本地页面三者共用同一个 `RemoteWorkspaceService` 与同一套 Plan/操作队列/审批约束**，不复制业务逻辑，不通过回环 HTTP 自调用。

## 1. 目标与范围

### 1.1 目标

- 模型可通过 `remote_*` 工具查看主机/运行时状态、连接/断开、打开远程窗口、列出远程插件差异、生成并执行 Plan、查询/取消操作。
- 用户可在输入框用 `/remote-workspace` 完成同样的控制面操作；涉及远端变更的命令先出 Plan 预览，再显式确认执行。
- 写操作保持 DSH 原生审批语义（与内置 `plugin_manager` 工具同级）：`danger-full-access` 会话直接执行，其余模式逐次弹审批；审批拒绝/取消/无通道时 fail-closed，绝不降级执行。
- 工具与命令的输入/输出不携带 secrets、SSH 密码、启动 token 等敏感值。

### 1.2 非目标（本版不做）

- 机器登记/编辑/删除、凭据与网络配置（`machine-config`）、设置修改：继续只由本地页面完成，避免模型传入密码、token、私钥路径或代理/环境变量。（评审确认：不放开给工具/命令；即使密钥只以本地文件路径引用，风险仍高，见 §10 T9）
- 逐项冲突决策（`ask` 策略）：当前代码只有 `keepRemote` / `overwriteRemote` 两种策略，本版在 Plan 阶段锁定策略，Apply 不可更改；`decisions` 参数留给后续引入 `ask` 策略时再启用。
- 卸载时清理远端配置/数据：现有卸载路径不清理，本版不新增清理参数。
- 富交互卡片/分步进度流：slash 命令只有最终文本（`{kind, text}`），长操作通过操作队列 + `/remote-workspace ops` 查看。
- 远端运行时内注册工具/命令：托管运行时中的本插件不得暴露控制面（见 §2.5）。

## 2. 宿主机能力核对（DSH 0.4.0-rc.1）

以下接口均为 0.4.0-rc.1 源码核对结果，实现时需保持可选注入与降级。

### 2.1 工具（`@deepseek-ai/dsh-tools`）

- 服务名 `tools`（`ctx.tools`）；`ctx.tools.register(definition)` 返回 disposer。插件用 `ctx.inject(['tools'], (inner) => { inner.effect(...) })` 可选注入。
- `defineTool({ name, description, parameters, output: { schema, render }, timeoutMs?, isConcurrencySafe?, presentCall?, execute })`：
  - `parameters` 是隐式开放对象根，每个属性 `{ type, required?, description?, enum?, items?, ... }`，支持 `string|number|integer|boolean|null|array|object|oneOf`。
  - `execute(args, exec)` 只能返回 `output.schema` 声明的规范值；`exec` 提供 `callId`、`name`、`agent?`、`signal`、`arguments`。`exec.signal` 必须贯穿等待/取消。
  - 模型可见的是 `description` + 参数 schema + 结果 `render(args, value)` 产出的 `ContentBlock[]`；建议 `output.schema = { type: 'string' }`（JSON 文本），与内置 `plugin_manager` 工具一致。
  - `presentCall` 可声明工具卡片意图：`{ card: 'generic', title, kind: 'read' | 'other', rawInput }`。
- 工具失败（抛出）不终止回合；被取消的调用由注册表归类为 `ABORTED`/`ABORTED_BEFORE_DISPATCH`。业务错误以 JSON envelope 返回更利于模型解析，只有参数不可用/内部异常/取消才抛出。
- 插件清单 `dsh.plugin.json` 的 `contributes.tools` 是声明性列表（市场/清单展示与内置 `dsh-database-view` 同形），不决定运行时可见性；可见性由注册决定。

### 2.2 写操作审批

DSH 没有 `defineTool` 级别的 `write` 标记；审批由工具自己在 `execute` 内请求（内置 `plugin_manager` 即如此，通过 `approveEscalation` 请求 `danger-full-access`）。本插件不新增对 `@deepseek-ai/dsh-sandbox` 的运行时依赖，按同一语义自行实现（`src/host/approval.ts`）：

1. `mode = ctx.get('sandboxPolicy')?.resolve(exec.agent ? { session: exec.agent.session } : {}).mode`（`read-only` / `workspace-write` / `danger-full-access`）；缺少 `sandboxPolicy` 时按非 `danger-full-access` 处理，继续走审批。
2. `mode === 'danger-full-access'` → 直接放行。
3. 否则调用 `approver = ctx.get('approval')`：
   ```ts
   const outcome = await approver.request({
     agent: exec.agent, toolName: exec.name, callId: exec.callId,
     reason: '...', signal: exec.signal,
   })
   ```
   仅 `outcome === 'allowed-once'` 放行；`rejected` → `APPROVAL_DENIED`；`cancelled` → `APPROVAL_CANCELLED`（若 `exec.signal.aborted` 则抛出取消原因，由工具注册表归类为 `ABORTED`）；`unavailable`、无 `approval` 服务、无 `exec.agent` → `APPROVAL_UNAVAILABLE`。
4. 审批策略 `never` 由 `ApprovalService` 在内部确定性拒绝，工具侧无需区分。
5. 一次工具调用只审批一次，覆盖该调用启动的整个操作（例如 `remote_plugin_apply` 内的安装+重启）；构建脚本另有显式 `approvedBuilds` 门槛（§5.4）。

### 2.3 Slash 命令（`@deepseek-ai/dsh-commands`）

- 服务名 `commands`；仅交互式 UI 组合提供，`ctx.inject(['commands'], ...)` 可选注入，缺失时自动降级为仅工具。
- `ctx.commands.register({ definitionId?, name, description, input?: { hint, attachments? }, recordInput?, handler })`：`name` 必须匹配 `/^[a-z][a-z0-9_-]*$/`；同一作用域重名抛错；返回 disposer。
- 命令必须在字节 0 以 `/` 开头；`invocation.rawInput` 是命令名之后的**原样文本（含分隔空白）**，语法由命令自己解析；`invocation.signal` 是派发 UI 请求的取消信号；`invocation.agent` 是接收该命令的 agent。
- `handler` 返回 `{ kind: 'success', text? }` 或 `{ kind: 'error', text }`；结果只在 UI 展示，**不进入模型消息**，也不消耗模型 token。`command/run`、`command/done` 事件写入会话日志（`recordInput` 默认 true；本插件参数不含敏感值，保持默认）。
- **命令名统一为全名 `remote-workspace`，不注册短别名**：`commands` 注册表本身没有别名机制；`rw` 这类通用短名容易与其他插件命令冲突，因此只注册 `remote-workspace` 一个命令名。
- 命令在宿主侧无交互确认通道（不能弹窗、不能流式输出）；变更类命令采用「生成 Plan → 输出 planId → 用户再输入 `/remote-workspace apply <planId>`」两阶段确认（§6.3）。

### 2.4 插件清单

`dsh.plugin.json` 的 `contributes.tools` 填入本插件注册的全部工具名（稳定标识，发布后不重命名）；`contributes.skills` 保持 `[]`。

### 2.5 宿主装配与隔离

- `src/host/index.ts` 现有装配保留；新增两个可选注入块：
  ```ts
  ctx.inject(['tools'], (inner) => {
    inner.effect(() => {
      let disposed = false
      const disposers: Array<() => void> = []
      void import('./tools.js').then(({ registerRemoteTools }) => {
        if (disposed) return
        disposers.push(...registerRemoteTools(inner, service))
      })
      return () => { disposed = true; for (const d of disposers) { try { d() } catch {} } }
    }, 'dsh-remote-workspace: tools')
  })
  ctx.inject(['commands'], (inner) => {
    inner.effect(() => {
      const disposers = registerRemoteCommands(inner, service)
      return () => { for (const d of disposers) { try { d() } catch {} } }
    }, 'dsh-remote-workspace: commands')
  })
  ```
  `tools.ts` 才静态导入 `defineTool`（`@deepseek-ai/dsh-tools` 是可选 peerDependency，动态导入保证没有 `dsh-tools` 的极简组合仍能加载插件）。
- **托管运行时保护**：远端托管运行时的启动环境（`runtime/manager.ts` 的 `extraEnv`）注入 `DSH_REMOTE_WORKSPACE_RUNTIME=1`；`apply()` 检测到该变量时不注册 routes/tools/commands（只保留无副作用诊断），落实 design.md §3.3。

## 3. 总体结构

```mermaid
flowchart LR
  subgraph Local["本地 DSH 宿主进程"]
    UI["本地 UI<br/>对话输入 / 远程工作区面板"]
    CMD["commands.ts<br/>/remote-workspace"]
    TOOLS["tools.ts<br/>remote_* 工具"]
    APPROVAL["approval.ts<br/>写操作审批"]
    EVENTS["ui-events.ts<br/>UI 事件总线 + 长轮询"]
    ROUTES["routes.ts<br/>/api/dsh-remote-workspace/*"]
    SVC["RemoteWorkspaceService<br/>机器 · 连接 · 计划 · 操作队列"]
    PLANS["plans.ts<br/>Plan 注册表"]
    UI -->|"POST /api/... 现有接口"| ROUTES
    UI -->|"GET /api/.../ui-events 长轮询"| EVENTS
    ROUTES --> SVC
    CMD --> SVC
    TOOLS --> APPROVAL
    TOOLS --> SVC
    SVC --> PLANS
    SVC --> EVENTS
  end
  SVC -->|"SSH / WSL 传输 · 隧道 · 远程 RPC"| REMOTE["远端托管 DSH 运行时"]
```

### 3.1 新增/修改文件

| 文件 | 变更 |
|---|---|
| `src/host/tools.ts`（新） | 工具定义与注册（`defineTool`），参数校验、结果 envelope、审批调用 |
| `src/host/commands.ts`（新） | `/remote-workspace` 注册、参数解析、文本输出 |
| `src/host/plans.ts`（新） | Plan 注册表：`planId`、TTL、远端指纹校验 |
| `src/host/ui-events.ts`（新） | UI 事件环形缓冲、长轮询等待者、`open-remote` 事件 |
| `src/host/approval.ts`（新） | 写操作审批助手（§2.2） |
| `src/host/operations.ts` | 完成通知（waiters）、`list()`、每机器互斥查询、取消语义 |
| `src/host/service.ts` | `resolveMachineRef`、`waitForOperation`、`cancelOperation`、`createPlan`/`applyPlan`、`getMachineSnapshot`、Plan 接入现有 `plan`/`apply`、`openWhenConnected`、取消检查、`DSH_REMOTE_WORKSPACE_RUNTIME` 保护 |
| `src/host/routes.ts` | `GET /ui-events` 长轮询；`/plugins/plan` 返回 `planId`；`/plugins/apply` 支持 `planId` |
| `src/host/runtime/manager.ts` | 启动 env 注入 `DSH_REMOTE_WORKSPACE_RUNTIME=1` |
| `src/host/index.ts` | 可选注入 `tools` / `commands`，托管运行时保护 |
| `src/shared/types.ts` | `PlanResult` 增加 `planId`/`expiresAt`；`ApplyRequest` 增加 `planId?`；`UiEvent` 类型；新错误码常量 |
| `src/client/shell.ts`、`src/client/RemoteShell.tsx` | 长轮询 `ui-events`，收到 `open-remote` 后复用浮层/浏览器打开逻辑 |
| `src/client/PlanDialog.tsx` | 确认时回传当前 `plan.planId` |
| `dsh.plugin.json` | `contributes.tools` 填入 13 个工具名 |
| `src/host/locales/{zh,en}.ts` | 审批说明、命令输出、新错误码文案 |

## 4. 服务层补齐（前置基础）

工具与命令复用现有 DTO，但当前 `RemoteWorkspaceService` 缺少以下能力，先补齐再注册工具/命令。

### 4.1 机器引用解析

`resolveMachineRef(ref: string, t): MachineInfo`：

1. 先按 `id` 精确匹配（`wsl:Ubuntu`、`ssh:alias`、手动登记 id）。
2. 再按 `name` 精确匹配；最后大小写不敏感匹配 `name` / WSL `distro`。
3. 唯一命中返回；多个命中抛 `AMBIGUOUS_MACHINE`（`detail.candidates` 列出 `{id, name}`）；无命中抛现有 `UNKNOWN_MACHINE`。
4. 不做模糊子串匹配，不做隐式创建；隐藏主机仍可解析（工具/命令不受 UI 隐藏影响）。

### 4.2 操作队列增强

在 `OperationManager` / 服务层增加：

- **完成通知**：`waitForOperation(opId, { signal?, timeoutMs? })`。`finish` / `fail` / `abort` 时 resolve 等待者；超时返回当前运行快照（不报错）；`signal` 中止只停止等待，不改变操作状态。
- **列表**：`listOperations(): OperationSnapshot[]`（按 `startedAt` 倒序，最多现有上限 60 条）；`getMachineSnapshot(machineId)` 附带该机器最近一次操作摘要。
- **每机器互斥**：启动 `connect` / `stop` / `apply`（含 `sync`/`uninstall` 内部 apply）前检查该机器是否已有运行中的变更操作；有则抛 `OPERATION_IN_PROGRESS`（`detail.opId` 指出现有操作），不排队、不并行。只读操作与 `disconnect` 不阻塞。
- **通用取消** `cancelOperation(opId, t)`：
  | 操作类型 | 取消行为 |
  |---|---|
  | `connect` | 等价现有 `abortConnect`：标记 `ABORTED`，触发信号并 `disconnect` 清理半成品 |
  | `stop` | 触发信号；停止命令执行前后的检查点生效 |
  | `apply` | 触发信号；apply 循环在每个插件项开始前检查 `handle.signal.aborted` 并抛 `ABORTED`；失败结果保留 `{ applied, request, planId }` 供重试。**当前 `installBundle` 为同步 RPC，进行中的单个插件项需等待返回后才停止**（后续可改走 `requestId` + `pluginManager/cancelInstall`，见 §12） |
  | 已结束操作 | 返回 `{ cancelled: false }` |

### 4.3 Plan 注册表与按 planId 执行

现有 `plan()` 只返回预览，`apply()` 直接接收原始请求，无法满足 design.md「Plan 生成后远端变化则拒绝」与工具按 `planId` 执行的要求。新增 `src/host/plans.ts`：

```ts
interface PlanRecord {
  planId: string            // `plan-<base36 time>-<counter>`
  machineId: string
  createdAt: number
  expiresAt: number         // createdAt + 10 分钟
  request: PlanRequest      // plugins[] + conflictPolicy（Apply 不可更改）
  fingerprint: string       // 生成 Plan 时的远端指纹
  result: PlanResult        // 预览快照，供 apply 返回/调试
}
```

- **远端指纹**：`sha256` over 规范化排序的远端 bundle 快照（`name@version:enabled:installed`）+ 该机器 `credentialMode`/`installNetwork` 配置。不包含远端配置/数据文件内容（当前 Plan 不读取远端 patch/数据；配置/数据冲突在 Apply 时按锁定的 `conflictPolicy` 处理，`overwriteRemote` 仍先备份）。
- **存储**：纯内存、上限 64 条、惰性清理过期项（不落盘；不含 secrets）。
- **`createPlan(machineId, request, t)`**：现有 `plan()` 逻辑 + 分配 `planId` 并保存，`PlanResult` 追加 `planId`、`expiresAt`。
- **`applyPlan(planId, extras, t)`**：
  1. 查 Plan → `PLAN_NOT_FOUND` / `PLAN_EXPIRED`（`detail.expiresAt`）。
  2. 重新读取远端 fingerprint 与 `record.fingerprint` 不一致 → `PLAN_STALE`（提示重新生成 Plan）；机器未连接 → `NOT_CONNECTED`。
  3. 启动 apply 操作时把 `planId` 写入 `OperationSnapshot.result.planId`（失败时也写，便于审批重试）。
  4. `approvedBuilds?: string[]` 透传到 `ApplyExtras`：`installRemotePlugin` 遇到 `pendingBuilds` 时，仅当 `approvedBuilds` 覆盖全部 `pendingBuilds` 才以 `pendingBuilds` 重试；未覆盖或未提供 → 抛 `BUILD_APPROVAL_REQUIRED`，`detail.pendingBuilds` 列出待批准项。`approvedBuilds` 含不在 `pendingBuilds` 中的名字 → `INVALID_APPROVED_BUILDS`。现有 UI 的 `autoApproveBuilds: true` 路径保留（用户点击「批准构建脚本并重试」按钮已构成显式确认）。
- **HTTP 兼容**：`POST /plugins/plan` 现在返回带 `planId` 的 `PlanResult`；`POST /plugins/apply` 若带 `planId` 则按 Plan 执行（忽略 body 中的 `plugins`/`conflictPolicy`，若同时传入且与 Plan 不一致 → `PLAN_MISMATCH`），不带 `planId` 时保持现有行为一个版本。`PlanDialog.tsx` 确认时回传最新 `plan.planId`。
- **失败重试**：`BUILD_APPROVAL_REQUIRED` 后 Plan 仍有效（TTL 内且指纹未变），用同一 `planId` + `approvedBuilds` 重试；已成功的插件项由调用方按 `result.applied` 剔除（与现有 UI 重试一致）。本版不自动剔除，由 `remote_plugin_apply` 调用方决定。

### 4.4 UI 事件通道（host → 本地 UI）

`remote_workspace_open` 工具和 `/remote-workspace open` 需要把「打开远程窗口」推给本地 UI（`openWindow()` 只返回 URL，实际浮层/标签在客户端 `shell.ts` 打开）。

- **事件总线** `src/host/ui-events.ts`：单调递增 `seq`；环形缓冲最近 64 条事件（含 `seq`、`type`、`payload`、`createdAt`、`expiresAt`）；`subscribe(since, waitMs, signal)` 立即返回缓冲中 `seq > since` 的事件，否则挂起等待新事件或超时。
- **路由**：`GET /api/dsh-remote-workspace/ui-events?since=<seq>&wait=<ms>`（`wait` 上限 25000ms）。走 `connection.fetch.register` 同源鉴权通道（D7），不新增裸 webServer 路由。返回 `{ cursor, events: [...] }`；无事件超时返回空数组；请求中止（客户端断开）时移除等待者。
- **事件类型**（本版仅一种）：
  ```ts
  interface OpenRemoteEvent {
    seq: number
    type: 'open-remote'
    payload: {
      machineId: string
      name: string
      url: string          // 带 token 的本地隧道 URL，只在内存事件中传递
      localPort: number
      windowMode: WindowMode
      workspace?: { id: string; title: string; path: string }
    }
    createdAt: number
    expiresAt: number      // createdAt + 120s；客户端忽略过期事件
  }
  ```
- **客户端**：`shell.ts` 暴露 `startUiEventStream()`（幂等，引用计数随 `RemoteShell` 挂载启停）；用现有 `fetch` 循环长轮询（不用 `EventSource`，避免桌面自定义协议/传输层兼容问题），保存 `cursor`，网络错误 1–2s 退避重试。收到 `open-remote` 后调用新的 `openRemoteFromEvent(payload)`：
  - 浮层模式（`windowMode` 为 `auto`/`overlay` 且存在 `dshDesktop.browser`）：与 `openRemote` 的浮层分支一致——同机器已有标签则更新 URL 并激活，否则 `acquire` lease 并新建标签。
  - 浏览器模式：尝试 `window.open(url, '_blank', 'noopener')`；被弹窗拦截时写入 `externalUrls` 并 toast 提示从面板打开（与现有 `shell.popupBlocked` 一致）。
  - 事件幂等：客户端按 `machineId` 复用单例标签；同一事件可能广播到多个本地窗口，各窗口内仍保持每机器一个标签。
- **安全**：事件内存中带启动 token 的 URL；事件不写日志、不落盘、不进入操作记录；客户端只在内存状态保存（与现有 `/open` 返回的 `externalUrls` 同等级）。工具与命令输出**不返回 token URL**。

### 4.5 `openWhenConnected`

服务新增 `openWhenConnected(machineId, t)`：

- 已连接 → 组合 `url + localPort + windowMode + 机器名` 发布 `open-remote` 事件，返回 `{ state: 'connected', delivered: boolean, ... }`（`delivered` 表示是否有 UI 长轮询订阅者收到）。
- 未连接 → 启动 `connect` 操作并等待完成（受调用方 `waitMs`/信号约束）；成功后发布 `open-remote` 事件；失败/超时返回对应快照或 `opId`。若等待方提前返回而连接稍后完成，由服务侧继续在连接成功后发布事件（同一 `machineId` 只保留最新待打开事件）。

## 5. Agent 工具

### 5.1 通用约定

- **命名**：`remote_` 前缀，与 design.md §7.6 表一致，发布后不改名。
- **参数 schema**：全部工具参数在 `defineTool.parameters` 中声明并校验（`machine` 为必填字符串等）；工具内不再做非必要二次校验。
- **输出**：`output.schema = { type: 'string' }`，值为序列化 JSON（不带缩进）；`output.render` 返回 `[{ type: 'text', text: value }]`。统一 envelope 与本地 HTTP API 同构：
  ```json
  { "ok": true, "value": { "...": "..." } }
  ```
  ```json
  { "ok": false, "error": { "code": "NOT_CONNECTED", "message": "...", "detail": {} } }
  ```
  业务失败（未知机器、未连接、Plan 过期/陈旧、审批拒绝、操作进行中等）返回 `ok:false`，不抛出；参数 schema 校验失败、内部异常由 DSH 处理；`exec.signal` 已中止时抛 `exec.signal.reason`/`AbortError`，由工具注册表归类为 `ABORTED`。
- **错误码**：复用现有 `UNKNOWN_MACHINE`、`NOT_CONNECTED`、`UNKNOWN_OPERATION`、`BUILD_APPROVAL_REQUIRED`、`ABORTED` 等；新增 `AMBIGUOUS_MACHINE`、`UNKNOWN_PLUGIN`、`INVALID_ARGUMENT`、`OPERATION_IN_PROGRESS`、`PLAN_NOT_FOUND`、`PLAN_EXPIRED`、`PLAN_STALE`、`PLAN_MISMATCH`、`INVALID_APPROVED_BUILDS`、`APPROVAL_DENIED`、`APPROVAL_CANCELLED`、`APPROVAL_UNAVAILABLE`、`UI_EVENT_UNAVAILABLE`。`message` 使用本地宿主语言（zh/en），`code` 稳定英文。
- **等待语义**：长操作的工具有可选 `waitMs`（默认 15000，范围 0–120000，0 表示只启动不等待）：启动操作后最多等待该时长；完成返回最终快照，未完成返回 `{ opId, state: 'running', ... }`，调用方再用 `remote_operation_status` 或 `remote_operation_cancel`。`exec.signal` 中止只停止等待，**不取消后台操作**（显式取消用 `remote_operation_cancel`）。
- **输出裁剪**：日志尾部最多 50 行/8 KiB；Plan 中的 `configEntries[].yaml` 每条截断 2 KiB、总量 32 KiB，超出附 `truncated: true`；插件列表默认 `limit=50`（上限 200）并返回 `total`/`nextOffset`。
- **审批**：写工具在 `execute` 最前面调用 `requireWriteApproval(ctx, exec, { reason })`（§2.2）；拒绝/不可用返回 `ok:false` 错误码（`APPROVAL_DENIED`/`APPROVAL_CANCELLED`/`APPROVAL_UNAVAILABLE`），不启动任何操作。
- **卡片**：每个工具提供 `presentCall`：读工具 `kind: 'read'`，其余 `kind: 'other'`，`title` 用简短英文短语。

### 5.2 工具清单

| 工具 | 参数 | 作用与返回 | 审批 |
|---|---|---|---|
| `remote_workspace_list` | `{}` | 机器列表（`id,name,source,host,user,port,distro?,hidden?,localPort?,remotePort?,runtimeVersion?` + 状态）+ 已连接机器的远程工作区摘要；不含密码/token | 否 |
| `remote_workspace_status` | `{ machine, includeLogs?: boolean, includeWorkspaces?: boolean }` | 状态快照 + 最近一次操作摘要与日志尾部 + 可选远程工作区列表；断开状态也返回（不报错） | 否 |
| `remote_workspace_open` | `{ machine, workspace?: string, waitMs?: number }` | 确保已连接并请求本地 UI 打开远程窗口；`workspace` 仅校验存在并回传其信息（不做深链）。返回 `{ machineId, name, state, localPort, remotePort?, runtimeVersion?, windowMode, delivered, urlWithoutToken, workspace? }`；已连接时直接打开、无审批，需要新建连接时按 `remote_workspace_connect` 走审批 | 仅需连接时 |
| `remote_workspace_connect` | `{ machine, waitMs?: number }` | 启动/复用现有连接流程，返回操作快照（`opId,state,steps?,error?,result?`） | 是 |
| `remote_workspace_disconnect` | `{ machine }` | 仅关闭本地隧道（保留远端运行时），返回 `{ machineId, state: 'disconnected' }` | 是 |
| `remote_workspace_stop_runtime` | `{ machine, waitMs?: number }` | 停止远端运行时（同时断开连接），返回操作快照；描述中标注危险 | 是（危险） |
| `remote_plugins_list` | `{ machine, filter?: string, status?: PluginRowStatus \| 'all', offset?: number, limit?: number }` | 调用现有 `getRemotePluginsView`，返回本地/远端差异行（`name,title,status,localVersion,remoteVersion,local:{source,isSelf,hasLocalDir},remote?`）与 `total`；未连接返回 `NOT_CONNECTED` | 否 |
| `remote_plugin_plan` | `{ machine, plugins: Array<string \| { name, action?: 'install'\|'update'\|'sync'\|'uninstall'\|'auto', syncConfig?: boolean, syncData?: boolean }>, conflictPolicy?: 'keepRemote'\|'overwriteRemote' }` | 生成并登记 Plan（§4.3），返回 `planId, expiresAt, conflictPolicy, items[]（现有 PlanItem 预览）, warnings`；`conflictPolicy` 缺省取设置 `defaultConflictPolicy`；不改远端 | 否 |
| `remote_plugin_apply` | `{ planId, approvedBuilds?: string[], waitMs?: number }` | 按 `planId` 校验并执行，返回操作快照；`BUILD_APPROVAL_REQUIRED` 时 `error.detail.pendingBuilds` 列出待批准构建脚本；`planId` 写入快照 `result.planId` | 是 |
| `remote_plugin_sync` | `{ machine, plugins: string[], syncConfig?: boolean, syncData?: boolean, conflictPolicy?: 'keepRemote'\|'overwriteRemote', waitMs?: number }` | 对已安装插件内部生成并执行 Plan（action=`sync`）；`syncConfig`/`syncData` 缺省均为 `true`，`conflictPolicy` 缺省 `keepRemote`；返回 `{ opId, planId, ...快照 }`，构建审批被拦截时用 `planId` + `remote_plugin_apply` 重试 | 是 |
| `remote_plugin_uninstall` | `{ machine, plugins: string[], waitMs?: number }` | 内部生成并执行卸载 Plan（action=`uninstall`，不清理远端配置/数据）；返回 `{ opId, planId, ...快照 }` | 是（危险） |
| `remote_operation_status` | `{ opId?: string, machine?: string, limit?: number }` | 带 `opId` 返回该操作完整快照（日志尾部裁剪）；不带则返回最近操作列表（可按 `machine` 过滤，`limit` 默认 10 上限 30） | 否 |
| `remote_operation_cancel` | `{ opId: string }` | 调用 `cancelOperation`，返回 `{ cancelled: boolean, snapshot? }` | 是 |

### 5.3 关键语义

- **`remote_workspace_list` / `status`**：不触发任何连接或探测；列表来自 `listMachines()` + 内存状态；已连接机器的远程工作区读取复用 `getRemoteWorkspaces`（失败时返回空数组并附 `workspacesError`，不让整个工具失败）。
- **`remote_workspace_open` 的审批边界**：已在 `connected` 状态时只是本地 UI 副作用（推送 `open-remote` 事件），不审批；若需要先 `connect`（会在远端安装/启动运行时、建立隧道），在执行连接前按写操作审批一次。连接与打开在同一个操作等待窗口内完成；若连接仍在运行而 `waitMs` 已到，返回 `{ state:'connecting', opId }`，连接成功后的打开由 `openWhenConnected` 的后续回调完成。
- **`workspace` 参数**：按 `id`、`title` 或 `path` 在 `getRemoteWorkspaces` 结果中精确匹配；找不到返回 `UNKNOWN_WORKSPACE` 并附现有列表摘要（不自动创建远端工作区）。
- **`remote_plugin_plan` 默认动作**：`action` 为 `auto` 或缺省时：远端未安装 → `install`；远端已安装且版本不同 → `update`；远端已安装且版本一致 → `sync`；`syncConfig`/`syncData` 缺省取设置页 `defaultSyncConfig`/`defaultSyncData`；卸载需显式 `action: 'uninstall'`。插件名必须在本地清单中存在（否则 `UNKNOWN_PLUGIN`），`isSelf` 等不可安装情况由现有 Plan 逻辑标记 `canInstall: false` 并写入 `warnings`。
- **`remote_plugin_apply` 不替用户做冲突决策**：冲突策略在 Plan 阶段确定并锁定；`apply` 不接受策略参数。当前没有逐项决策策略，故不会产生 `needs-decision`；未来引入 `ask` 策略时，在 apply 入参加 `decisions` 并在 Plan 含未决冲突时返回 `NEEDS_DECISION`。
- **构建脚本审批（两段式）**：
  1. `remote_plugin_apply({ planId })`（或 sync/uninstall 的内部 apply）遇到 pnpm 构建脚本拦截 → 操作以 `errorCode: 'BUILD_APPROVAL_REQUIRED'` 结束，`result: { applied, request, planId, pendingBuilds: [...] }`。
  2. 模型向用户展示 `pendingBuilds` 并取得明确同意后，调用 `remote_plugin_apply({ planId, approvedBuilds: [...用户同意的名字] })`；服务仅在覆盖全部 `pendingBuilds` 时重试，否则再次返回 `BUILD_APPROVAL_REQUIRED`。工具描述明确要求「只能在用户明确同意后在对话中传入这些名字」，与 `plugin_manager` 的 `approvedBuilds` 约束一致。
- **未连接时的插件操作**：`remote_plugins_list` / `remote_plugin_plan` / `remote_plugin_apply` / `remote_plugin_sync` / `remote_plugin_uninstall` 不自动连接，返回 `NOT_CONNECTED` 并提示先调用 `remote_workspace_connect`（连接有独立审批，避免隐式连接绕过审批）。
- **操作结果的稳定形状**（所有返回操作快照的工具统一使用）：
  ```json
  {
    "ok": true,
    "value": {
      "opId": "op-m3x1-2",
      "kind": "apply",
      "machineId": "wsl:Ubuntu",
      "state": "error",
      "steps": [{ "id": "s1", "label": "安装 dsh-pet", "state": "error", "detail": "..." }],
      "errorCode": "BUILD_APPROVAL_REQUIRED",
      "error": "构建脚本需要批准：esbuild",
      "result": { "applied": [], "pendingBuilds": ["esbuild"], "planId": "plan-m3x1-7" }
    }
  }
  ```

## 6. Slash 命令

### 6.1 注册与解析

- `registerRemoteCommands(ctx, service)` 在 `ctx.inject(['commands'], ...)` 内调用：
  - 命令名固定为 `remote-workspace`（全名，不注册短别名，避免与其他插件命令冲突）：`description` 英文（如 `Manage remote workspaces, runtimes and remote plugins`），`input: { hint: '[list|open|connect|disconnect|stop|plugins|install|sync|uninstall|apply|ops|cancel|help] ...' }`，`definitionId: '@x-man007/dsh-remote-workspace'`。
- **语法**：`/<name> [subcommand] [positional...] [--flag ...]`；`rawInput` 先 `trim()`，按空白切分，支持单/双引号包裹含空格的主机名/路径；未知子命令或未知 flag 返回用法错误文本。
- 子命令不带参数时的默认行为：`list`。
- **Locale**：命令输出与工具 `message` 使用同一 `resolveHostLocale(ctx)`（优先本地 DSH 语言设置，回退系统 locale → `zh`），中英文案走 `src/host/locales/*`。
- **长度**：单次输出上限约 4000 字符，超出截断并提示用 `/remote-workspace ops <opId>` 查看详情。

### 6.2 命令表

| 命令 | 行为 |
|---|---|
| `/remote-workspace`、`/remote-workspace list`、`/remote-workspace help` | 列出机器（id、名称、来源、状态、端口/运行时版本）与已连接机器的远程工作区；无参数等同 `list`；`help` 输出用法 |
| `/remote-workspace status <machine>` | 单机状态快照 + 最近操作摘要 + 日志尾部（对应 `remote_workspace_status`） |
| `/remote-workspace open <machine> [workspace]` | 已连接立即推送打开事件并返回本地面板地址（不含 token）；未连接则启动连接操作并返回 `opId` 与「连接完成后自动打开」提示（后台回调 `openWhenConnected`） |
| `/remote-workspace connect <machine>` | 启动连接操作，立即返回 `opId` 与 `/remote-workspace ops <opId>` 提示（不阻塞命令等待） |
| `/remote-workspace disconnect <machine>` | 立即断开本地隧道并返回结果 |
| `/remote-workspace stop <machine>` | 启动停止运行时操作，返回 `opId` |
| `/remote-workspace plugins <machine> [filter]` | 展示本地/远端插件差异摘要：`status` 计数 + 有差异的行（未安装/版本不一致/已停用/仅远端），`filter` 按名称子串过滤 |
| `/remote-workspace install <machine> <plugin...> [--config\|--no-config] [--data\|--no-data] [--overwrite]` | 生成 Plan（动作按 §5.3 推断），返回预览摘要 + `planId` + 下一步 `/remote-workspace apply <planId>`；不执行 |
| `/remote-workspace sync <machine> <plugin...> [--config\|--no-config] [--data\|--no-data] [--overwrite]` | 与 install 相同，但动作固定为 `sync`；默认同步项取设置页默认值（`--overwrite` 对应 `overwriteRemote`，缺省 `keepRemote`） |
| `/remote-workspace uninstall <machine> <plugin...>` | 生成卸载 Plan 预览 + `planId`；不清理配置/数据 |
| `/remote-workspace apply <planId> [--approve-builds a,b]` | 执行已登记 Plan（按 planId 校验 TTL/指纹/策略）；`--approve-builds` 仅在用户确认后传入，名字必须覆盖全部待批准构建脚本；返回 `opId` 与操作快照摘要；构建拦截时输出待批准名字与重试命令 |
| `/remote-workspace ops [opId]` | 无参数列出最近操作（opId、kind、机器、状态、时间）；带 `opId` 展示步骤与日志尾部 |
| `/remote-workspace cancel <opId>` | 取消运行中的操作，输出是否取消成功 |

### 6.3 两阶段确认（为什么不是 `/remote-workspace install` 直接执行）

- Slash 命令没有交互确认通道、不能弹窗也不能流式等待；`handler` 只返回一段最终文本。
- 因此所有远端变更命令拆为两步：`install`/`sync`/`uninstall` **只生成 Plan 并输出预览 + planId**；用户阅读后输入 `/remote-workspace apply <planId>` 才真正执行。这与 README「所有变更先经过 Plan 预览再执行」一致，且 `/remote-workspace apply` 本身就是人的显式确认。
- 人手输入的 `/remote-workspace` 命令即人的直接操作，不触发 DSH 工具审批弹窗（审批服务只面向模型工具调用）；模型调用的写工具必须过 §2.2 审批。两条路径最终走同一个 `createPlan`/`applyPlan`。
- 长操作（connect/stop/apply）在命令里一律**不等待完成**：启动后立即返回 `opId`，用户用 `/remote-workspace ops` 查看；避免长连接/安装阻塞命令 UI（`commands` 只会停止等待，不保证中止副作用）。

### 6.4 输出示例

```text
$ /remote-workspace install wsl:Ubuntu dsh-pet --config
远程插件计划 plan-m3x1-7（10 分钟内有效，冲突策略：保留远端）
- dsh-pet：安装 0.4.14（远端未安装）
  同步配置：2 条条目 · 同步数据：0 个文件
  预览：npm 安装 dsh-pet@0.4.14（远端直装）
确认执行：/remote-workspace apply plan-m3x1-7
```

```text
$ /remote-workspace apply plan-m3x1-7
已开始执行 plan-m3x1-7（opId=op-m3x1-8）。查看进度：/remote-workspace ops op-m3x1-8
```

构建脚本被拦截时：

```text
$ /remote-workspace ops op-m3x1-8
op-m3x1-8 · apply · wsl:Ubuntu · error（BUILD_APPROVAL_REQUIRED）
待批准的构建脚本：esbuild
确认允许后重试：/remote-workspace apply plan-m3x1-7 --approve-builds esbuild
```

## 7. 安全模型增量

| 面 | 措施 |
|---|---|
| 工具写操作 | 与 `plugin_manager` 同级：非 `danger-full-access` 会话每次调用经 `ctx.approval.request` 一次性批准；拒绝/取消/不可用/无 agent/无通道直接失败并返回稳定错误码，不执行任何副作用 |
| 命令的写操作 | 人手输入的 `/remote-workspace` 变更命令只生成 Plan；执行必须再输入 `/remote-workspace apply <planId>`（显式确认）；`--approve-builds` 需用户手输名字 |
| 参数面 | 工具/命令不接受密码、token、私钥、环境变量、代理或设置修改；机器只按已有登记解析；SSH 认证沿用机器登记 / ssh-agent |
| 敏感输出 | 启动 token 只存在于远端 `run` 文件、本地内存与 `open-remote` UI 事件（同源鉴权通道、内存环形缓冲、TTL 120s、不落盘不写日志）；工具与命令输出只给 `http://127.0.0.1:<localPort>/`（不含 token）；操作日志沿用现有脱敏，不记录 token/密码 |
| Plan | 内存态、10 分钟 TTL、按机器互斥执行、远端指纹校验（`PLAN_STALE` 拒绝）、冲突策略在 Plan 阶段锁定不可被 apply 覆盖；`approvedBuilds` 只能来自 `pendingBuilds` 交集 |
| 恶意/异常输入 | 主机名/插件名只做精确匹配；远端返回文本（插件描述、日志）视为不可信数据，仅截断展示，不解释为指令 |
| 远端隔离 | 托管运行时以 `DSH_REMOTE_WORKSPACE_RUNTIME=1` 启动，该实例内不注册工具/命令/路由，防止远端 agent 反向控制本机 |
| 取消 | `remote_operation_cancel` 属写操作需审批；取消不产生回滚承诺，失败结果保留 `applied`/`request`/`planId` 供重试 |

## 8. 测试策略

- **单元测试（新增 `test/tools.test.mjs`）**：用假 `ctx.tools.register` 捕获定义，校验 13 个工具的名称/参数 schema/输出 envelope；对 mock service 验证 `remote_workspace_list`、`remote_workspace_status`、`remote_plugins_list`（分页/过滤）、`remote_plugin_plan`（auto 动作推断、默认选项）、`remote_operation_status`。
- **审批测试（`test/approval.test.mjs` 或并入 tools 测试）**：`danger-full-access` 不请求审批；`workspace-write`/`read-only` 下 `allowed-once` 放行，`rejected`/`cancelled`/`unavailable` 返回对应错误码且未调用服务写方法；无 `approval` 服务、无 `exec.agent`、无 `sandboxPolicy` 时 fail-closed；`exec.signal` 中止归类为取消。
- **Plan 测试（`test/plans.test.mjs`）**：`planId` 生成与过期；指纹变化 → `PLAN_STALE`；未知/过期 → `PLAN_NOT_FOUND`/`PLAN_EXPIRED`；apply 改策略 → `PLAN_MISMATCH`；`approvedBuilds` 覆盖/部分/多余名字的行为；失败结果保留 `planId`/`applied`。
- **操作队列测试（扩展 `test/runtime-launch.test.mjs` 或新增）**：`waitForOperation` 完成/失败/取消/超时/信号中止；每机器互斥 `OPERATION_IN_PROGRESS`；apply 项间取消（运行第 2 项前中止，第 1 项保留在 `applied`）。
- **命令测试（`test/commands.test.mjs`）**：假 `ctx.commands.register` 捕获定义，验证只注册 `remote-workspace` 一个命令名；解析（引号、flags、未知子命令/选项、缺参数）；`/remote-workspace`/`list`/`open`/`plugins`/`install`→`planId`→`apply`/`ops`/`cancel` 的文本输出与错误码；断言输出不含 token/密码；单次输出长度截断。
- **UI 事件测试（`test/ui-events.test.mjs`）**：环形缓冲、按 `since` 重放、长轮询等待与超时、请求中止移除等待者、过期事件过滤、`open-remote` 事件字段；确认事件不进入操作日志。
- **回归与集成**：现有 `npm test` 全部通过；用 mock 远端 API 覆盖 `remote_plugin_apply` 的 `BUILD_APPROVAL_REQUIRED` → 带 `approvedBuilds` 重试；`/plugins/plan` 返回 `planId`、UI `PlanDialog` 确认时回传。
- **手工验收（本地 DSH Desktop，接真实 SSH/WSL 主机）**：
  1. 对话中让模型「列出远程主机」→ 只读工具无审批；「连接 Ubuntu」→ 弹审批，拒绝后无变化；允许后完成连接。
  2. `workspace-write` 会话里调用写工具 → 弹审批；`never` 策略/无审批通道 → 直接失败。
  3. 输入 `/remote-workspace`、`/remote-workspace plugins wsl:Ubuntu`、`/remote-workspace install ...` → 预览 + planId；`/remote-workspace apply <planId>` 执行；期间改动远端插件版本再 apply → `PLAN_STALE`。
  4. 构建脚本被拦截 → `/remote-workspace ops` 显示待批准名字 → 确认后 `--approve-builds` 重试成功（或模型工具 `approvedBuilds` 重试成功）。
  5. `/remote-workspace open wsl:Ubuntu` / 模型 `remote_workspace_open` → 桌面浮层打开/聚焦对应远程标签；浏览器模式被拦截时提示从面板打开。
  6. 检查会话记录、操作日志、工具结果中没有任何 SSH 密码、启动 token、真实模型凭据。

## 9. 实施步骤

1. **服务基础**：`plans.ts` + `service.createPlan/applyPlan` + `ApplyExtras.approvedBuilds` + 每机器互斥 + `resolveMachineRef` + `OperationManager` waiters/list/cancel；现有 routes/UI 回传 `planId`；跑通现有测试。
2. **审批与 UI 事件**：`approval.ts`、`ui-events.ts`、`GET /ui-events`、客户端长轮询与 `openRemoteFromEvent`、`openWhenConnected`、`DSH_REMOTE_WORKSPACE_RUNTIME` 注入与保护。
3. **只读工具与命令**：`remote_workspace_list/status`、`remote_plugins_list`、`remote_plugin_plan`、`remote_operation_status`；`/remote-workspace list/status/plugins/ops/help`；`dsh.plugin.json` 声明。
4. **动作工具与命令**：`connect/disconnect/stop_runtime/open/cancel`、`/remote-workspace connect/disconnect/stop/open/cancel`。
5. **写插件工具与命令**：`remote_plugin_apply/sync/uninstall`、`/remote-workspace install/sync/uninstall/apply`、构建审批重试链路。
6. **收尾**：i18n 文案、错误码文档、README「尚未实现」移除相关条目、manual 验收与测试补充；发布版本号随下一次 minor。

每一步都可独立合并与验证；1–2 是其他步骤的前置。

## 10. 风险与待决问题

| 编号 | 风险 / 问题 | 应对 |
|---|---|---|
| T1 | DSH 0.3 仍处 rc，`tools`/`commands` 服务签名可能变化 | 只在宿主侧轻量使用公开字段；`tools`/`commands` 均可选注入；随 DSH 升级核对 rc 差异并锁定 `engines.dsh` |
| T2 | Slash 命令无交互确认/富展示 | 采用 planId 两阶段确认 + 文本预览；后续可借助 `sourceEventSeq`/领域事件升级为富卡片 |
| T3 | 浏览器窗口模式下长轮询推送的打开被弹窗拦截 | 自动打开失败时 toast + 记录 `externalUrls`，面板内仍可一键打开；浮层模式不受影响 |
| T4 | 取消进行中的 `installBundle` 当前做不到即时中断 | v1 为项间协作式取消并保留重试信息；后续改为 `requestId` + `waitForInstall`/`cancelInstall` |
| T5 | Plan 指纹只覆盖远端 bundle 快照与网络/凭据配置，不覆盖远端配置/数据内容变化 | 配置/数据仍按锁定的冲突策略处理（默认保留远端、覆盖前备份）；在工具描述与文档中说明 |
| T6 | `remote-workspace` 命令名仍可能与其他插件冲突 | 只注册全名、不设容易被占用的短别名；若 `commands.register` 因重名失败，记录错误并跳过命令注册，工具与本地页面不受影响 |
| T7 | 工具输出可能较大（插件清单、日志、Plan diff） | 统一裁剪与分页参数（§5.1）；`truncated` 标记 |
| T8 | 操作历史仅在内存，本地 DSH 重启后丢失 | 与现有操作日志一致；不新增持久化，`/remote-workspace ops` 仅反映本次运行 |
| T9 | 若放开 agent 登记/修改/删除主机（即使密钥只引用本地文件路径而非传入参数） | 已评审决定**不做**（保持 §1.2 非目标 1）：连接建立后 `local-proxy` 会经反向隧道把本机真实模型凭据供远端使用，`tunnel` 模式会把本机 HTTP/CONNECT 代理映射给远端成为内网出口，首次连接 TOFU 自动信任未知主机密钥，`identityFile` 任意路径与 `envVars`/镜像源/凭据模式等配置字段也难以约束；审批弹窗易被疲劳放行。若未来重议，至少需：密钥仅限 `~/.ssh` 白名单、新增主机禁用 `local-proxy`/`tunnel`、人工核对主机指纹、禁止删除与修改既有主机 |
