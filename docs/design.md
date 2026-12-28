# dsh-remote-workspace 设计文档

> 状态：草案 v0.3.1（2026-12-28）
> 目标宿主：DeepSeek Harness 0.4.x（当前核对版本 0.4.0-rc.1）
> 范围：本地控制器插件（本仓库）+ 远端托管 DSH Server（隔离根，对标 VS Code Server）
>
> 修订记录：
> - v0.3.1 适配 DSH 0.4.0：workspace 存储升级到 v3，工作区主目录改由默认环境的 `resources` 读取，并保留 0.3 的 v2 回退；同步本地/托管远端默认 DSH 版本为 0.4.0-rc.1。
> - v0.3 窗口形态设计：每远程端一个窗口（`machineId` 单例）。桌面原生独立窗口（`app-window`）列为能力就绪后的首选，已核对当前桌面壳缺口并给出上游桥建议契约（5.2.1）；当前版本桌面降级为主窗口内浮层多标签（每端独立 webview + partition 常驻），系统浏览器独立窗口作为可选；设置页新增窗口形态与窗口粒度选项。
> - v0.2 按评审确认：远端采用对标 VS Code Server 的隔离根（独立 `DSH_HOME`，不读写远端原生 `~/.dsh`）；模型凭据来源等在设置页提供选项；冲突与批量删除默认保留远端、均提供选择；数据同步支持 SQLite 一致性导出；v1 提供 agent 工具与 slash 命令。
> - v0.1 初稿。

## 1. 背景与目标

### 1.1 要解决的问题

DSH 的 Host、Client 插件与数据都绑定在同一个 profile 上。用户想在一台远端机器（开发机、训练机、内网主机）上使用 DSH 时，面临两个问题：

1. **如何像 VS Code Remote-SSH 一样使用远端**：代码、Agent、工具、终端、会话都在远端执行，本机只负责窗口渲染与输入。
2. **如何像 VS Code 远程扩展一样管理远端插件**：本地已经装好的插件，要能一键选择装到远端；插件配置和数据可选同步；远端插件清单和状态在本地可见、可控。

`dsh-remote-explorer` 已经验证了「远端装 dsh + SSH 隧道 + 本地浏览器/桌面 webview 打开远端 Web UI」的可行性，但它的远端插件只能在远端窗口内用远端 DSH 自带的插件页管理，没有本地视角的插件差异、安装与配置/数据同步能力。本插件补齐这一块。

### 1.2 目标

| 编号 | 目标 | 验收口径 |
|---|---|---|
| G1 | 远程工作区 | 在本地 DSH 中登记 SSH 主机与远端目录，一键打开远端 DSH 工作区（每远程端一个窗口：桌面原生独立窗口优先，当前版本降级为主窗口内浮层多标签或系统浏览器窗口）；Agent、工具、文件、终端、会话、插件全部运行在远端，本地负责渲染 |
| G2 | 远程插件管理页 | 本地页面读取本地已安装插件清单与远端插件状态（版本、启停、来源），支持逐项/批量安装、更新、卸载、启停 |
| G3 | 可选同步配置与数据 | 安装或单独操作时，可勾选同步插件配置（`cordis.patch.yml` 条目等）与插件数据目录；带预览、冲突策略、远端备份与失败回滚；密钥默认永不同步 |
| G4 | 开箱可连 | 首次连接自动准备远端运行时（Node、DSH、pnpm、托管 profile），支持重连复用、离线/内网本地上传安装包、可诊断的错误 |
| G5 | 可演进 | 版本与本地 DSH 对齐；预留远程窗口交接、凭据代理、自动同步等扩展点 |
| G6 | 自动化入口 | 提供 agent 工具（工作区/运行时/插件清单/安装/同步/操作状态）与 `/remote-workspace` slash 命令，与本地页面共用同一套 Plan/Apply 与审批约束 |

### 1.3 非目标（v1）

- 不做工作区代码文件的双向镜像/同步（远端代码留在远端，用 SSH/git 管理）。
- 不做「本地 DSH Client 直连远端 Host API」的分离式架构（需要 DSH 上游提供跨源 Client carrier 与远端模块加载，插件层无法可靠实现，见 3.4）。
- 不支持 Windows 原生（非 WSL）作为远端目标（v1 支持 Linux / macOS / WSL 发行版）。
- **不读写远端原生 DSH 环境**：远端 `~/.dsh`、远端原生 DSH 安装与 `~/.agents` 默认不被托管运行时使用或修改（对标 VS Code Server 与远端桌面版 VS Code 互不共享；见 4.1）。
- 不做多用户权限模型、不接管远端原生 `web`/`desktop` profile。
- 不自动同步 DSH 核心配置（模型、主题、沙箱、webserver 等）与 shell/账号凭据。
- 不做插件数据的持续双向同步；v1 只做显式 push（本地 → 远端）+ 基线冲突检测。

### 1.4 术语

| 术语 | 含义 |
|---|---|
| 本地 / Local | 用户正在使用的 DSH Desktop 或 DSH Web（本地 profile 一般为 `desktop`/`web`），运行本插件 |
| 远端 / Remote | 通过 SSH 可达的 Linux/macOS 主机，或 Windows 本机上的 WSL 分发版（`wsl.exe` 直连，见 4.7），运行由本插件引导/托管的 DSH Server（独立 `DSH_HOME`，不触碰远端原生环境） |
| 托管根 | 远端隔离目录 `~/.dsh-remote-workspace/`，类比 `~/.vscode-server/`：包含运行时、独立 `DSH_HOME`、运行状态、上传物与备份 |
| 托管 home | 托管根内的独立 `DSH_HOME`（`~/.dsh-remote-workspace/home/`），其下 `profiles/remote/` 为远端专用 profile，与远端原生 `~/.dsh` 完全隔离 |
| 托管 profile | 托管 home 中的专用 profile，默认名 `remote`，由本插件创建和维护 |
| 远端工作区 | 一条登记：`机器 + 远端目录`，打开后进入远端 DSH UI |
| 远端窗口 | 在本地承载远端 Web UI 的渲染容器：桌面端为整窗 webview 浮层，浏览器端为新标签页 |
| Plan / Apply | 远程插件操作的「先预览计划、再确认执行」两阶段模型 |
| 同步单元 | 一个插件可同步的配置与数据的集合，由清单声明 + 约定规则得出 |

## 2. 调研结论与约束

以下结论来自对 DSH 0.3.0-rc.3 与 0.4.0-rc.1 桌面安装包（`app.asar` 内 `@deepseek-ai/*` 包源码与 README）、本机 `~/.dsh` 目录布局以及社区插件 `dsh-remote-explorer@0.9.0`、`dsh-remote-workspace`、`dsh-remote-workspaces` 的核对；2026-12-28 针对 0.4.0-rc.1 复核了插件注册接口、workspace 存储 v3 与运行时版本要求。

### 2.1 DSH 运行模型

- **Profile 是插件组合的单位**：`$DSH_HOME/profiles/<name>/` 下的 `package.json` 声明 `dependencies` 与 `dsh.profile.bundles`（有序 bundle 列表）；`cordis.patch.yml` 保存用户覆盖配置；`data/<plugin>/` 放 profile 级插件数据。DSH 启动时叠加 bundle 层 → profile patch → 调用参数。
- **自定义 profile 默认只有 `@deepseek-ai/dsh-base`**，不含 Web 界面；要用 `--from-default-profile web` 从 `web` 模板初始化，才有 `dsh-web-app` 等完整 Web 面。
- **Host 与 Client 成对**：一个 DSH Host（Node 进程）通过 webServer 提供 Web 前端、`/plugins` 客户端插件 bundle（由各包 `dsh.client` 声明生成）、`/api` Connection RPC 与 `/api/remote.mux` WebSocket；浏览器 Client 与 Host 同源、同一份认证 Cookie，Client 插件从 Host 动态加载。**没有现成的「本地 Client 连远端 Host」通道**。
- **插件形态**（参考 `dsh-database-view`）：npm 包导出 Host 入口（`lib/index.js`）与 Client 入口（`lib/client.js`），`package.json` 声明 `dsh.bundle.patch` 与 `dsh.client.platform: 'web'`；Host 用 `ctx.effect` 注册路由/工具，Client 用 `slots` 注册页面。DSH 0.3 Web 全局页面通过 `main` keyed slot + `sidebar.panellist` 入口 + `ctx.layout.selectPanel(id)` 挂载（核对自 `dsh-client-ui-plugin-manager` 源码）。
- **插件数据位置**：遵循 `dsh-home-paths` 约定，插件可能把数据放在 `$DSH_HOME/data/<plugin>/`（home 级）或 `<profile>/data/<plugin>/`（profile 级）；配置通常在 profile 的 `cordis.patch.yml` 条目 `config:` 中，也可能写在插件数据文件里（例如 `dsh-database-view` 的 `connections.json` 同时含连接与设置，密钥单独在 `secrets.json`）。

### 2.2 可复用的 DSH 0.3 能力

| 能力 | 位置/接口 | 对本插件的用途 |
|---|---|---|
| Web 启动参数 | `--profile`、`--host`、`--port`、`--no-open`、`--public-url`、`--trusted-host <authority>` | 默认只绑回环、随机端口、不弹浏览器、信任本机隧道 authority；按主机显式开启远程连接时可绑远端网卡 IPv4/IPv6、固定端口并公布可选对外地址 |
| 启动令牌与 Cookie | `dsh-host-authentication-token`：启动 URL 带 `?token=`，`GET /?token=` 换取签名 Cookie 并 303 跳转；`/connect?token=` 换取 API 凭据 | 本地服务端换取 Cookie 调远端 API；远端窗口直接用令牌 URL 登录 |
| 同源 RPC | `dsh-client-connection`：`POST /api/<namespace>/<method>`，请求体 `{ type:'client-request', rpcId, method, payload:{ args } }` | 本地宿主经隧道调用远端插件管理 API |
| 插件管理 Remote | `pluginManager/listBundles`、`listPlugins`、`inspect`、`installBundle`（支持 `enabled`、`saveExact`、`requestId`、构建审批 `approvedBuilds` 等）、`waitForInstall`、`cancelInstall`、`removeBundle`、`setBundleEnabled`、`setPluginEnabled`、`updateBundle` 等；`pluginInventory/list` 提供运行态快照 | 远端插件清单、差异、安装/卸载/启停、构建脚本审批、重启判定 |
| 桌面端 webview 容器 | 预加载桥 `window.dshDesktop.browser`（`acquire` 返回 `lease` 与 `partition`、`onOpenRequested`、`release`）配合 `<webview>` 浮层；`dsh-remote-explorer` 已在同类桌面端验证 | 本地页面内整窗渲染远端 UI，按机器/工作区隔离 Cookie 分区 |
| 本地鉴权路由 | `connection.fetch.register({ path, methods, requestBody, fetch })`，挂在 `/api` 共享通道，带同源 Host/Origin 栅栏与 Cookie 认证 | 本插件本地页面 API，不暴露裸 webServer 路由 |
| 桌面/浏览器打开新页 | 浏览器 `window.open(url, '_blank', 'noopener')` | 浏览器形态的远端窗口（降级方案） |

### 2.3 相关插件对照

| 方案 | 模型 | 远端引导 | 本地插件 → 远端安装 | 配置/数据同步 | 备注 |
|---|---|---|---|---|---|
| VS Code Remote-SSH | 本地工作台 + 远端 server + 远端扩展 | 自动 | 有（扩展页「Install in SSH」） | 设置同步由 VS Code 自身 | 产品形态参照 |
| `dsh-remote-explorer@0.9.0` | 本地插件/CLI 引导远端 dsh，SSH 隧道，本地浏览器/桌面 webview 打开远端 Web UI；反向隧道代理 LLM 凭据 | Node/dsh/pnpm/离线包，隔离根 `~/.dsh-remote-explorer/<owner>/` | 无（只能在远端 UI 内管理） | 无 | 面向 DSH 0.2.x（peer `<0.3.0`）；其共享 profile 做法不沿用，启动、隧道、凭据代理、webview 浮层经验可参考 |
| `dsh-remote-workspaces`（januory） | 通过 SFTP / ssh2 exec 把远端目录当工作区，工具在远端执行，无本地镜像 | 不需要远端 dsh | 不适用 | 不适用 | 不是双端 DSH 运行时 |
| `dsh-remote-workspace`（GooDAnDReaDY） | SSH/SFTP 镜像同步 + 端口转发 + Web UI | 不涉及 | 不适用 | 文件镜像 | 与本次同名但方向不同（已存在于市场，需注意命名区分） |
| DSH 原生 `exec-host-ssh` | 把工具调用（文件/进程）路由到 SSH 执行主机 | 安装轻量 daemon | 不适用 | 不适用 | 是「执行主机」，不是「远程工作区/远程渲染」 |
| **本插件** | 本地控制面 + 远端完整 DSH 运行时，本地渲染 | 自动 | **有（核心）** | **有（可选、带冲突与备份）** | 双端都装 DSH |

### 2.4 结论：v1 渲染模型

采用 **「远端 DSH 运行时 + SSH 正向上行隧道 + 本地窗口渲染远端 Web UI」**（与 `dsh-remote-explorer` 同构）：

- 远端运行完整 DSH Host（Agent、工具、文件、终端、会话、插件、webServer），Web UI 及其客户端插件 bundle 由远端 Host 提供；
- 本地 DSH 运行本插件，只做机器/工作区管理、运行时生命周期、隧道、远端 API 调用、插件清单/同步，以及在本地窗口/webview/标签页里渲染远端页面；
- 因此「本地负责渲染」的准确含义是：**渲染进程与显示输入在本机；页面代码、Client 插件与所有业务执行都在远端**。这与 VS Code Remote 的体验一致——要在远端工作区里看到某个插件，必须把它装到远端；本地已安装插件只是「来源目录」。

## 3. 总体架构

### 3.1 架构图

```mermaid
flowchart LR
  subgraph L["本机 Local（DSH Desktop / Web，本地 profile）"]
    UI["本地 UI 渲染进程<br/>Electron 窗口 / 浏览器"]
    MGR["dsh-remote-workspace 宿主半<br/>机器 · 工作区 · 运行时管理<br/>插件计划 · 同步引擎"]
    SSH["SSH 传输层 ssh2<br/>exec · sftp · forwardOut"]
    TUN["本地回环隧道<br/>127.0.0.1:localPort"]
    OVERLAY["远端窗口容器<br/>原生独立窗口 · 浮层多标签<br/>系统浏览器窗口"]
    UI -->|"/api/dsh-remote-workspace/*<br/>同源 Cookie 鉴权"| MGR
    MGR -->|"远端命令 · 文件上传 · 启停"| SSH
    MGR -->|"远端 RPC 客户端<br/>pluginManager / pluginInventory"| TUN
    UI -->|"打开远端窗口"| OVERLAY
    OVERLAY -->|"HTTP / WebSocket"| TUN
  end

  subgraph R["远端 Remote（托管根 ~/.dsh-remote-workspace，独立 DSH_HOME）"]
    RT["远端 DSH Host 运行时<br/>Agent · 工具 · 文件 · 终端 · 会话"]
    API["认证 API<br/>/api Connection RPC"]
    WEB["Web 前端与客户端插件 bundle<br/>/ · /plugins · /api/remote.mux"]
    PROF["托管 home 与 profile remote<br/>runtime/ · home/profiles/remote<br/>home/data · home/sessions · agents/"]
    RT --- API
    RT --- WEB
    RT --- PROF
  end

  SSH -->|"引导 · 启动 · 上传安装包"| RT
  TUN -->|"SSH 正向转发"| WEB
  TUN -->|"插件管理调用"| API
  RT -->|"模型调用"| LLM["模型服务"]
```

### 3.2 职责边界

| 维度 | 本地（本插件 + 本地 DSH） | 远端（托管 DSH Server，隔离根） |
|---|---|---|
| 渲染 | Electron 渲染进程 / 浏览器标签、输入、剪贴板、webview 浮层与本地标题栏 | 提供 Web 前端与各插件 client bundle |
| 控制面 | 机器与工作区登记、生命周期状态机、隧道、插件 Plan/Apply、同步引擎、备份记录 | 提供认证 API、插件管理 API、运行态清单 |
| 数据面 | 不转发、不镜像工作区文件；不参与会话执行 | 全部 Agent 推理、工具、文件读写、终端、会话持久化 |
| 插件运行 | 只运行本插件（及本地原有插件） | 运行远端 profile 内全部插件（含从本地安装的插件） |
| 插件数据 | 本地插件的数据作为同步源 | 远端插件读写自己的远端数据 |

### 3.3 本地与远端插件的关系

- 本地 DSH 的插件清单是**来源目录**：本插件读取本地 profile 的 bundle/依赖清单，对每个插件给出「远端是否已装、版本是否一致、是否启用、能否安装」。
- 安装到远端后，远端 profile 的 `package.json`（`dependencies` + `dsh.profile.bundles`）中出现该插件，远端运行时加载其 Host 与 Client 部分。
- 本插件自身默认标记为「仅本地管理插件」，不参与批量安装到远端；如被手动装到远端，Host 入口检测到托管运行时标记（环境变量 `DSH_REMOTE_WORKSPACE_RUNTIME=1`）后只保留无副作用的诊断能力，不启动任何控制面。

### 3.4 关键决策记录

| 编号 | 决策 | 理由 | 被否方案 |
|---|---|---|---|
| D1 | v1 采用「远端 Web UI 经隧道在本地窗口渲染」 | DSH Client 与 Host 同源绑定（Cookie、`/plugins`、`/api`、WebSocket）；该路径有 `dsh-remote-explorer` 实证；插件层无需改 DSH 内核 | 本地 DSH Client 直连远端 Host：需要跨源 carrier、远端模块加载与双端插件图合并，属内核级改造，列为上游演进方向 |
| D2 | 远端使用完全隔离的托管根 `~/.dsh-remote-workspace/`（运行时 + 独立 `DSH_HOME` + 独立 agents 根），不读写远端原生 `~/.dsh` 与原生 DSH 安装 | 对标 VS Code Server（`~/.vscode-server/`）：远端服务端安装、扩展、服务端数据自成一体，与远端机器上用户自己的桌面前端安装互不共享、互不影响；卸载即删目录；版本、布局、迁移完全由本插件掌控 | 使用远端标准 `~/.dsh` + 专用 profile：会读取/写入远端原生 DSH 的凭据、技能与会话，存在并发冲突与误解共享语义的风险（初稿方案，已废弃） |
| D3 | 远端插件操作走远端自身的 `pluginManager` API，而不是本地 SSH 直接改远端 `package.json`/跑 pnpm | 复用远端 DSH 的锁、bundle 启用、构建审批、重启判定，行为与远端插件页一致；避免双真源 | SSH 直接 pnpm add + 改清单：需自行复刻启用/patch/审批逻辑，版本升级易漂移（仅作 API 不可用时的降级） |
| D4 | 远端运行时版本默认与本地 DSH 完全对齐 | 本地插件的 peer 范围、远端 API 形状都随 DSH 版本变化；对齐后 install 与 RPC 兼容性可预期 | 跟随远端已有 dsh 版本：需按版本做大量 API 适配 |
| D5 | 同步采用「Plan → Preview → Apply」+ 每文件基线哈希 + 变更前远端备份 + 失败回滚；冲突默认**保留远端**，可改选本地覆盖或逐项决定 | 数据/配置属于用户资产，必须可预览、可冲突判定、可恢复；默认不破坏远端已有内容 | 直接覆盖复制（无冲突感知、不可恢复）；默认本地覆盖（会静默覆盖远端改动） |
| D6 | 密钥类数据与敏感配置字段默认不同步，且不可被批量操作夹带 | 防止把 `secrets.json`、`.credentials.yaml`、含密码的插件配置悄悄复制到共享远端 | 「同步整个插件目录」：会把 secrets 一并带过去 |
| D7 | 本地管理 API 挂 `connection.fetch` 的 `/api` 认证通道 | 同源 + Cookie + Host/Origin 栅栏开箱即用，不暴露裸路由 | `webServer.register` 裸路由（需自行补鉴权，易漏） |
| D8 | 远端运行时默认在本地断开后保活，显式「停止远端运行时」才结束 | 与 VS Code Server 体验一致，重开秒连；远端运行时不依赖本地反向通道即可工作 | 本地退出即停（`dsh-remote-explorer` 默认）：复用差，但凭据代理模式下更安全；做成配置项 |
| D9 | 用户可选项集中在插件设置页（`settings.section`）：模型凭据来源、默认同步策略、默认冲突策略、批量模式、运行时/数据选项 | 不同远端网络与信任边界差异大；默认值安全，高级行为由用户显式选择 | 硬编码单一策略（无法兼顾隔离/内网/共享远端场景） |
| D10 | 批量「全部同步」默认只补齐缺失、保留远端多余插件；「与本地一致（含删除远端多余）」为显式可选项，需二次确认 | 符合 D5 的默认不破坏原则，同时保留镜像能力 | 批量同步隐式删除远端插件 |
| D11 | SQLite 数据文件走一致性快照导出（`VACUUM INTO` → 上传 → 原子替换 + 清理 sidecar），不直接复制活跃库文件 | `dsh-database-view` 等插件把连接/状态存在 SQLite；直接复制带 WAL 的活跃文件会撕裂数据 | 仅支持普通文件、跳过 SQLite（会漏掉重要插件的核心数据） |
| D12 | 每远程端一个窗口：优先桌面原生独立窗口（需上游多窗口桥）；当前版本桌面降级为主窗口内「浮层多标签」（每端独立 webview + 独立 partition，常驻不重载）；系统浏览器独立窗口作为可选；`machineId` 为窗口单例键 | 对齐 VS Code 每远端一个窗口的体验；DSH Desktop 0.3.0-rc.3 无插件可用的新建原生窗口能力（已核对 5.2.1），不能靠插件绕过 Electron 壳；浮层多标签在不改壳的前提下提供等价的每端独立视图与会话保活 | 继续单浮层（切换即销毁/重载，丢失各端并存）；或插件自起 Electron 进程（资源占用大、体验割裂） |

## 4. 远端运行时

### 4.1 对标 VS Code Server 的隔离模型

先说明「远端装了 VS Code Server、本地是 VS Code client 时是什么效果」，本插件按同一模型设计：

| VS Code Remote-SSH 的行为 | 本插件的对应设计 |
|---|---|
| 本地客户端首次连接时自动把 VS Code Server 装到远端 `~/.vscode-server/bin/<commit>/` | 本插件自动把 Node + `@deepseek-ai/dsh` + pnpm 装到远端 `~/.dsh-remote-workspace/runtime/<dsh-version>/` |
| 远端扩展装在 `~/.vscode-server/extensions/`，与本地 `~/.vscode/extensions/` 独立；本地扩展页对每个扩展提供「Install in SSH: host」 | 远端插件装在托管 home 的 `profiles/remote/`（`node_modules` + `package.json` + `dsh.profile.bundles`），与本地 profile 独立；本地「远程插件」页提供「安装到远程」，并可选择同步配置/数据 |
| 远端机器上用户自己装的 VS Code 桌面版及其扩展、设置照旧存在，Remote-SSH 不读取也不修改它们 | 远端原生 `~/.dsh`、原生 DSH 安装与 `~/.agents` 不被托管运行时读取或修改；本插件只操作 `~/.dsh-remote-workspace/` |
| 服务端版本随本地客户端 commit 固定；旧版本由客户端按需清理 | 运行时版本钉到本地 DSH 版本；升级后清理旧 `runtime/<version>/`（保留最近 N 个，运行中/被引用的受保护） |
| 远端机器级数据、workspaceStorage、扩展 globalStorage 都在 `~/.vscode-server/data/`，删除目录即卸载 | 托管 home（`home/`）包含完整独立的 `DSH_HOME`：`profiles/`、`sessions/`、`data/`、`.credentials.yaml`；完全卸载远端环境 = 停进程后删除 `~/.dsh-remote-workspace/` |
| 远端 server 与本地客户端之间是 SSH 隧道 + 令牌；多个本地窗口可连同一台 server | SSH 正向隧道 + 远端 launch token；同一远端账号的多个本地控制端共享同一托管根与运行时 |
| 远端 server 默认在连接断开后继续运行，由 VS Code 管理生命周期 | 远端运行时默认保活，显式「停止远端运行时」或空闲超时配置才结束 |

效果总结：远端是一套**自包含、版本化、可整体卸载**的 DSH Server；远端机器上原有的 DSH（如果有）完全不受影响，两边插件、配置、会话互不可见、互不干扰。与 VS Code 的唯一差别是：VS Code Server 内嵌在本地安装包里，本插件在首次连接时按本地 DSH 版本引导安装或上传运行时。

### 4.2 目录布局

```text
远端账号 home
├── .dsh/                                    # 远端原生 DSH 环境（不读取、不修改）
└── .dsh-remote-workspace/                   # 托管根（对标 ~/.vscode-server，0700）
    ├── runtime/<dsh-version>/               # 托管运行时：Node + @deepseek-ai/dsh + pnpm（0700）
    ├── home/                                # 托管 DSH_HOME（独立、自包含）
    │   ├── profiles/remote/                 # 托管 profile（web 模板初始化）
    │   │   ├── package.json                 # dependencies + dsh.profile.bundles
    │   │   ├── cordis.patch.yml             # 远端配置覆盖（配置同步写入目标）
    │   │   ├── node_modules/                # 远端插件安装位置
    │   │   └── data/<plugin>/               # profile 级插件数据
    │   ├── data/<plugin>/                   # home 级插件数据
    │   ├── sessions/                        # 会话历史
    │   ├── storages/  cache/  state/ ...    # DSH 标准分类目录
    │   └── .credentials.yaml                # 模型凭据（remote-native 模式由用户在远端窗口配置）
    ├── agents/                              # 独立 DSH_AGENTS_HOME（技能、全局 AGENTS.md）
    ├── run/remote.json                      # pid、远端端口、启动 URL（含 token，0600）、版本、owner
    ├── run/remote.lock                      # 启动/停止互斥锁
    ├── logs/runtime.log                     # 远端运行时 stdout/stderr
    ├── uploads/<opId>/                      # 本地打包上传的插件 tgz
    └── backups/<opId>/                      # 变更前快照 + manifest.json（文件、哈希、profile）
```

- 启动时注入的环境变量：`DSH_HOME=<remoteRoot>/home`、`DSH_AGENTS_HOME=<remoteRoot>/agents`、`PATH=<runtime>/bin:<managedPnpmBin>:$PATH`。
- 插件配置项（本地覆盖）：`remoteRoot`（默认 `~/.dsh-remote-workspace`）、`profileName`（默认 `remote`）。
- 可选设置「复用远端 `~/.agents` 技能目录」：默认关闭；开启后把 `DSH_AGENTS_HOME` 指向远端 `~/.agents`，让远端窗口直接看到该账号已有技能（见设置页 6.5）。

### 4.2 运行时来源与版本对齐

- **目标版本** = 本地 DSH 版本（从本地运行时 `@deepseek-ai/dsh/package.json` 或 `DSH_CLIENT_VERSION` 读取；可在插件设置中按机器覆盖）。
- **Node 要求**：DSH 0.4.0-rc.1 的 engines 为 `^24.22.3 || >=26.13.1`；其桌面安装包内置 Node 24.22.3、pnpm 11.28.5。远端 Node 不满足时安装托管 Node（优先镜像源；校验 SHASUMS256）。
- **查找顺序**：只用托管运行时 `runtime/<targetVersion>/dsh`；存在且版本匹配直接复用，否则安装到托管目录。不复用远端 PATH 上的 `dsh`（其模块解析、profile 与数据位置不一定在我们的托管根内，破坏隔离）。
- **旧版本清理**：升级到新 `targetVersion` 并验证可用后，清理旧 `runtime/<version>/`，默认每台机器保留最近 2 个版本；正在运行或被 `run/remote.json` 引用的版本受保护。
- **pnpm**：远端插件安装依赖 pnpm（版本跟随本地 DSH 运行时 `versions.json`，如 11.28.5）；缺失时安装到托管目录并注入 PATH。
- **安装策略**（设置页 `runtime.installStrategy`）：
  - `auto`（默认）：远端在线时远端直接下载安装 Node/DSH/pnpm 到托管目录；`existing` 条件可用时复用远端现成 Node + 内网 npm 源；
  - `existing`：不回写远端系统目录，用远端已有 Node（绝对路径）+ 指定 npm registry，把 dsh/pnpm 装进托管目录；
  - `upload`：远端无公网/内网时，由本地准备运行时包（Node + dsh + pnpm）或插件 tgz，经 SFTP 上传后在托管目录展开/安装。
- 安装与上传文件权限：目录 `0700`，run 与上传物 `0600`；不写远端 `~/.npm`（使用托管前缀/独立 store）。

### 4.3 托管 home 与 profile 初始化

首次对某台机器连接时：

1. 创建托管根骨架：`remoteRoot/`、`runtime/`、`home/`、`agents/`、`run/`、`logs/`、`uploads/`、`backups/`（`0700`）。
2. 检查 `home/profiles/remote/package.json` 是否存在；不存在则以 `DSH_HOME=<remoteRoot>/home` 用 web 模板初始化：
   `<dshBin> --profile remote --from-default-profile web --dump-config`（惰性初始化，不真正监听端口；超时 300s）。
3. 校验 `dsh.profile.bundles` 包含 `dsh-base` 与 `dsh-web-app`，缺失则报 `PROFILE_INIT_FAILED`。
4. 后续运行时启动都带 `--profile remote`，所以远端 `pluginManager` 天然作用于托管 profile，无需在本地猜文件路径。

### 4.4 启动协议

启动前本地先为这台机器分配并持久化本地隧道端口 `localPort`（仅监听 `127.0.0.1`），因为远端启动参数需要信任这个 authority：

```text
DSH_HOME=<remoteRoot>/home DSH_AGENTS_HOME=<remoteRoot>/agents \
PATH=<runtimeBin>:<managedPnpmBin>:$PATH \
  <dshBin> --profile remote --host 127.0.0.1 --port 0 --no-open \
           --trusted-host 127.0.0.1:<localPort>
```

- 凭据按设置页选择的模式额外注入（`remote-native` 不注入；`local-env` 注入本地密钥环境变量；`local-proxy` 先建立反向隧道并注入占位凭据/路由，见 4.6）。
- 主机配置里的**自定义环境变量**（键→值，如 `NODE_OPTIONS=--report-exclude-network`）并入启动环境：仅注入远端 DSH 运行时进程（不影响安装阶段与本地宿主）；插件管理的凭据/代理/npm 源变量优先，`DSH_HOME` / `DSH_AGENTS_HOME` 为保留键禁止自定义；键需匹配 `[A-Za-z_][A-Za-z0-9_]*`。其集合记录在 `run/remote.json` 的 `envVars`，与主机配置不一致时下次连接自动重启远端运行时。
- **远程连接**（`machine-config.json` 的 `remoteConnection`，SSH 与 WSL 主机）：开启后把托管 DSH 的 `--host` 从 `127.0.0.1` 改为所选远端网卡的一个 IPv4 或 IPv6 地址、`--port` 改为配置端口（留空默认 `3080`），可选对外地址（IPv4/IPv6/域名）不同时追加 `--public-url http://<对外地址>:<端口>` 与对应 `--trusted-host`（IPv6 使用 `[地址]:端口`）；本地访问仍走 SSH 隧道，但远端目标改为绑定地址，并保留本地隧道的 `127.0.0.1:<localPort>` 信任项。启动目标记录在 `run/remote.json` 的 `remoteConnection`，变化会触发运行时重启。该功能为明文 HTTP，无 TLS/反向代理，默认关闭。WSL 下由于 Windows 到 WSL 的本地转发只覆盖回环，非回环目标通过分发版内的一次性 TCP 中继（监听 WSL 回环随机端口，转发到所选 IP:端口）访问，随隧道复用和关闭生命周期释放。读取网卡时若当前没有活动连接则临时建立 SSH/WSL transport，用 POSIX `ip`/`ifconfig` 读取后立即关闭；已连接且运行时可用时仍由托管 Node 执行 `os.networkInterfaces()`。添加主机表单的「高级」区域也可配置该功能，添加前读取网卡会用表单当前的 SSH 主机/用户/认证参数建立一次性连接（密码只用于本次探测、不落盘），添加成功后配置写入 `machine-config.json`。
- 以分离会话方式启动（`setsid` + stdio 重定向到 `logs/runtime.log`），通过 SSH exec 读取日志/输出直到出现形如 `dsh web: http://127.0.0.1:<remotePort>/?token=<launchToken>` 的启动行（冷启动超时如 180s）；解析 `remotePort` 与 token。
- 原子写 `run/remote.json`（`0600`）：`{ pid, version, remotePort, localPort, launchUrl, startedAt, owner, container, proxyPort?, npmRegistry?, envVars?, credentialMode? }`。token 不写本地日志、不出现在界面。
- 健康检查：经隧道 `GET /`（带 token）应得 303 + `Set-Cookie`；随后 `POST /api/pluginManager/listBundles` 验证 API 可用。
- **复用**：`run/remote.json` 存在、pid 存活、版本等于目标版本、`localPort` 与凭据模式相同 → 直接复用，不重启；`localPort`/版本/凭据模式变化 → 走停止再启动；`localPort` 被占且无法释放 → 提示 `TUNNEL_PORT_IN_USE` 并允许在机器设置里改端口（会触发运行时重启）。
- **连接时保留运行中运行时**（主机配置 `keepRunningRuntime`，默认关闭）：开启后，连接前先读取 `run/remote.json` 并检查 pid；若远程运行时正在运行，则直接连接到该实例而不调用停止/启动。连接按其 `version` 解析实际运行时路径，跳过会改写运行实例配置的模型提供商同步与远程连接绑定校验；本地隧道使用实例记录的 `localPort`，并按 `run.proxyPort` / `run.credentialProxyPort` 重建该实例启动时使用的反向隧道（端口无法恢复时记录警告但不重启实例）。凭据来源、网络代理、环境变量、远程连接、运行时版本等需重启生效的配置改动，需先手动停止运行时并在下次连接时生效。`localPort` 被占用时只报错，不会停止保留中的运行时。
- **并发**：远端 `run/remote.lock` 用目录/文件锁串行化多控制端启动；后到者等待后加入同一运行时（读取 run 文件）。
- **停止**：先 TERM 再 KILL（超时如 10s），清理 run 文件；停止前不删除远端数据。
- **保活**：关闭远端窗口/本地插件卸载只关隧道，不默认停远端（D8）；可选「空闲超时自动停止」与「本地退出时停止」配置。

### 4.5 生命周期状态机

```mermaid
stateDiagram-v2
  [*] --> Disconnected
  Disconnected --> Checking: 点击连接/打开工作区
  Checking --> Provisioning: 缺少兼容 Node/DSH/pnpm
  Checking --> Starting: 已有可用运行时
  Checking --> Failed: SSH/主机密钥/平台错误
  Provisioning --> Starting: 运行时与 profile 就绪
  Provisioning --> Failed: 安装/上传失败
  Starting --> Tunnelling: 解析到 token URL 并通过健康检查
  Starting --> Failed: 启动超时/退出
  Tunnelling --> Connected: 本地监听与转发建立
  Connected --> Connected: 远端窗口打开/关闭（隧道与运行时保留）
  Connected --> Tunnelling: 隧道断开后重建
  Connected --> Stopping: 停止远端运行时
  Tunnelling --> Stopping: 停止远端运行时
  Stopping --> Disconnected: 进程退出并清理 run 文件
  Failed --> Checking: 重试
  Failed --> Disconnected: 取消
```

### 4.6 模型凭据策略（设置页可选）

| 模式（设置页选项） | 行为 | 默认 | 阶段 |
|---|---|---|---|
| `remote-native` | 远端运行时使用托管 home 自己的凭据：用户在远端窗口的 Models 设置写入 `home/.credentials.yaml`，或启动时注入远端侧自有环境变量 | 可选 | v1 |
| `local-env` | 启动远端运行时经 exec 注入本地读取到的模型密钥环境变量（只存在远端进程环境，不落盘），界面明确提示；每次重启重新注入 | 可选 | v1 |
| `local-proxy` | SSH 反向隧道 + 本机代理把模型请求代理回本地并注入真实凭据（API Key 或本地 DeepSeek 账号 token），真实凭据不出本机；托管 home 只保留占位凭据与指向反向端口的 baseURL 重定向（与 `dsh-remote-explorer` 的路径路由代理同构）；同时把本地 `agent-default-model` 镜像到远端 profile（`deepseek-account` 映射为 `deepseek-official`） | 默认 | v1（已实现） |

因为远端 `DSH_HOME` 完全隔离，默认的 `local-proxy` 通过反向隧道把模型请求代理回本机并注入真实凭据（真实凭据不出本机，支持 API Key 与本地 DeepSeek 账号登录）；`local-env` 可显式选择，把本地解析到的 API Key 环境变量在启动远端运行时注入（不落盘，仅 API Key）；`remote-native` 不会自动读取远端用户 `~/.dsh/.credentials.yaml`，需在远端窗口的 Models 设置中配置。

配置同步不包含核心模型配置条目；本地默认模型选择（`agent-default-model`，含 `reasoningEffort`）在 `local-env` / `local-proxy` 模式下由插件镜像到远端 profile（账号路由 `deepseek-account` 映射为持有注入凭据的 `deepseek-official`，切回 `remote-native` 时恢复远端原有选择）。

#### 4.6.1 本地 DeepSeek 账号与模型选择提供给远端（`local-proxy` 扩展）

**背景**：DSH 本地登录有两种互不相通的凭据——API Key（`.credentials.yaml` 的 `refs.DEEPSEEK_API_KEY`，`deepseek-official` 路由，请求头 `x-api-key`）与 DeepSeek 账号登录（`records['deepseek-account-platform/default']`，`deepseek-account` 路由，请求头 `x-dsh-auth-token`）。此前 `local-env` / `local-proxy` 只解析 API Key，纯账号登录的本机在远端没有可用模型；且本地 `agent-default-model` 选择未同步，远端恒用模板默认 `deepseek-official/deepseek-flash`（无 `reasoningEffort`）。本扩展把账号登录与本地默认模型接入现有 `local-proxy` 反向隧道，真实凭据仍不出本机。

**DSH 0.3 事实（实现依据）**：

- 账号 grant：`.credentials.yaml` 的 `records['deepseek-account-platform/default']` = `{ kind: 'grant', payload: { version: 1, token, issuer } }`；无 refresh token，推理 401 时账号服务 `rejectToken()` 删除本地记录并登出。
- 账号推理：请求头 `x-dsh-auth-token: <token>` + `x-client-platform` / `x-client-version`；账号服务只在请求目的 origin 等于 `inferenceOrigin`（默认 `https://api.deepseek.com`）时释放 token，并拒绝 `dsh_mock_*` token 与 loopback issuer；Messages 端点与 API Key 路由相同：`<baseURL>/v1/messages`（默认 baseURL `https://api.deepseek.com/anthropic`）；账号模型目录来自 `https://api.deepseek.com/models`。
- API Key 路由 `deepseek-official`：ref `DEEPSEEK_API_KEY` → `x-api-key`；内置模型目录 `deepseek-flash`、`deepseek-v4-pro`；baseURL 源站不是 `https://api.deepseek.com` 时不跟随 `/models`。
- 远端托管 profile（`web` 模板）同时挂载两条路由，默认 `agent-default-model: deepseek-official/deepseek-flash`。

**凭据解析（`src/host/credential/local-credentials.ts`）**：

1. `DEEPSEEK_API_KEY`：本地 `.credentials.yaml` refs → 进程环境变量 → `$DSH_HOME/.env`；
2. 无 API Key 时回退 `records['deepseek-account-platform/default']`：要求 `kind === 'grant'`、`payload.version === 1`、token 非空且不以 `dsh_mock_` 开头、issuer 为 http(s) 且非 loopback；
3. 两者都有时按本地默认模型路由偏好选择：`agent-default-model.provider === 'deepseek-account'` 优先账号 token，否则优先 API Key；
4. 账号凭据头：`x-dsh-auth-token` + `x-client-platform: web` + `x-client-version: <本地 DSH 版本>`（`paths.dshVersion`）。

**本机代理（`src/host/credential/proxy.ts`，`/deepseek/*`）**：

- 远端仍以 `deepseek-official` 路由承载：环境注入占位 `DEEPSEEK_API_KEY` 与 `DEEPSEEK_BASE_URL=http://127.0.0.1:<反向端口>/deepseek`；代理按上面规则实时解析本地凭据并替换占位认证头（`x-api-key` / `authorization` / `x-dsh-auth-token` / `x-client-*` 等远端带来的头一律剥离），再转发到本地上游（`DEEPSEEK_BASE_URL` 或官方端点）；
- 账号 token 只允许发往官方源站：目标 origin ≠ `https://api.deepseek.com`（可经构造参数 `inferenceOrigin` 覆盖，默认官方）时直接返回 502 `accountOrigin`，绝不外发 token；
- 每次请求重新读取本地凭据与本地默认模型路由：本地重新登录换新 token 后无需重连即生效；本地登出（记录被删）后代理随即返回 502 `noCredential`；
- 远端 `deepseek-account` 路由仍无凭据（模型为空），远端模型列表为 `deepseek-official` 内置目录 `deepseek-flash` / `deepseek-v4-pro`（代理 baseURL 非官方源站，不跟随 `/models`）。

**默认模型镜像（`src/host/model-providers.ts`）**：

- `readLocalDefaultModel()` 读取本地 `agent-default-model`（profile patch 先、home patch 覆盖，保持 last-wins）；
- `local-env` / `local-proxy` 连接时由 `syncRemoteModelProviders()` 把该行写入远端 profile `cordis.patch.yml`：`provider` 映射 `deepseek-account → deepseek-official`（持有注入凭据的远端路由），其余 provider（`deepseek-official`、第三方 `llm-pi-ai` id）原样保留，同时保留 `model` 与 `reasoningEffort`；
- 备份与幂等：原远端 `agent-default-model` 的 `config`（无则 `null`）记录在远端 `run/model-providers.json` 的 `defaultModel` 字段，与第三方 provider 的 `injected` 一起原子更新；内容未变化时不写文件、不触发运行时重启；切回 `remote-native` 时恢复原远端行（原来没有则删除该行），状态清空即删除状态文件；
- `remote-native` 不注入默认模型（远端自行管理）。

**模式对照（本次扩展后）**：

| 内容 | `remote-native` | `local-env` | `local-proxy`（默认） |
|---|---|---|---|
| DeepSeek API Key | 远端自有 | 本机 ref/env/.env → 进程环境 | 本机代理注入 `x-api-key` |
| DeepSeek 账号登录 | 不支持（远端 loopback 回调经隧道不可达） | 不支持（token 不落远端） | **支持**：本机代理注入 `x-dsh-auth-token` |
| 第三方 provider（`llm-pi-ai`） | 远端自有 | 配置注入 + key 走启动环境 | 配置改写 baseURL + 代理注入 key |
| 本地默认模型（`agent-default-model`） | 不干预（恢复远端原值） | 镜像到远端 | 镜像到远端（账号路由 → `deepseek-official`） |

**限制**：

- 账号 token 无刷新机制：失效/被拒后远端模型调用 401，需本地重新登录；本地登出后代理无可用凭据；
- 账号 `/models` 中若出现内置目录之外的新模型，远端不可见（远端走内置目录）；
- `local-proxy` 依赖本机 DSH 保持运行，断开隧道即不可用（沿用既有约束）；
- 本地 `DEEPSEEK_BASE_URL` 指向非 `https://api.deepseek.com` 的自定义上游时账号 token 不可用（代理 502 `accountOrigin`；API Key 不受此限制）。

**代码与测试映射**：

- 宿主：`src/host/credential/local-credentials.ts`（账号/API Key 解析与偏好）、`src/host/credential/proxy.ts`（账号头注入、源站校验、`inferenceOrigin`/`dshVersion` 构造参数）、`src/host/model-providers.ts`（`readLocalDefaultModel`、`remoteDefaultModelProvider`、默认模型镜像/还原）、`src/host/service.ts`（凭据状态/连接日志/门槛、代理构造、默认模型同步传参）、`src/shared/types.ts`（`CredentialStatus.kind` 增加 `'account'`）；
- 客户端：`src/client/WorkspacesView.tsx`（账号警告仅 `local-env` 显示）与中英文 locale（凭据提示、不可用/账号来源文案）；
- 测试：`test/model-providers.test.mjs` 新增 4 组用例——`readLocalDefaultModel` 合并、默认模型镜像/还原、`resolveLocalDeepSeekCredential` 账号回退/偏好/防护、`LocalCredentialProxy` 账号头注入与源站校验。

### 4.7 WSL 远端（`wsl.exe` 传输）

本地 DSH 运行在 Windows 时，把本机 WSL 分发版作为远端目标，**无需在 WSL 内配置 sshd**（对标 VS Code Remote-WSL）。

- **发现**：`listWslDistros()` 在 `win32` 下执行 `wsl.exe --list --quiet`（带 5s 缓存；兼容 `WSL_UTF8=1` 的 UTF-8 输出与旧版 UTF-16LE 输出），每个分发版生成 `id=wsl:<distro>`、`source='wsl'` 的机器条目，UI 显示为 `WSL · <distro>`；非 Windows 环境不出现。每台 WSL 机器与 SSH 主机共用同一套 `machine-config`（npm 网络配置、镜像源、Node 下载源、凭据来源）。
- **传输抽象**：`src/host/transport.ts` 定义统一的 `RemoteTransport`（`exec` / `execChecked` / `sftp` / `forwardOut` / `forwardIn` / `unforwardIn` / `end`）；`SshTransport` 与 `WslTransport` 各自实现，运行时/同步/插件/隧道代码不再区分 SSH 与 WSL。
- **执行与文件**：`WslTransport` 通过 `spawn('wsl.exe', ['-d', distro, '--', 'sh', '-s'])` 把脚本从 stdin 喂给分发版内 `sh`，stdout/stderr 按上限截断并做 UTF-16/UTF-8 自动解码；`WslFs` 用 `base64`/`stat`/`mv`/`rm` 等 shell 命令实现与 SFTP 同形的文件接口（`readFile`/`writeFile`/`putFile`/`stat`/`readdir`/`mkdir`/`unlink`/`rename`/`chmod`）。托管根仍是分发版内 `~/.dsh-remote-workspace/`。
- **探测细节**：`probeRemote` 在查找 node/npm/curl 前过滤 `/mnt/<盘符>` 的 Windows PATH 条目，避免 WSL 的 `appendWindowsPath` 让探测误选 Windows `.exe`（例如 Windows 的 node 或 curl.exe）。WSL1/WSL2 均按 Linux 处理（如可用，推荐 WSL2）。
- **Windows → WSL（本地隧道）**：远端 DSH 仍只监听 WSL 内 `127.0.0.1:<remotePort>`；Windows 侧 `forwardOut` 直接连 `127.0.0.1:<remotePort>`，依赖 WSL 的 localhost 转发（`localhostForwarding`，默认开启；WSL1 共享网络栈亦适用）。本地监听 `127.0.0.1:<localPort>`、`--trusted-host 127.0.0.1:<localPort>` 与认证流程不变。
- **WSL → Windows（反向隧道）**：默认 NAT 模式下 WSL 访问 Windows 回环不可靠且受 Windows 防火墙限制，因此 `forwardIn` 不依赖 WSL→Windows 出站连接，而是：
  1. 在分发版 `run/wsl-relay.cjs` 写入中继脚本（由托管/系统 Node 执行），helper 监听 WSL 内 `127.0.0.1:<port>`；
  2. Windows 侧经同一 WSL localhost 转发连入该端口并完成 token 握手（`DRW_RELAY_CTRL`/`DRW_RELAY_OK`）；
  3. helper 用 9 字节帧头（type=OPEN/DATA/CLOSE + u32 channelId + u32 length）在单条控制连接上复用多个远端本地连接，Windows 侧 `RelayController` 还原为 `MuxChannel`（Duplex + `close()`）交给现有 `ReverseForward`/`RemoteProxyTunnel`。
  因此「隧道到本地网络」与 `local-proxy` 凭据模式在 WSL 下无需额外防火墙放行或端口代理，远端环境变量仍指向 `127.0.0.1:<port>`。
- **中继 Node 引导**：连接流程先取 `$HOME`、做平台探测；若 WSL 机器启用了 tunnel 或 `local-proxy`，在建立反向隧道前调用 `ensureNode` 准备中继用 Node（不打印复用日志）：已有兼容系统 Node → 复用；tunnel 模式下缺失时由本地（Windows）下载 Node 压缩包经 `putFile` 上传解压（此时远端尚无 Node/反向隧道），其余情况仍走远端 curl；下载源按主机配置的 `nodeMirror` 优先（见 7.2）。随后 `ensureRuntime` 复用同一 Node 安装 DSH/pnpm。`configureRelay` 将 Node 路径与脚本路径交给传输层。
- **不变部分**：profile 初始化、启动/停止/复用判定、run 文件、插件 npm 安装、配置/数据同步、备份与 i18n 全部复用既有实现；`MachineInfo.source` 增加 `'wsl'`（WSL 条目不可在 UI 删除，随 `wsl.exe` 列表变化）。

## 5. 隧道与本地渲染

### 5.1 正向隧道

- 本地监听 `127.0.0.1:<localPort>`，每条连接经 ssh2 `forwardOut` 连到远端 `127.0.0.1:<remotePort>`；HTTP 与 WebSocket 升级流量原样透传（`/api/remote.mux` 等）。
- 隧道只绑回环地址；`localPort` 按机器持久化，重连保持稳定。
- 断线检测：监听 socket 出错或远端进程退出 → 状态回到 `Failed`/`Tunnelling`，本地窗口显示重连提示；运行中重连不影响远端会话。

### 5.2 窗口形态：每远程端一个窗口

目标体验：**每个远程端一个独立窗口**（对标 VS Code「Open in New Window」——每个远端窗口各自独立，本地主窗口保留管理页不被覆盖）。窗口实例键默认是 `machineId`：一台机器一个远端窗口，窗口内可通过远端 UI 切换该机器下的工作区；预留 `workspaceId` 作为实例键以支持「每个工作区独立窗口」的后续扩展。对同一 `machineId` 再次执行打开：聚焦已有窗口/标签并切换，不重复开窗（单例）。

受当前 DSH 桌面壳能力限制（见 5.2.1），窗口形态分三层，由能力探测 + 设置页决定：

| 形态 | 效果 | 可用条件 | 选择优先级 |
|---|---|---|---|
| `app-window` 桌面原生独立窗口 | 每个远程端一个独立 Electron `BrowserWindow`，与主窗口并列；主窗口继续显示本地「远程工作区」管理页 | 需要 DSH Desktop 多窗口桥（5.2.1）；当前 0.3.0-rc.3 不具备 | 能力存在时 `auto` 首选 |
| `overlay` 主窗口内浮层多标签 | 不新开系统窗口；主窗口内以整窗浮层显示远端 UI，顶部带「远程端标签栏」：每个远程端一个常驻标签（独立 webview + 独立 partition），可切换/关闭；本地管理页始终可一键返回 | 当前桌面版本即可用（`dshDesktop.browser` 租约 + `<webview>`） | 无 `app-window` 时 `auto` 的桌面默认降级 |
| `external-browser` 系统浏览器窗口 | `window.open(url, '_blank', 'noopener')`（桌面端由壳转交 `shell.openExternal`）在默认浏览器打开：每个远程端一个 OS 浏览器窗口，与 DSH 主窗口完全独立，可并排/多屏 | 任意环境；受浏览器弹窗拦截与 Cookie 罐约束（5.3） | 用户显式选择（打开方式下拉或设置页） |

**桌面浮层多标签（`overlay`，当前版本的实际默认）**：

1. 每个远程端（`machineId`）首次打开时通过 `window.dshDesktop.browser.acquire('dsh-remote-workspace:<machineId>')` 获取 `{ lease, partition }`，创建独立的 `<webview>`；同一远程端复用该 webview，**切换标签不销毁、不重载**，远端会话/终端/输入状态保留（keep-alive）。
2. 浮层顶部是两级本地 DOM（不进入远端页面）：全局标题栏（当前工作区名、连接状态、`返回本地管理页`、`断开隧道`、`停止远端运行时`）与远程端标签栏（每远程端一个标签：`工作区名 · 机器名 · 状态点 · 关闭`，`+` 可打开其他远程端）。
3. 用 `loadURL('http://127.0.0.1:<localPort>/?token=<launchToken>')` 加载远端 UI；附首屏渲染看门狗（`#root`/`#app` 出现子元素视为渲染成功，超时显示可重试错误）。
4. 拦截新窗口请求：同源导航留在该远程端 webview 内，跨站链接交给系统浏览器。
5. 关闭某个远程端标签：释放该端 lease、仅移除本地视图，**保留隧道连接与远端运行时**（从主机卡片重新打开即时恢复）；显式「断开」才会关闭隧道并自动关闭该机器的浮层标签（默认保留远端运行时），「停止远端运行时」成功后也会关闭对应标签。`返回本地管理页` 只隐藏浮层，不关闭标签与隧道。
6. 桥接口不可用（非桌面或接口变更）时降级为 `external-browser` / 新标签页。

**桌面原生独立窗口（`app-window`，有上游能力时的首选）**：能力探测 `typeof window.dshDesktop?.windows?.open === 'function'` 后启用——每远程端一个独立窗口（标题 `工作区 — 机器`，独立 partition）；打开第二个远程端就是第二个窗口；关闭窗口默认只关隧道（保活远端）；主窗口不再被遮挡。工作区卡片的「打开」旁提供下拉：`在新窗口打开` / `在系统浏览器窗口打开` / `在主窗口浮层打开`。

**浏览器端（本地 Web UI 被浏览器打开时）**：默认 `window.open(url, '_blank', 'noopener')` 新标签页；用户选「独立窗口」时用 `window.open(url, '_blank', 'popup,width=1280,height=820')` 申请弹出窗口（可能被浏览器拦截，需允许）；用户也可把标签页拖成独立窗口。

**打开行为约定**：
- 卡片主按钮「打开」= 按设置页 `window.mode`（默认 `auto`）解析出的形态打开；同一 `machineId` 单例，已存在则聚焦并切换。
- 「打开方式」下拉（显式选择本次打开形态，不改变默认设置）：`默认`、`在系统浏览器窗口打开`、`在主窗口浮层打开`；`app-window` 可用时增加 `在新窗口打开`。

#### 5.2.1 桌面原生多窗口能力缺口与建议上游契约

已核对 DSH Desktop 0.3.0-rc.3：
- 主进程启动时只创建一个主 `BrowserWindow`；`webviewTag` 仅主窗口启用。
- 预加载桥 `window.dshDesktop` 只暴露 `browser.acquire/release/onOpenRequested`（当前窗口内的 webview 租约）、`fileActions`、`fileDrag`、`keyboard`、`textures` 等，没有创建窗口的入口。
- 主窗口 `setWindowOpenHandler` 对 `http/https` 一律 `shell.openExternal(url)` 并 `deny`，所以页面里的 `window.open` 只能打开系统浏览器，不能生成应用内新窗口。
- 插件宿主运行在 DSH 的 Node 运行时而非 Electron 主进程，插件侧无法直接 `new BrowserWindow`。

因此 `app-window` 需要 DSH Desktop 上游提供多窗口能力（本插件做能力探测与适配，不绕过壳）。建议最小契约（供上游评审）：

```ts
window.dshDesktop?.windows?.open({
  key: string,              // 幂等键，如 'dsh-remote-workspace:m-xxx'；同 key 已存在则聚焦返回
  title: string,
  partition: string,        // 独立 session partition
  url?: string,             // 直接加载受限 URL（https/http 白名单）
  route?: { path: string; query?: Record<string, string> }, // 或加载本地应用壳页面（推荐，复用主题/插件标题栏）
  width?: number,
  height?: number,
}): Promise<{ windowId: string; focused: boolean }>
window.dshDesktop?.windows?.focus(windowId: string): Promise<void>
window.dshDesktop?.windows?.close(windowId: string): Promise<void>
window.dshDesktop?.windows?.list(): Promise<Array<{ windowId: string; key: string; title: string }>>
```

新窗口由主进程按受控配置创建：`contextIsolation`/`sandbox` 开启、`nodeIntegration` 关闭、`webviewTag` 仅对本地壳页面开启、独立 `partition`、导航限制沿用 `browser` 租约的白名单规则；与主窗口共享主题与快捷键但不共享 `webContents`。在该能力落地前，桌面端以 `overlay` 多标签作为等价降级：每个远程端仍是独立 webview + 独立 partition 的常驻视图，只是同处一个 OS 窗口。

### 5.3 认证与 Cookie 隔离

- 本地宿主是远端 API 的调用方：启动后立即用 token 走 `GET /?token=` 换取 Cookie 并仅保存在本地宿主进程内存（用于 `POST /api/pluginManager/*` 等 RPC）。
- 远端窗口加载 `http://127.0.0.1:<localPort>/?token=<token>`，远端校验后 303 跳转去掉 token，后续同源 Cookie 访问。
- 桌面端每个机器使用独立 webview `partition`，多机器并行互不干扰。
- 浏览器端受同主机名（`127.0.0.1` 不同端口）共享 Cookie 罐约束：DSH 的一次 token 交换会清理同请求中其他 authority 的旧 Cookie（保留最近 16 个）。因此浏览器模式建议同时最多打开少量远端窗口；文档中说明该限制（桌面端无此问题）。
- token 与 Cookie 不写日志、不进 Plan/操作记录、不出现在本地 API 响应里（本地 API 只在 `POST /machines/:id/open` 的响应里给本机窗口返回隧道 URL，且要求同源已鉴权）。

### 5.4 反向通道（凭据代理与可选状态胶囊）

- `local-proxy` 凭据模式（主机「配置...」可选，见 4.6 / 6.5）需要一条 SSH 反向隧道：远端运行时把模型请求发到远端回环上的反向代理端口 → 经 SSH 反向转发回本机代理 → 本机代理注入真实凭据并按供应商路由到上游（与 `dsh-remote-explorer` 的 `/r/<provider>` 路径路由同构）。真实凭据不出本机；远端只拿到占位 token 与重定向后的 baseURL。当前实现：远端启动时注入占位 `DEEPSEEK_API_KEY` 与 `DEEPSEEK_BASE_URL=http://127.0.0.1:<反向端口>/deepseek`，反向隧道端口与占位 token 记录于远端 `run/remote.json`（0600）；本机代理按本地 DSH 凭据解析顺序（`.credentials.yaml` refs → 环境变量 → `$DSH_HOME/.env`）实时读取 DeepSeek API Key，无 API Key 时回退到本地 DeepSeek 账号登录记录（`deepseek-account-platform/default`，以 `x-dsh-auth-token` + `x-client-platform`/`x-client-version` 发往 `https://api.deepseek.com` 源站），并跟随本地默认模型路由选择（`deepseek-account` 优先账号 token），转发到本地 `DEEPSEEK_BASE_URL`（默认官方端点）。账号 token 注入、默认模型镜像与限制细节见 4.6.1。
- 反向端口与占位 token 每台机器固定，写入托管根 `run/`（`0600`），仅回环可达。`local-proxy` 模式启用时本地宿主必须保持运行（隧道断开后远端模型调用失败，重连即恢复）。
- 非凭据模式下 v1 不建立任何反向端口：插件管理与远端 API 调用都走正向隧道；「返回/停止」在桌面端属于本地标题栏（浮层或原生独立窗口，见 5.2）。
- 可选的「远端状态胶囊」（v1.1）：往远端托管 profile 安装一个轻量伴随包（类似 `dsh-remote-explorer` 的 handoff bundle），远端页面经反向管理通道显示「返回本地管理页 / 关闭 / 停止」胶囊。

## 6. 本地管理页面

### 6.1 入口与信息架构

- Client 插件通过 `slots` 注册：
  - `sidebar.panellist`：图标入口「远程工作区」（`order` 在插件页之后，如 30），`label` 走 locale。
  - `main` keyed slot：面板 id `dsh-remote-workspace`，点击入口时 `ctx.layout.selectPanel('dsh-remote-workspace')`。
  - `settings.section`（及 `settings.section.icon`）：本地 DSH 设置中的「远程工作区」配置页（见 6.5），对标 `dsh-database-view` 的设置页注册方式。
- 面板内两个页签：**工作区**、**远程插件**（顶部机器选择器在「远程插件」页签内）。
  - 文案通过 `locale` 服务注入 DSH 支持的全部语言词典（zh / en / ja / es / fr / de / ru / pt），跟随 DSH 语言设置；宿主侧按 `x-drw-locale` 请求头（工具/命令使用系统语言）选择词典并回退英文，插件 `locale/*.json` 元数据同步覆盖。

```mermaid
flowchart TD
  NAV["侧栏入口：远程工作区"] --> PANEL["主面板：dsh-remote-workspace"]
  SET["DSH 设置 → 远程工作区<br/>凭据来源 · 默认同步/冲突策略 · 运行时 · 数据"] --> PANEL
  PANEL --> WS["页签 1：工作区"]
  PANEL --> RP["页签 2：远程插件"]
  WS --> W1["机器列表（~/.ssh/config + 手动登记）"]
  WS --> W2["远程工作区卡片：打开 / 编辑 / 删除 / 日志"]
  WS --> W3["新建工作区向导：选机器 → 远端目录浏览 → 命名"]
  RP --> R1["机器选择器 + 连接状态"]
  RP --> R2["本地已安装插件列表：逐项操作 / 批量操作"]
  RP --> R3["仅远端安装的插件（可折叠）"]
  RP --> R4["计划预览对话框：配置 diff · 数据文件 · 冲突 · 敏感项"]
  RP --> R5["执行进度 / 备份恢复"]
```

### 6.2 工作区页签（仅维护主机）

- **机器**：解析 `~/.ssh/config` 的 `Host` 别名（只读展示）+ 手动登记（host、port、user、私钥路径）；卡片展示状态徽标（未连接 / 检查中 / 准备运行时 / 启动 / 建立隧道 / 已连接 / 失败）、地址与本地/远端端口、DSH 版本；操作：`连接` / `重试连接`、`断开`、`停止远端运行时`、`打开远端窗口`，手动登记机器可`移除`。主机卡片支持按住标题旁的手柄拖动排序，也支持手柄聚焦后 `↑`/`↓` 移动；顺序写入本机 `host-order.json`，未记录的新主机按发现顺序排在末尾，隐藏主机保留在隐藏区域内各自的顺序。
- **不维护本地工作区登记**：没有「新建远程工作区」表单和本地工作区文件；工作区只存在于远端 DSH。连接成功后读取远端 `$DSH_HOME/storages/workspace.json`（SFTP），在主机卡片中列出远端已有工作区（标题、路径、会话数），点击`打开`即打开该主机的远端窗口（每台机器单例标签/窗口，聚焦已有）。DSH 0.4 的存储为 v3：`tables.workspaces[id].defaultEnvironmentId` 指向 `tables.environments[envId]`，主目录取 `resources` 中第一个 `{ kind: 'dir', path }`；解析同时保留 0.3（v2）直接读取 `workspace.path` 的回退。
- 未连接时只显示「连接后显示远端已有的工作区。」；读取失败提供重试；远端暂无工作区时提示在远端窗口的 Workspaces 中添加。

### 6.3 远程插件页签

顶部：机器下拉（显示连接状态；未连接时提供「连接」）+ `刷新` + `全部同步…`。该「连接」只建立连接以读取远端插件状态，不自动打开远端窗口/标签页。

**「本地已安装插件」列表**（数据来自本地 `pluginManager.listBundles()` + `listPlugins()`；不可用时降级读取本地 profile 文件）：

| 列 | 内容 |
|---|---|
| 插件 | 标题/包名/图标（来自 bundle meta），悬停显示描述、来源 spec、本地路径 |
| 本地版本 | 版本号；来源徽标：registry / git / 本地包（file/link）/ 内置 |
| 远端状态 | 未安装 / 已安装（同版本）/ 可更新（远端版本不同）/ 已停用 / 安装失败 / 不兼容 / 核心只读 |
| 同步选项 | 展开行或在安装对话框中：`同步配置`、`同步数据` 两个复选框（记住为该插件的同步策略） |
| 操作 | `安装到远程`（或 `更新到远程`）/ `仅同步配置` / `仅同步数据` / `卸载`（远端已装时）/ `详情` |

**状态判定**：

| 本地 | 远端 | 展示 | 可用操作 |
|---|---|---|---|
| 已安装 | 未安装 | 未安装 | 安装到远程（可带同步） |
| 已安装 vX | 已安装 vX 且启用 | 已同步 | 同步配置/数据、卸载、停用 |
| 已安装 vX | 已安装 vY≠vX | 版本不一致（远端的旧/新） | 更新到远程（钉到 vX）、同步、卸载 |
| 已安装 | 已安装但停用 | 已停用 | 启用、同步、卸载 |
| 已安装 | 无法读取/失败 | 异常（展示远端诊断） | 重试、卸载 |
| 官方内置核心 | — | 核心（远端模板自带） | 只读，不提供安装 |
| 本插件自身 | — | 仅本地管理插件 | 只读，默认不参与批量 |
| 仅本地为 link/file 开发目录 | — | 本地包 | 安装到远程（自动打包上传，要求已构建产物） |

**「仅远端安装的插件」**：远端 profile 中存在、本地没有的 bundle；可展开查看版本/来源，支持 `卸载`。默认保留，不参与批量操作；仅在选择「与本地一致」模式时进入卸载清单并需勾选确认（D10）。

**批量操作**：

- `安装所选到远程`：按每插件记住的同步选项生成联合 Plan（未设置过的插件默认取设置页默认值：配置开、数据关；密钥项永远不可选）。冲突默认**保留远端**，可在预览里改为「本地覆盖远端」或逐项决定（D5）。
- `全部同步…`：提供两种模式——
  - 「补齐缺失」（默认）：只安装/更新本地有而远端没有的条目，**远端多余插件全部保留**；
  - 「与本地一致」（可选，需显式切换）：额外更新版本不一致项，并把远端多出项列入卸载清单；默认保留并在预览中逐项勾选后才卸载（设置页可调默认，但每次仍需二次确认）。
- 任何批量或带同步的动作都先进入 Plan 预览，确认后才 Apply。

### 6.4 交互约定

- 长操作（预检、安装、上传、同步、重启）都在后台 Operation 中执行，界面显示步骤列表、当前步、可取消；关闭页面不中断。
- 预览对话框固定包含：机器与远端 profile、将安装/更新/卸载的插件列表、配置条目 diff（本地值 vs 远端值 vs 基线）、数据文件表（新增/修改/冲突/跳过 + 原因 + 大小）、被排除的敏感项列表、冲突策略选择（默认保留远端）、备份说明。
- 错误呈现：错误码 + 人话说明 + 建议动作（重试 / 查看日志 / 改走上传安装 / 升级远端运行时）。
- 空状态：无机器时引导添加 SSH 主机；机器未连接时引导连接；远端无插件时说明来源。

### 6.5 设置页（本地 DSH 设置 → 远程工作区）

通过 `settings.section`（及 `settings.section.icon`）注册独立设置页。所有配置项保存在本地 profile `cordis.patch.yml` 中本插件的条目 `config`（即插件的 Cordis `Config` schema），可随本地 DSH 自身的设置导入导出一起带走；主机级配置（npm 网络配置、npm 镜像源、Node 下载源、模型凭据来源）放在各主机「配置...」弹窗中统一配置，保存在本地插件数据 `machine-config.json`。

| 分组 | 选项 | 取值 / 默认 |
|---|---|---|
| 插件同步 | 安装时默认勾选「同步配置」 | 开（默认） |
| 插件同步 | 安装时默认勾选「同步数据」 | 关（默认） |
| 插件同步 | 默认冲突策略 | `保留远端`（默认）/ `本地覆盖远端` / `逐项决定` |
| 插件同步 | 批量「全部同步」默认模式 | `补齐缺失`（默认）/ `与本地一致`（可选；执行时仍二次确认） |
| 插件同步 | 「与本地一致」时卸载远端多余插件 | 关且每次确认（默认保留）；预览中逐项勾选后才卸载 |
| 数据同步 | 同步前停止远端运行时 | 开（默认） |
| 数据同步 | SQLite 一致性导出 | 开（默认，见 8.4.1）；关闭时 SQLite 文件跳过并提示 |
| 数据同步 | 单文件大小上限 | 50 MiB |
| 运行时 | 运行时版本 | 跟随本地 DSH（默认）/ 指定版本 |
| 运行时 | 安装策略 | `auto`（默认）/ `existing` / `upload` |
| 运行时 | 远端管理根 / profile 名 | `~/.dsh-remote-workspace` / `remote` |
| 运行时 | 断开后保活 / 空闲超时（分钟） | 保活开（默认）/ 0 表示不超时 |
| 运行时 | 复用远端 `~/.agents` 技能目录 | 关（默认，完全隔离） |
| 窗口 | 窗口形态 | `auto`（默认：原生独立窗口 → 主窗口浮层多标签 → 系统浏览器窗口，按能力自动选）/ `app-window`（原生独立窗口，当前桌面版本禁用并标注需 DSH Desktop 多窗口能力）/ `overlay`（主窗口内浮层多标签）/ `external-browser`（每远程端一个系统浏览器窗口） |
| 窗口 | 窗口单例粒度 | 每台机器一个窗口（默认，窗口内切换工作区）/ 每个工作区一个窗口（预留，窗口实例键由 `machineId` 扩展为 `workspaceId`） |
| 界面 | 浏览器模式多窗口提醒 | 开（默认） |

- 主机凭据来源（`local-proxy` 默认 / `remote-native` / `local-env`）按主机在「配置...」弹窗中选择；`local-env` / `local-proxy` 的密钥来源跟随本地 DSH 凭据解析顺序（本地 `.credentials.yaml` refs → 环境变量 → `$DSH_HOME/.env`），`local-proxy` 还支持本地 DeepSeek 账号登录 token（不落远端），`local-env` 仅支持 API Key；界面只显示供应商名与是否可用，不回显密钥。
- 设置页中尚未实现的模式可见但禁用，并标注计划阶段（如运行时安装策略 `upload` 待后续版本）。
- 设置项变更立即作用于后续操作；涉及运行时启动参数（凭据来源、`remoteRoot`、profile、agent 根）的变更在下次连接/重启远端运行时时生效，界面标注「下次连接生效」。

## 7. 远程插件管理

### 7.1 清单数据来源

| 数据 | 首选来源 | 降级来源 |
|---|---|---|
| 本地 bundle 清单 | 本地 `ctx.pluginManager.listBundles()`（版本、启用、来源 spec、availability、meta、官方标记） | 读本地 `<profile>/package.json` + `cordis.patch.yml` + 各依赖 `package.json` |
| 本地运行态 | 本地 `pluginInventory/list` 或 `ctx.pluginManager.listPlugins()` | — |
| 远端 bundle 清单 | 隧道内 `POST /api/pluginManager/listBundles`（服务端 Cookie） | SSH 读远端 `<profile>/package.json` 与 `node_modules/<pkg>/package.json`（只读） |
| 远端运行态/失败诊断 | `POST /api/pluginInventory/list` | 远端 runtime 日志 |
| 远端 profile 指纹 | 远端 `package.json` + `cordis.patch.yml` 的 mtime/sha256（经 SSH stat/哈希） | — |

远端 RPC 兼容性：只有远端运行时版本与本地对齐时才调用 API；若远端是用户手动指定且 API 形状不符（`REMOTE_API_UNSUPPORTED`），只允许只读展示，安装类操作降级为 `dsh plugin --profile remote add ...` + 修改 `dsh.profile.bundles` + 重启，并在界面标注降级模式。

### 7.2 安装方式与网络模式（v0.1 实现调整）

远端插件统一改为 **npm 安装**（不再打包上传）：本地 bundle → 远端 `pluginManager` 的安装 spec：

| 本地来源 | 远端 spec |
|---|---|
| registry（本地 `name@v`） | `name@<本地版本>`（`saveExact: true`，钉住本地版本） |
| git（`git+https://…`、`github:…`） | 原 spec 透传 |
| tarball URL | 原 URL 透传 |
| `link:` / `file:` 本地开发目录 | 不支持远端 npm 安装：Plan 预览中标记不可安装并说明原因 |
| 内置/安装自带 bundle | 不安装（远端模板自带） |

**安装网络模式**（按主机配置：`machine-config.json` 的 `installNetwork`，默认 `direct`；在「工作区 → 主机 → npm 网络配置」配置；同时作用于**远端运行时安装**与**远端插件安装**）：

| 模式 | 行为 |
|---|---|
| `direct`（默认） | 不建立反向代理，远端 `curl`/`npm`/pnpm 直接访问外网；远端运行时以无代理环境启动。 |
| `tunnel` | 本地启动 HTTP/CONNECT 代理（127.0.0.1 随机端口），经 SSH `forwardIn` 在远端回环映射一个反向代理端口。运行时安装：远端 `curl`（Node 下载）与 `npm install`（DSH/pnpm）带 `http(s)_proxy` 环境走该端口；远端 DSH 以 `HTTP(S)_PROXY` / `ALL_PROXY` / `NO_PROXY` 指向该端口启动，pnpm/npm（以及远端 DSH 自身的出网请求）经反向隧道走本机网络。每台机器持久化该远端代理端口，重连时复用端口即可复用运行中的远端运行时。 |

- 切换网络模式后，下次连接时因运行实例记录的 `proxyPort` 与期望不一致，会自动停止并按新模式重启远端运行时。
- **npm 镜像源**（同一主机配置 `npmRegistry`，可选，须为 http(s) URL，留空用官方默认）：运行时安装阶段以 `npm_config_registry` 环境变量 + `--registry` 参数传给 npm；远端 DSH 启动时注入 `npm_config_registry` 环境变量，插件安装（pnpm inspect/install）继承该变量走同一镜像源；运行实例 `run.json` 记录 `npmRegistry`，与主机配置不一致时下次连接自动重启远端运行时。
- **Node 下载源**（同一主机配置 `nodeMirror`，可选，须为 http(s) URL，留空用内置源）：镜像基地址，保持 Node dist 目录结构 `<base>/v<version>/<file>`（如 `https://npmmirror.com/mirrors/node`）；`ensureNode` 按 `nodeDownloadUrls()` 生成候选 URL，配置 `nodeMirror` 后仅使用该镜像（替代内置的 `nodejs.org/dist` 与 `npmmirror.com/mirrors/node` 两级回退）；远端 curl 与隧道/WSL 的本地下载上传两条路径共用同一候选列表，连接日志打印生效的下载源。该配置只影响 Node 补齐下载，不参与运行实例复用判定。
- 连接流程：SSH → 准备 npm 网络配置（直装或反向隧道）→ 准备远端运行时（确保 Node；通过选定网络方式下载 Node、npm 安装 DSH+pnpm；初始化托管 profile）→ 启动远端 DSH（注入代理环境）→ 本地隧道与认证。
- 连接可中断：进行中的 connect 操作可通过 `POST /connect/abort`（主机卡片「中断」按钮）中止。`OperationManager` 为每个操作维护 `AbortController`，中止时把快照标记为 `error`/`errorCode=ABORTED` 并触发信号；服务端随即 `disconnect` 关闭已建立的传输与隧道。`SshTransport.connect`（信号直接拒绝握手）、`ensureNode` 的本机下载（`AbortSignal.any` 取消 fetch）、`ensureRuntime` 与 `startRuntime` 的就绪轮询均响应中止信号并清理已启动的远端进程。
- 远端 `inspect` 预检失败（`not-a-bundle`、`not-found`、`network` 等）在执行阶段报出；构建脚本审批与 `restart-required` 处理不变。

### 7.3 Plan → Preview → Apply

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户（本地页面）
  participant LH as 本地宿主 dsh-remote-workspace
  participant SSH as SSH 层
  participant RT as 远端 DSH 运行时（API）
  participant RP as 远端 profile 与数据
  U->>LH: 选择插件与同步选项（配置/数据/冲突策略）
  LH->>LH: 读取本地清单与同步策略，生成候选 spec
  LH->>SSH: 读取远端 profile 指纹与现状（可选）
  LH->>RT: pluginManager/inspect + listBundles
  RT-->>LH: 远端现状、版本、bundle 信息
  LH->>LH: 生成 Plan：安装/更新/卸载步骤、上传物、配置 diff、数据文件与冲突、敏感项、需重启标记
  LH-->>U: 预览对话框（planId，有效期如 10 分钟）
  U->>LH: 确认（含逐项冲突决策、构建脚本审批）
  LH->>SSH: 上传需要本地上传的 tgz
  LH->>RT: pluginManager/installBundle(spec 或远端路径, requestId, approvedBuilds, enabled)
  RT-->>LH: 安装状态（轮询 waitForInstall，可 cancelInstall）
  alt 需要重启（restart-required / 无 HMR）
    LH->>SSH: 停止并重新启动远端运行时
    LH->>RT: 重新认证并健康检查
  end
  LH->>RP: 同步配置（patch 条目合并，先备份）
  LH->>SSH: 可选：停运行时后同步数据文件（原子替换）
  LH->>LH: 记录操作与基线哈希，刷新远端清单
  LH-->>U: 结果（成功/需重启已重启/失败已回滚）+ 备份信息 + 远端窗口重载提示
```

**Plan 结构**（驻留本地内存 + 有限持久化）：

```text
Plan {
  planId, machineId, createdAt, expiresAt,
  remoteFingerprint,            // 远端 profile package.json + cordis.patch.yml 哈希
  items: [{
    plugin, localVersion, remoteVersion, action: install|update|uninstall|enable|syncOnly,
    spec: { kind: registry|git|tarball|uploadPath, value },
    upload?: { localDir, archiveName, bytes },
    approvals?: { approvedBuilds: string[] },
    sync: { config: bool, data: bool, conflictPolicy, configEntries:[...], dataFiles:[...] },
    restartRequiredHint: bool
  }],
  warnings: [...]
}
```

- Plan 生成后若远端指纹变化，Apply 直接拒绝并提示重新生成（乐观并发）。
- Apply 以 `opId` 幂等：同一 `opId` 重复提交返回同一操作状态，不重复执行。

### 7.4 调用远端插件管理器的细节

- 调用方式：本地宿主经隧道 `POST http://127.0.0.1:<localPort>/api/<endpoint>`，带服务端 Cookie；`endpoint` 形如 `pluginManager/listBundles`、`pluginManager/inspect`、`pluginManager/installBundle`、`pluginManager/waitForInstall`、`pluginManager/cancelInstall`、`pluginManager/removeBundle`、`pluginManager/setBundleEnabled`。
- 安装进度：`installBundle` 携带本地生成的 `requestId`；随后轮询 `waitForInstall(requestId)` 获得阶段与结果；取消调用 `cancelInstall(requestId)`。pnpm 原始输出留在远端日志，不跨隧道回传。
- 构建脚本审批：若安装因 `ERR_PNPM_IGNORED_BUILDS` 等被阻塞（分类 `build-blocked`），Plan/执行界面列出待批准的依赖名，用户确认后把 `approvedBuilds` 带入重试；未确认不自动放行。
- 重启判定：结果标记需要重启（`restart-required`/无 HMR）或本次改动涉及运行时加载的 Host 插件时，按「停止 → 启动 → 重新认证 → 健康检查 → 刷新远端窗口」处理；非阻塞的 Client-only 变更提示用户刷新远端窗口即可。
- 卸载：`removeBundle(name)` 后同样按需重启；卸载不自动删除插件数据与配置条目（保留，预览里单独询问「同时清理远端配置/数据」并走备份）。

### 7.5 失败与回滚

- 单个插件安装失败不自动回滚已成功安装的前序插件（除非用户在预览里选择「全部成功否则回滚」）；界面逐项显示状态，可重试失败项。
- 配置/数据写入阶段失败：按该步备份恢复受影响文件（`backups/<opId>/`），报告 `ROLLBACK_FAILED` 若恢复本身失败并保留现场路径。
- 并发：每台机器一条操作队列；远端 `pluginManager` 自身有文件锁，本插件不并行发多个安装请求；检测到远端插件页正在安装（状态非空闲）时提示等待或取消。

### 7.6 Agent 工具与 slash 命令（v1）

> 实现级设计（工具/命令参数、审批门、Plan 注册表、UI 事件通道与实施步骤）见 [docs/agent-tools-slash-commands.md](agent-tools-slash-commands.md)。

与本地页面共用同一套服务对象（机器登记、运行时管理、Plan/Apply、操作队列），不绕过审批与安全策略。对应 G6。

**Agent 工具**（`ctx.tools.register` 注册，`dsh.plugin.json` 的 `contributes.tools` 声明；写操作受 DSH 原生工具审批门槛约束，与内置 `plugin_manager` 工具同等级）：

| 工具 | 作用 | 写操作 |
|---|---|---|
| `remote_workspace_list` | 列出机器、远程工作区、连接与运行时状态 | 否 |
| `remote_workspace_status` | 某机器/工作区的状态快照与最近日志 | 否 |
| `remote_workspace_open` | 确保连接并打开远程工作区窗口，返回状态与窗口地址 | 否（本地窗口副作用） |
| `remote_workspace_connect` / `remote_workspace_disconnect` | 建立 / 关闭本地隧道 | 是 |
| `remote_workspace_stop_runtime` | 停止远端运行时 | 是（危险） |
| `remote_plugins_list` | 本地已安装插件 + 远端状态差异（含来源、版本、冲突概览） | 否 |
| `remote_plugin_plan` | 生成 Plan 并返回预览摘要（安装步骤、配置 diff、数据文件与冲突、敏感项、需上传、需重启），不执行 | 否 |
| `remote_plugin_apply` | 按 planId 执行（可带冲突决策、`approvedBuilds`），返回 opId | 是 |
| `remote_plugin_sync` | 对已安装插件同步配置/数据（内部 plan+apply，冲突默认保留远端） | 是 |
| `remote_plugin_uninstall` | 从远端卸载插件（默认不删配置/数据，除非显式参数） | 是（危险） |
| `remote_operation_status` / `remote_operation_cancel` | 查询 / 取消后台操作 | 取消为是 |

- 工具返回结构化 JSON（与本地 HTTP API 相同的 DTO），错误带稳定错误码；写工具在审批未通过、用户拒绝或沙箱权限不足时直接失败，不降级执行。
- `remote_plugin_apply` 不替用户做冲突决策：默认取设置页的冲突策略（出厂 `保留远端`）；若 Plan 中存在「逐项决定」策略下的冲突，返回 `needs-decision` 并要求调用方显式传入决策，否则拒绝执行。
- 工具参数不接受密钥、密码、token；SSH 认证沿用机器登记或系统 ssh-agent。

**Slash 命令**（`ctx.commands` 可选注入；无 commands 服务的组合自动降级为仅工具）：

| 命令 | 行为 |
|---|---|
| `/remote-workspace` | 列出机器与工作区状态（命令名统一用全名，不注册短别名，避免与其他插件命令冲突） |
| `/remote-workspace open <machine> [workspace]` | 连接并打开远程工作区窗口 |
| `/remote-workspace connect <machine>` | 连接主机 |
| `/remote-workspace disconnect <machine>` | 关闭本地隧道（保留远端运行时） |
| `/remote-workspace stop <machine>` | 停止远端运行时 |
| `/remote-workspace plugins <machine>` | 展示本地/远端插件差异摘要 |
| `/remote-workspace install <machine> <plugin...> [--config] [--no-config] [--data] [--no-data] [--overwrite]` | 生成 Plan 并展示预览，再以 `/remote-workspace apply <planId>` 确认执行；冲突默认保留远端，`--overwrite` 改为本地覆盖远端 |
| `/remote-workspace sync <machine> <plugin...> [--config] [--no-config] [--data] [--no-data] [--overwrite]` | 生成同步 Plan 并预览（冲突默认保留远端），确认后执行 |
| `/remote-workspace uninstall <machine> <plugin...>` | 生成卸载 Plan 并预览，确认后执行（不清理配置/数据） |
| `/remote-workspace apply <planId> [--approve-builds <names>]` | 执行已确认的 Plan |
| `/remote-workspace ops [opId]` | 查看最近操作与结果 |
| `/remote-workspace cancel <opId>` | 取消运行中的操作 |

命令与工具都调用同一个宿主服务（`RemoteWorkspaceService`）；命令输出可读文本，工具输出 JSON。实现级细节见 [docs/agent-tools-slash-commands.md](agent-tools-slash-commands.md)。

## 8. 插件配置与数据同步

### 8.1 同步单元与默认发现规则

每个插件在远端对应三类同步对象：

| 类型 | 默认发现规则 | 是否默认同步 |
|---|---|---|
| `config`（配置） | 本地 profile `cordis.patch.yml` 中 `name` 等于插件包名的条目（或清单声明的 entry id）；以及清单声明的插件配置文件 | 安装时勾选即同步（设置页默认勾 `同步配置`） |
| `data`（数据） | profile 级 `<profile>/data/<pkg>/` 与 home 级 `$DSH_HOME/data/<pkg>/`（存在才纳入）；以及清单声明路径；SQLite 文件走 8.4.1 的一致性导出 | 默认不勾选，需显式勾选（勾选后仍按冲突策略，默认保留远端） |
| `secrets`（密钥） | 内置拒绝规则命中的文件/字段 + 清单声明的密钥路径 | **永不同步**（界面灰显并列出） |

**内置排除/拒绝规则**（大小写不敏感，按路径与文件名匹配）：

- 密钥类（`secrets`）：`secrets.json`、`*secret*`、`*.credentials.yaml`、`.credentials.yaml`、`.env`、`.env.*`、`*.pem`、`*.key`、`id_rsa*`、`id_ed25519*`、`**/.ssh/**`、`*token*`、`*passwd*`、`*password*`、`*passphrase*`。
- 易变/临时类（`data` 默认跳过，可在该插件详情中逐项取消跳过）：`logs/**`、`cache/**`、`tmp/**`、`*.log`、`*.lock`、`*.tmp`、`*.pid`、socket 文件。
- SQLite 数据库（文件头魔数 `SQLite format 3\0`，或扩展名 `.sqlite` / `.sqlite3` / `.db`）不按普通文件直接复制，由 8.4.1 一致性导出处理；其 `*-wal`、`*-shm` 伴随文件永远不单独同步；关闭 SQLite 一致性导出选项时这些库文件跳过并提示。
- 符号链接不跟随、不复制；单文件超过阈值（设置页默认 50 MiB）跳过并警告；总大小超出预览值需要重新确认。
- 文件系统权限不放大：远端新建目录 `0700`、新文件 `0600`，保留可执行位。

### 8.2 插件清单扩展（可选）

不强制插件改造；插件可在 `package.json` 中声明更精确的同步范围：

```json
{
  "name": "dsh-database-view",
  "dsh": {
    "remoteWorkspace": {
      "sync": {
        "config": ["patch"],
        "data": [
          { "root": "profile", "path": "data/dsh-database-view", "exclude": ["logs/**", "*.lock"] }
        ],
        "secrets": ["data/dsh-database-view/secrets.json"]
      }
    }
  }
}
```

- `root`: `"profile"`（相对远端 profile 目录）或 `"home"`（相对 `$DSH_HOME`）；`path` 与 `exclude` 为相对该根的 glob；缺省时使用 8.1 约定规则。
- 声明只能**缩小或补充**范围；命中内置 `secrets` 规则的文件始终拒绝（清单不能解除拒绝）。

### 8.3 配置同步

**提取**（本地）：用支持 YAML 多文档/自定义标签的解析器（如 `yaml` 包的 `parseDocument`）读取本地 `cordis.patch.yml`，保留 `!!js` 表达式标签与原文范围，抽取归属该插件的条目（按条目 `name` 或声明的 `id` 匹配）。不上传整份本地 patch，避免把本机 `webserver`、`sandbox-policy.workspaceRoot`、桌面专属配置带到远端。

**合并**（远端）：

1. 读取远端 `$REMOTE_DSH_HOME/profiles/remote/cordis.patch.yml`（即 `~/.dsh-remote-workspace/home/profiles/remote/cordis.patch.yml`），同样保留原文档结构。
2. 用注释标记归属：`# dsh-remote-workspace:synced:<pkg>` 贴在由本插件写入的条目上方。
3. 若远端存在带标记的该插件条目且内容等于本地 → 跳过；带标记但内容不同（远端被改过或本地变了）→ 冲突，按策略处理；无标记条目 → 视为远端用户配置，冲突时展示差异由策略决定（本地覆盖 = 在文件末尾追加本插件带标记条目，利用 DSH patch 后层覆盖语义；保留远端旧条目以便回滚与对照）。
4. 写入前做 YAML 解析校验；`tmp` 文件 + 原子 rename 替换；写前备份原文件到 `backups/<opId>/`。
5. `!!js` 表达式原样保留；若表达式引用本机路径/环境变量，预览中以警告标出「可能不适用于远端」。

**敏感字段扫描**：对将同步的配置条目递归检查键名（`password|passwd|secret|token|api[_-]?key|credential|passphrase|private[_-]?key`）。命中的字段在预览里归入「敏感字段（默认不同步）」，从写入内容中剔除；用户若确需同步，必须逐字段显式勾选并看到「将以明文写入远端配置文件」的提示。

### 8.4 数据同步

**根映射**（`$REMOTE_DSH_HOME` 指托管 home：`~/.dsh-remote-workspace/home`）：

| 本地根 | 远端目标 |
|---|---|
| profile 级 `<localProfileDir>/data/<pkg>/<rel>` | `$REMOTE_DSH_HOME/profiles/remote/data/<pkg>/<rel>` |
| home 级 `<LOCAL_DSH_HOME>/data/<pkg>/<rel>` | `$REMOTE_DSH_HOME/data/<pkg>/<rel>` |
| 清单声明的相对路径 | 对应根下同相对路径 |

> 本地 `$DSH_HOME/profile` 与远端托管 home 完全无关：远端原生 `~/.dsh` 永远不是同步目标。

**基线冲突模型**：本地 `sync-state.json` 记录上次同步成功时每个文件的哈希（基线 `base`），同步时计算本地当前 `local` 与远端当前 `remote`：

| 基线 | 本地 | 远端 | 判定 | 默认动作 |
|---|---|---|---|---|
| 无 | 存在 | 不存在 | 新增 | 推送 |
| 无 | 存在 | 存在且相同 | 已一致 | 跳过 |
| 无 | 存在 | 存在且不同 | 冲突（首次同步） | 按冲突策略（默认保留远端） |
| 有 | = base | = base | 无变化 | 跳过 |
| 有 | ≠ base | = base | 仅本地修改 | 推送 |
| 有 | = base | ≠ base | 仅远端修改 | 保留远端并提示（v1 不自动回拉） |
| 有 | ≠ base | ≠ base 且 `local == remote` | 两边改成一样 | 更新基线，跳过 |
| 有 | ≠ base | ≠ base 且不同 | 冲突 | 按冲突策略（默认保留远端） |
| 有 | 删除 | = base | 仅本地删除 | v1 不传播删除，提示并跳过 |
| 有 | 任意 | 远端文件消失 | 远端已删 | 按冲突策略（默认保留远端 = 不重建，提示） |

**冲突策略**（默认取设置页配置，出厂默认 `保留远端`；Plan 预览中可统一改选或逐项决定）：

- `保留远端`（默认）：跳过冲突项，记录在结果中，远端文件/条目保持不变；
- `本地覆盖远端`：先备份远端再写入；
- `逐项决定`：预览里逐文件/逐条目选择（文件多时按批次分组）。

**写入**：经 SFTP 写到远端临时文件 `.dsh-rw-<opId>.tmp`，校验大小/哈希后原子 rename；不自动删除远端多余文件（v1 只做新增与覆盖，不做数据镜像删除）。复制前若本地文件在读取期间被修改（mtime/大小变化），该文件标记为「本地正忙」跳过并提示。

**一致性**：默认在执行数据同步前停止远端运行时，完成后重启（设置页可关，但 SQLite 文件始终要求停止）。用户可在预览中选「不停止运行时」（逐文件原子写，风险提示：运行中的插件可能缓存旧数据；SQLite 文件在该选项下跳过）。SQLite 的安全导出见 8.4.1。

### 8.4.1 SQLite 一致性导出

面向把核心状态存在 SQLite 的插件（如 `dsh-database-view` 的 `demo.sqlite`，或其它 `.db`）：

- **识别**：文件头魔数 `SQLite format 3\0`，或扩展名 `.sqlite` / `.sqlite3` / `.db`；识别失败按普通文件处理。
- **本地快照**：本地宿主基于内置 `node:sqlite`（Node 24 自带，无需外部依赖）以只读方式打开本地库（`PRAGMA busy_timeout` + 重试），执行 `VACUUM INTO '<localTmp>/<name>.snapshot'` 得到自包含、已合并 WAL 的一致快照，插件运行中也能取到完整快照。快照失败（独占锁超时、损坏、加密）时该文件标记 `sqlite-snapshot-failed`：默认跳过并提示，**不退化**为直接复制活跃库文件。
- **基线哈希**：SQLite 的本地/基线哈希取快照文件的 sha256（避免活跃 WAL 写入导致每轮字节变化而误报冲突）；远端哈希对远端库文件计算；仍按 8.4 基线矩阵判定新增/修改/冲突。
- **远端写入顺序**：默认且必须停止远端运行时 → 本地快照经 SFTP 上传为远端临时文件 → 备份远端现有 `db` 及可能存在的 `db-wal`、`db-shm` 到 `<remoteRoot>/backups/<opId>/` → 校验后原子 rename 替换目标 `db` → 删除旧 `db-wal`、`db-shm`（避免旧 WAL 回放到新库导致损坏）→ 重启运行时。
- **预览标注**：显示「SQLite（一致性快照）」、逻辑大小、快照摘要前 12 位；冲突与普通文件共用策略（默认保留远端）。
- **备份与恢复**：SQLite 备份按原样保存 `db + wal + shm`；恢复时三者一并写回，恢复前先备份当前状态，恢复后若运行时在运行则重启。
- **关闭选项**：设置页「SQLite 一致性导出」关闭时，所有 SQLite 文件在 Plan 中标记 `skipped(option-disabled)`，不参与同步。

### 8.5 备份与恢复

- 每次 Apply 只要触及远端配置或数据，就把所有将被覆盖的远端文件按相对路径复制到 `~/.dsh-remote-workspace/backups/<opId>/`，并写 `manifest.json`（opId、机器、profile、时间、文件列表与原哈希、操作摘要）。
- 执行中失败：自动用本次备份恢复已改动的文件（原子写回），保留备份目录供人工检查。
- 本地页面提供「备份历史」：最近 N 份（默认 10，超出清理最旧），支持「恢复此备份」（恢复前先把当前远端状态另存一份）。
- 卸载插件时若用户勾选「同时清理远端配置/数据」，同样先备份再删除。

## 9. 安全模型

| 面 | 措施 |
|---|---|
| 本地管理 API | 只注册在 `connection.fetch` 的 `/api/dsh-remote-workspace/*`（同源 Host/Origin 栅栏 + 本地 DSH Cookie 认证）；不注册裸 `webServer` 路由；写操作要求同源已鉴权请求 |
| SSH | 使用 `ssh2`，主机密钥首次连接 TOFU 固定到本地插件数据 `known-hosts.json`，不匹配即中止；优先 ssh-agent / 私钥，可选密码登录（密码仅存本地插件数据 `machine-secrets.json`，权限 `0600`，只写不回显）；连接不可用时显式报错，不自动跳过校验 |
| 远端暴露面 | 远端 DSH 只绑 `127.0.0.1`；隧道本地只绑 `127.0.0.1`；`--trusted-host` 只填本机隧道精确 authority；不使用 `0.0.0.0` |
| 令牌 | 远端 launch token 只存在远端 `run/remote.json`（`0600`）与本地宿主内存/本地 `run` 缓存（`0600`）；不进日志、不进 Plan、不出现在列表接口 |
| 密钥同步 | secrets 文件与敏感配置字段默认剔除且不可被批量夹带；清单无法解除内置拒绝；`local-env` / `local-proxy` 需用户在设置页显式选择并提示；配置同步只写托管 home，不触碰远端原生 `~/.dsh` |
| 模型凭据代理（`local-proxy`） | 真实凭据（API Key 或 DeepSeek 账号 token）只存在于本机进程/本机凭据文件；远端只有占位 token 与重定向后的 baseURL；账号 token 仅发往官方 `https://api.deepseek.com` 源站；反向端口仅远端回环可达并写入 `0600` 文件；本地登出/失效即无法调用；断开隧道后远端无法调用模型而不是降级为直连 |
| 远端隔离 | 托管运行时设置独立 `DSH_HOME` 与 `DSH_AGENTS_HOME`，默认不读取远端原生 `~/.dsh`、`~/.agents`；不在远端系统目录安装任何东西；完全卸载 = 删除 `~/.dsh-remote-workspace/` |
| 安装包 | Plan 展示来源与版本；只安装 bundle 声明合法的包；`approvedBuilds` 必须经用户确认；上传 tgz 检查体积与内容；本插件自身不批量同步 |
| Agent 工具 / slash 命令 | 与本地页面共用服务与校验；写工具受 DSH 原生工具审批门槛约束，审批拒绝或沙箱权限不足直接失败、不降级执行；参数不接受密钥/密码/token |
| 远端多用户 | 管理根目录 `0700`、run 文件 `0600`、上传/备份 `0700`；同远端账号的其他用户可加入同一运行时（文档明示，与 VS Code Server 同语义）；不同远端账号天然隔离 |
| 回滚 | 配置/数据变更前备份，失败自动回滚，可从本地页面恢复历史备份 |

## 10. 数据模型与接口

### 10.1 本地数据（`<本地 profile>/data/dsh-remote-workspace/`）

解析顺序与 DSH 插件一致：`DSH_HOME` + `DSH_PROFILE` → `DSH_PROFILE_DIR` → `DSH_HOME` → `~/.dsh`。

| 文件 | 内容 |
|---|---|
| `machines.json` | 手动登记的机器（id、别名、host、port、user、认证引用、`localPort`、运行时版本覆盖、`runtime.installStrategy`、凭据模式覆盖、agent 根、最近连接状态）；`~/.ssh/config` 主机只存引用不复制配置 |
| `workspaces.json` | 远程工作区登记（id、machineId、name、remotePath、lastOpenedAt、syncPolicyId 可选） |
| `sync-policy.json` | 每插件的同步偏好（config/data 开关、冲突策略、自定义排除）、按机器的覆盖 |
| `sync-state.json` | 每机器每插件上次同步基线（文件相对路径 → sha256、配置条目哈希、SQLite 快照摘要、同步时间） |
| `operations.json` | 最近操作记录（opId、类型、步骤、结果、错误码、备份目录路径），有界长度 |
| `known-hosts.json` | SSH 主机密钥固定记录（host:port → 公钥指纹） |
| `logs/` | 本地日志（已脱敏） |

- 插件设置（默认同步/冲突策略、批量默认模式、运行时与数据选项，见 6.5）保存在本地 profile `cordis.patch.yml` 中 `dsh-remote-workspace` 条目的 `config`（Cordis `Config` schema），不放在数据目录；主机级配置（npm 网络配置、npm 镜像源、Node 下载源、模型凭据来源）保存在数据目录 `machine-config.json`。
- 敏感信息不落盘（除用户显式保存的 SSH 密码外）：SSH 密码保存在本地插件数据 `machine-secrets.json`（`0600`），只写不回显，API 只返回 `hasPassword`；`~/.ssh/config` 主机的连接字段编辑保存为本地 `host-overrides.json` 覆盖，不改写 ssh 配置文件；远端 token 按需缓存在受保护文件（`0600`）或每次重连从远端 `run` 文件读取；`local-proxy` 占位 token 与反向端口在远端 `run/`（`0600`）。

### 10.2 本地 HTTP API（`/api/dsh-remote-workspace/*`，同源已鉴权）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/machines` | SSH 配置主机 + 已登记机器 + 运行状态摘要 |
| POST / PATCH / DELETE | `/machines` `/machines/:id` | 登记/修改/移除手动机器与机器级高级选项（认证字段只写不回显） |
| POST | `/machines/:id/connect` | 执行预检/引导/启动/隧道，返回状态快照 |
| POST | `/machines/:id/disconnect` | 仅关闭本地隧道（默认保留远端运行时） |
| POST | `/machines/:id/runtime/stop` | 停止远端运行时 |
| GET | `/machines/:id/status` | 状态机快照 + 最近日志尾部 |
| POST | `/machines/:id/open` | 返回已建立的隧道 URL（供窗口打开），必要时自动 connect |
| GET / POST / PATCH / DELETE | `/workspaces` `/workspaces/:id` | 远程工作区登记管理 |
| GET | `/plugins/local` | 本地 bundle 清单（含分类、来源、版本、配置/数据摘要、同步策略） |
| GET | `/machines/:id/plugins` | 远端 bundle 清单与运行态（不自动启动运行时，未连接返回 `not-connected` 或走 SSH 只读降级） |
| POST | `/machines/:id/plugins/plan` | 入参：插件选择、`syncMode`（`fill` 补齐缺失 / `mirror` 与本地一致）、同步选项、冲突策略、是否本地上传、待卸载的远端多余插件清单；返回 Plan（含预览数据） |
| POST | `/machines/:id/plugins/apply` | 入参：planId、确认的冲突决策、`approvedBuilds`；返回 opId |
| GET | `/settings` / `PUT /settings` | 读取 / 更新本插件设置（写回本地 profile patch 的本插件条目并热生效；需重启远端运行时的项标注「下次连接生效」） |
| GET | `/operations/:opId` | 进度、步骤、日志、结果；`DELETE`/`POST cancel` 取消 |
| GET | `/machines/:id/backups` | 备份列表 |
| POST | `/machines/:id/backups/:backupId/restore` | 恢复备份 |

### 10.3 代码结构（参考 `dsh-database-view` 的宿主/客户端拆分）

```text
dsh-remote-workspace/
├── package.json                  # dsh.bundle.patch + dsh.client（platform: web）
├── cordis.patch.yml              # - insert: id: dsh-remote-workspace, name: dsh-remote-workspace
├── dsh.plugin.json               # 插件清单（id、版本、engines.dsh、contributes.tools 列表）
├── src/
│   ├── host/
│   │   ├── index.ts              # apply(ctx, config)：装配、effect 回收
│   │   ├── config.ts             # 插件 Config schema（设置页字段、默认值、校验）
│   │   ├── service.ts            # RemoteWorkspaceService：页面 / 工具 / 命令共用门面
│   │   ├── routes.ts             # connection.fetch 注册的本地 API（含 /settings）
│   │   ├── tools.ts              # agent 工具（ctx.tools.register）
│   │   ├── commands.ts           # /remote-workspace slash 命令（ctx.commands 可选注入）
│   │   ├── machines.ts           # ~/.ssh/config 解析 + 手动机器登记
│   │   ├── workspaces.ts         # 远程工作区登记
│   │   ├── transport.ts          # RemoteTransport / RemoteFs / RemoteChannel 统一接口
│   │   ├── ssh/transport.ts      # ssh2 连接、exec、sftp、forwardOut、known-hosts
│   │   ├── wsl/distros.ts        # wsl.exe 分发版发现（Windows；UTF-16/UTF-8 解码、缓存）
│   │   ├── wsl/transport.ts      # wsl.exe 执行、base64 文件操作、本地转发、反向中继
│   │   ├── wsl/mux.ts            # 反向中继帧协议、RelayController、MuxChannel
│   │   ├── wsl/relay-script.ts   # 分发版内 Node 中继 helper 脚本
│   │   ├── runtime/manager.ts    # 预检/安装/初始化/启动/停止/复用状态机、旧版本清理
│   │   ├── runtime/launcher.ts   # 启动命令、环境变量注入、stdout 解析、run 文件、健康检查
│   │   ├── tunnel/forward.ts     # 本地监听 → 远端 forwardOut、端口持久化
│   │   ├── tunnel/reverse.ts     # local-proxy 用 SSH 反向隧道与本机模型代理
│   │   ├── remote-api/client.ts  # token 换 Cookie、POST /api/<ns>/<method>
│   │   ├── plugins/local.ts      # 本地清单（pluginManager 优先，文件降级）
│   │   ├── plugins/remote.ts     # 远端清单/运行态
│   │   ├── plugins/spec.ts       # 来源 → 远端 spec、pnpm pack 与上传物准备
│   │   ├── sync/plan.ts          # Plan 生成（fill/mirror）、指纹校验、预览数据
│   │   ├── sync/config.ts        # patch 条目提取/合并（保留 !!js 与注释）
│   │   ├── sync/data.ts          # 文件遍历、排除、基线哈希、冲突判定、原子写
│   │   ├── sync/sqlite.ts        # SQLite 识别、VACUUM INTO 快照、sidecar 清理
│   │   ├── sync/policy.ts        # 清单扩展解析、内置 secrets/排除规则
│   │   ├── sync/backup.ts        # 远端备份/恢复
│   │   └── operations.ts         # 操作队列、进度、取消、持久化
│   ├── client/
│   │   ├── index.tsx             # slots 注册（sidebar.panellist / main / shell.overlay / settings.section）
│   │   ├── App.tsx               # 面板壳、页签
│   │   ├── WorkspacesView.tsx    # 工作区页签
│   │   ├── RemotePluginsView.tsx # 远程插件页签
│   │   ├── PlanPreview.tsx       # 预览/冲突/敏感项对话框
│   │   ├── RemoteWindow.tsx      # 桌面 webview 浮层 + 本地标题栏 + 看门狗
│   │   ├── SettingsSection.tsx   # 本地 DSH 设置 → 远程工作区（凭据来源、同步默认值等）
│   │   ├── api.ts / i18n.ts / styles.ts
│   └── shared/types.ts           # 宿主/客户端共享类型与错误码
├── lib/                          # 构建产物（host + client）
└── tests/
```

依赖：`ssh2`（SSH/SFTP/隧道）、`yaml`（保留标签的 YAML 编辑）、可选 `ssh-config`（解析 `~/.ssh/config`）；SQLite 快照用 Node 内置 `node:sqlite`，不引入外部依赖；`zod`/`schemastery` 做配置与 API 入参校验。不引入重型运行时。

## 11. 关键流程

### 11.1 打开远程工作区

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户（本地窗口）
  participant LH as 本地宿主（本插件）
  participant SSH as SSH 层
  participant RT as 远端 DSH 运行时
  participant RD as 本地渲染容器（webview/标签页）
  U->>LH: 点击“打开”某个远程工作区
  LH->>SSH: 检查连通性、平台、Node/DSH/pnpm
  alt 缺少兼容运行时
    LH->>SSH: 安装或上传运行时，初始化托管 home 与 profile(remote)
  end
  LH->>LH: 确保该机器 localPort 已分配
  LH->>SSH: 启动 dsh --profile remote --host <绑定地址> --port <端口> --no-open --trusted-host ...
  RT-->>LH: stdout 输出 dsh web URL（含 token 与 remotePort）
  LH->>SSH: 原子写远端 run 文件（0600）
  LH->>SSH: 建立 127.0.0.1:localPort → forwardOut(<绑定地址>:remotePort)
  LH->>RT: 经隧道用 token 换取服务端 Cookie 并做健康检查
  LH-->>RD: 返回隧道 URL（带 token），按窗口形态打开/聚焦（原生独立窗口 / 浮层多标签 / 系统浏览器窗口）
  RD->>RT: 经隧道加载远端 UI（HTTP + WebSocket）
  LH-->>U: 状态=已连接；窗口/标签标题栏提供 返回/断开/停止
```

### 11.2 安装本地插件到远端并同步配置/数据

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant LH as 本地宿主
  participant RT as 远端 DSH 运行时
  participant FS as 远端文件系统与 profile
  U->>LH: 勾选插件，设置 同步配置/同步数据，点击安装
  LH->>RT: listBundles / inspect（预检）
  LH->>FS: 读远端 profile 指纹与目标文件现状
  LH->>LH: 生成 Plan（安装步骤、上传包、配置 diff、数据文件、SQLite 快照标注、冲突、敏感项；冲突默认保留远端）
  LH-->>U: 预览对话框
  U->>LH: 确认（冲突决策 + 构建审批）
  LH->>FS: 需要时 SFTP 上传 tgz 到 uploads/<opId>/
  LH->>RT: pluginManager/installBundle + waitForInstall
  alt 需要重启
    LH->>FS: 停止并重启远端运行时
    LH->>RT: 重新认证 + 健康检查
  end
  LH->>FS: 备份并合并 cordis.patch.yml 条目
  LH->>LH: 对 SQLite 文件执行 VACUUM INTO 本地一致快照
  LH->>FS: 备份并原子写入数据文件（默认先停运行时；SQLite 替换后清理旧 wal/shm）
  LH->>LH: 更新 sync-state 基线（含 SQLite 快照摘要），记录操作
  LH-->>U: 结果与备份信息
```

### 11.3 单文件同步决策

普通文件按下列决策；SQLite 文件先用 8.4.1 的一致性快照作为「本地」一侧，再进入同一套基线矩阵（基线哈希取快照摘要）。

```mermaid
flowchart TD
  A0["候选文件（已过滤排除与密钥）"] --> Q{"SQLite 文件?"}
  Q -->|"是"| SQ["VACUUM INTO 一致快照<br/>失败则跳过并标记"]
  SQ --> A["参与基线冲突判定<br/>SQLite 用快照摘要作为本地与基线"]
  Q -->|"否"| A
  A --> B{"有基线哈希?"}
  B -->|"无"| C{"远端文件存在?"}
  C -->|"否"| P["推送（新增）"]
  C -->|"是且与本地相同"| S["跳过（已一致）"]
  C -->|"是且不同"| K["冲突"]
  B -->|"有"| D{"本地 == 基线?"}
  D -->|"是"| E{"远端 == 基线?"}
  E -->|"是"| S
  E -->|"否"| R["仅远端变更：保留远端并提示"]
  D -->|"否"| F{"远端 == 基线?"}
  F -->|"是"| P2["推送（仅本地修改）"]
  F -->|"否"| G{"本地 == 远端?"}
  G -->|"是"| S2["已一致：更新基线"]
  G -->|"否"| K
  K --> H{"冲突策略"}
  H -->|"本地覆盖远端"| P3["备份远端后写入"]
  H -->|"保留远端"| S3["跳过并记录"]
  H -->|"逐项决定"| I["用户在预览中逐项选择"]
```

## 12. 里程碑

| 阶段 | 交付 | 退出标准 |
|---|---|---|
| M0 可行性验证 | 在 0.3.0-rc.3 上打通：隔离托管根 + `DSH_HOME=<root>/home`、`--from-default-profile web` 初始化、带 `--trusted-host` 启动、token 换 Cookie、经隧道调用 `pluginManager/listBundles`；桌面 webview 浮层加载远端 UI | 本地页面能打开一个真实远端工作区并完成一次远端插件安装；验证远端原生 `~/.dsh` 未被触碰 |
| M1 远程工作区 | 机器登记（ssh config + 手动，机器级高级选项）、工作区登记、运行时引导/复用/停止/旧版本清理、隧道、状态机与日志、**窗口形态**（桌面浮层多标签：每远程端独立 webview 常驻 + 独立 partition；系统浏览器窗口；打开方式下拉；`app-window` 能力探测，若目标桌面已提供 `windows` 桥则直接接入）、i18n、设置页骨架（凭据来源、同步默认值、窗口形态、运行时/数据选项；未实现模式禁用标注） | 新机器首连全流程无需手工命令；断开重连复用运行时；同一机器重复打开聚焦已有窗口/标签；多远程端可在浮层标签间切换且状态保留；设置项保存到本地 patch 并生效 |
| M2 远程插件管理 | 本地/远端清单、状态判定、Plan/Preview/Apply、安装/更新/卸载/启停、spec 解析（registry/git/tarball/本地打包上传）、构建审批、重启处理、批量（`fill` 补齐缺失为默认，`mirror` 与本地一致可选且默认保留远端多余）、agent 工具与 `/remote-workspace` 命令 | 本地任意已装插件可一键装到远端并在远端 UI 生效；默认策略下不删远端任何内容；工具/命令走同一审批门槛 |
| M3 配置与数据同步 | 同步策略与清单扩展、配置 diff/合并（冲突默认保留远端）、数据基线冲突模型（默认保留远端）、排除与敏感项、SQLite 一致性导出（`VACUUM INTO` 快照、sidecar 清理）、备份/回滚/恢复、停运行时一致性 | 典型插件（如 `dsh-database-view` 的 JSON + SQLite 数据）可预览同步；secrets 被排除；失败可恢复；远端既有冲突项默认不被覆盖 |
| M4 打磨与扩展 | `local-proxy` 凭据代理（设置页启用）、离线/内网策略（`existing`/`upload`）、备份历史页、诊断与文档、可选自动同步、反向状态胶囊、桌面原生独立窗口适配（当 DSH Desktop 多窗口桥落地后接入 `app-window` 并回归） | 目标场景端到端验收与回归测试通过 |

## 13. 测试策略

- **单元测试**：`~/.ssh/config` 解析；spec 解析与 `pnpm pack` 上传物校验；Plan 生成与指纹失效（`fill`/`mirror`、默认保留远端、`mirror` 卸载清单必须显式勾选）；YAML patch 抽取/合并（保留 `!!js`、注释、last-wins 语义、幂等）；排除/敏感规则匹配；基线冲突矩阵逐格测试（默认保留远端）；路径映射（本地 profile → 远端托管 profile、home 级）；SQLite 识别 / 快照摘要基线 / 失败跳过 / sidecar 清理顺序；设置 schema 默认值与校验；token URL 解析与 run 文件读写；状态机转换表；错误码到用户文案；本地凭据解析（API Key / DeepSeek 账号 grant 回退与路由偏好、mock/loopback 防护）；`local-proxy` 账号 token 注入与源站校验；默认模型镜像、通道路由映射与还原。
- **集成测试**：本地 sshd 回环或 Linux 容器作为远端，安装真实 DSH 0.3 运行时；覆盖：隔离托管根初始化（并断言远端 `~/.dsh` 前后无变化）、模板 profile 初始化、启动/复用/停止/旧版本清理、隧道 HTTP+WS、token 换 Cookie、`pluginManager` 调用、安装 registry 包与上传 tgz、构建审批、需要重启、配置合并（冲突默认保留远端）、数据同步与自动回滚、SQLite 活跃 WAL 快照与替换、备份恢复、`local-proxy` 模型请求经反向隧道到达本机假上游、并发操作串行化。
- **安全测试**：本地 API 未鉴权/跨源请求被拒；主机密钥不匹配中止；日志与操作记录不出现 token/密码/密钥字段；secrets 文件与敏感配置字段不会出现在任何 Plan 的写入列表；默认运行时只监听回环，仅显式开启远程连接的 SSH 主机监听所选非回环地址；`local-proxy` 模式下远端拿不到真实 key；agent 写工具未经审批不会执行。
- **UI 测试**：React 组件测试（列表状态矩阵、预览对话框、冲突逐项决策、设置页选项与禁用态、错误态、窗口单例注册表与打开方式解析）；桌面/浏览器手工或 Playwright 验证桌面浮层多标签（各自独立 webview/partition、切换不重载、关闭单端不影响其他端）、看门狗、跨机器隔离、返回/停止、系统浏览器窗口打开；`app-window` 分支用 mock 的 `dshDesktop.windows` 做能力门禁与回归；slash 命令与工具输出 snapshot。
- **回归基线**：以 `dsh-database-view`（配置 + `connections.json` + `secrets.json` 排除 + SQLite）、`dsh-email`（配置含敏感字段）、一个 `link:` 本地开发插件作为同步样本。

## 14. 风险与待决问题

| 编号 | 风险 / 问题 | 影响 | 应对 / 待定 |
|---|---|---|---|
| R1 | DSH 0.3 仍处 rc，`pluginManager` RPC 形状可能变化 | 远端调用失效 | 运行时版本强制与本地对齐；版本门禁 + `REMOTE_API_UNSUPPORTED` 降级；集成测试锁定当前版本 |
| R2 | 远端 pnpm 构建脚本审批（pnpm 11 `ERR_PNPM_IGNORED_BUILDS`） | 安装失败 | 透传 `approvedBuilds` 审批流程；错误分类为 `BUILD_APPROVAL_REQUIRED` |
| R3 | `link:`/`file:` 本地插件可能未构建产物 | 远端不可用 | Plan 阶段检查 `lib/`/入口文件；预览提示先在本地构建；上传物只允许已构建包 |
| R4 | 浏览器模式同主机名多端口 Cookie 互相影响 | 多远端窗口并行登录不稳定 | 桌面端用独立 webview partition；浏览器端提示并发数量限制（DSH 保留最近 16 个 authority） |
| R5 | 远端托管 home 完全隔离后，`remote-native` 模式不含远端用户原生 `~/.dsh` 的凭据与技能 | 首次打开远端窗口时模型不可用/看不到技能 | 默认使用 `local-proxy` 代理本地凭据（API Key 或 DeepSeek 账号 token）；设置页提供 `local-proxy`、`local-env`、`remote-native` 选项；提供「复用远端 `~/.agents` 技能目录」开关；连接向导提示凭据配置入口 |
| R6 | 插件配置含本机专属路径、端口、密钥（如 `dsh-email` 配置含密码、沙箱路径） | 同步后远端行为异常或泄密 | 只同步插件自有 patch 条目；敏感字段扫描剔除；预览标红路径/端口；不自动重写路径（后续可做按字段改写规则） |
| R7 | SQLite 活跃 WAL / 独占锁 / 加密库导致快照失败或远端 sidecar 残留损坏数据 | 远端数据损坏或该文件未同步 | `VACUUM INTO` 快照 + 失败即跳过不退化；同步前停运行时；替换后清理旧 `-wal/-shm`；替换前完整备份，恢复时三者一并写回；设置页可关闭 SQLite 导出（关闭即跳过并提示） |
| R8 | 远端 DSH 版本与插件 peer 范围不兼容 | 装了跑不起来 | 运行时与本地同版本；`pluginManager` 加载失败诊断在远端运行态清单里展示，并提供卸载/回滚 |
| R9 | 桌面端 `dshDesktop.browser` 接口在 0.3 后续版本变动 | 浮层不可用 | 运行时能力探测，降级 `window.open`；集成时锁定已验证的桌面版本 |
| R10 | 与已有社区插件同名（市场已有 `dsh-remote-workspace`） | 安装混淆 | 明确包标识与 README 差异说明；可与既有插件共存（数据根与 profile 独立） |
| R11 | 隔离托管根在远端占用额外磁盘（Node + DSH 运行时每版本数百 MB） | 磁盘紧张主机受限 | 旧版本自动清理（保留最近 2 个）；`existing` 策略复用远端 Node；运行时大小在预检中展示 |
| R12 | DSH Desktop 0.3.0-rc.3 无插件可用的新建原生窗口能力（已核对 5.2.1），`app-window` 暂不可用 | 桌面端无法做到每远程端一个 OS 级原生应用窗口 | 以主窗口内浮层多标签（每端独立 webview + partition、常驻）与系统浏览器独立窗口降级；能力探测自动启用未来版本的原生窗口；向 DSH Desktop 上游提交 5.2.1 建议契约 |
| R13 | WSL 远端依赖 Windows→WSL 的 localhost 转发；用户关闭 `localhostForwarding` 或旧版 WSL 转发异常时本地隧道不通；反向中继需分发版内有 Node（由 `ensureNode` 自动准备）；WSL1 对 Node 24 的支持不如 WSL2 | 连接或隧道失败 | 连接日志明确打印 WSL 分发版与平台探测结果；连接失败提示可排查 `.wslconfig` 的 `localhostForwarding`；文档推荐 WSL2；反向中继不要求 WSL→Windows 出站连通与防火墙放行 |

**已确认决策（v0.2 评审）**：

1. 远端隔离模型：参考 VS Code Server，托管根 `~/.dsh-remote-workspace/` 自包含（运行时 + 独立 `DSH_HOME` + 独立 agents 根），不读写远端原生 `~/.dsh`（4.1 / 4.2）。
2. 模型凭据来源：提供 `local-proxy`（默认）/ `local-env` / `remote-native` 三个选项（4.6 / 6.5）。
3. 同步冲突默认**保留远端**，提供本地覆盖与逐项决定（8.4）。
4. 批量同步默认保留远端多余插件，提供「与本地一致」模式并在预览中显式勾选卸载（6.3，D10）。
5. v1 提供 agent 工具与 `/remote-workspace` slash 命令（7.6）。
6. v1 支持 SQLite 一致性导出（8.4.1）。

**剩余待定（实现阶段前确认即可）**：

1. 「复用远端 `~/.agents` 技能目录」是否要默认开启？当前设计默认关闭（完全隔离）。
2. `local-proxy` 的供应商路由是否只覆盖本地已配置模型供应商（含自定义 baseURL），还是支持按机器追加额外路由？
3. 「与本地一致」模式卸载远端多余插件时，是否允许在同一操作里清理其远端配置/数据？当前设计默认不清理，需单独确认。
4. SQLite 快照失败（锁超时/加密）时是否需要提供「强制按普通文件复制」的逃生开关？当前设计不提供，只跳过并提示。

## 15. 参考资料

- DSH 0.4.0-rc.1 内置包文档（本地解包自查）：`dsh-plugin-manager`、`dsh-client-ui-plugin-manager`、`dsh-host-plugin-inventory`、`dsh-client-connection`、`dsh-api-gateway`、`dsh-client-modules`、`dsh-host-authentication-token`、`dsh-web-app`、`dsh-api-workspace-controller`、`dsh-workspace`、`dsh-home-paths`、`dsh-exec-host-ssh`、`dsh-client-ui-layout`、`dsh-client-ui-slots`。
- `dsh-remote-explorer@0.9.0`（btsd321）：README、`src/plugin/*`（路由与监督器）、`src/provision/plugin-store.ts`、`src/provision/profile-writer.ts`、`src/plugin-client/remote-window.tsx`（桌面 webview 浮层）、`src/handoff/protocol.ts`、`src/credential/tunnel-proxy.ts`（凭据代理参考）。
- VS Code Remote-SSH 与 VS Code Server 的远端目录模型（`~/.vscode-server/` 下的 server、extensions、data 隔离布局）。
- SQLite `VACUUM INTO` 一致性备份语义；Node.js 内置 `node:sqlite`。
- 本机样本：`/Users/liuxuan/src/dsh-database-view`（插件目录结构、host/client 入口、`cordis.patch.yml`、`dsh.plugin.json`）。
- 市场目录条目：`dsh-remote-explorer`、`dsh-remote-workspace`（GooDAnDReaDY）、`dsh-remote-workspaces`（januory）、`dsh-remote`。
