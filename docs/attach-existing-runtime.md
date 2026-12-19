# 接入已有远程运行时（Attach）设计文档

> 状态：草案 v0.6（2026-12-19）
> 分支：`feat/attach-existing-runtime`
> 目标宿主：DeepSeek Harness 0.3.x
> 范围：在 `dsh-remote-workspace` 中新增「接入已有运行时（attach）」模式，覆盖远程（经 SSH）与本机的已有 DSH，包含运行在远程 Docker 或本机 Docker 容器中的 DSH。
>
> 修订记录：
> - v0.6 Docker 运行时元数据识别：Docker 载体（远程/本机）可从 `docker inspect` 与本次运行的 `docker logs` 自动识别 `DSH_HOME`、启动 URL 中的 token 与目标 IP/端口；选择扫描到的容器时自动尝试，也可点击「自动识别 token 与 DSH_HOME」；普通 `ssh-tcp` / `local-tcp` 不读取进程日志。识别结果仅用于本地表单，不自动保存/连接，token 仍只写保存。
> - v0.5 实现核对：`docker-exec` 增加可选 `targetHost`（默认 `127.0.0.1`，容器内可达地址），兼容监听容器网卡而非回环的真实实例；粘贴启动 URL 时可带出非回环地址与端口；中继确保对端关闭前先排空已接收数据，修复大响应（约 700 KiB+）偶发截断。
> - v0.4 按评审确认：外部实例的插件安装/卸载纳入首期，必须显式确认且不自动重启；远程与本机 Docker 均提供 `docker ps` 候选自动扫描；明确不做无 SSH 的远程直连 HTTPS 入口（安全原因）。
> - v0.3 本机 Docker 容器发现：本机 `docker-exec` 模式通过本机 `docker ps` 自动列出运行中容器，用户从候选选择/刷新后填入容器名（无名称时用 ID）；保留手动输入回退，新增只读本地 API 与安全约束。
> - v0.2 纳入本机接入：新增本机 `docker-exec`（本机 Docker CLI + 同一容器内中继）与本机端口直连 `local-tcp`；本机 Docker 不再是非目标，首期同时覆盖远程与本机 Docker。
> - v0.1 初稿：确定 attach 与托管运行时（managed）的边界；确定 `ssh-tcp` 与 `docker-exec` 两种接入载体；确定首期能力范围、安全约束与里程碑。

## 1. 背景与目标

### 1.1 现状

当前插件的连接模型是 **managed（托管）**：每次连接都先探测远端环境、准备 Node/DSH/pnpm、初始化隔离的托管根与 profile，再启动自己管理的 DSH 进程，从启动日志解析端口与 token，写 `run/remote.json`，最后建立本地回环隧道并打开远端窗口。核心流程见 `src/host/service.ts` 的 `ensureConnected`，启动参数见 `src/host/runtime/manager.ts`。

这套流程只能连本插件自己启动的实例；它对远端有两项强假设：

1. 插件拥有远端运行时生命周期：可以安装/升级运行时、初始化 profile、启动、重启与停止进程。
2. 远端运行时的配置（模型凭据、npm 网络、环境变量）由插件在启动时注入或同步。

用户机器上已经有大量 **不由本插件启动的 DSH**：手动执行的 `dsh --profile web ...`、开发容器/远程 Docker 中随镜像启动的 DSH、CI 或编排系统管理的 DSH 等。重新用插件启动一份会：

- 丢失原实例的会话、进程内状态与 profile；原 runtime 与插件托管根互相独立。
- 要求原实例停机重启，无法做到「先用起来」。
- 对典型容器部署，DSH 默认只监听容器内的回环地址且没有发布端口，宿主机无法直接访问。

现有「断开后重连复用」只用于本插件托管的运行时（`run/remote.json` 的 pid 存活且配置匹配时才复用），不属于本设计。

### 1.2 目标

| 编号 | 目标 | 验收口径 |
|---|---|---|
| A1 | 接入已启动的外部 DSH | 用户提供接入方式、地址与启动 token，不安装、不启动、不重启、不停止外部 DSH，即可在本地打开它的远端窗口 |
| A2 | 支持远程与本机 Docker 中的 DSH | 远程：已发布到宿主机的端口、SSH 宿主可达的容器 IP、只用 `docker exec` 访问的容器回环实例；本机：已发布到本机回环的端口、只用本机 `docker exec` 访问的容器回环实例 |
| A3 | 明确的所有权与能力边界 | 界面、HTTP API、agent 工具与 slash 命令清楚区分托管与接入实例；不提供会作用到外部进程的「停止运行时」等操作；插件安装/卸载必须经显式确认 |
| A4 | 不破坏现有托管流程 | managed 主机的连接、复用、停止、插件安装与配置/数据同步保持原有行为 |
| A5 | 安全的接入 | token/密码只存本地且不回显；本地窗口只经回环地址；不写远端托管根与运行文件，不做配置/数据同步；外部实例的 profile 仅在显式确认的插件安装/卸载中由其自身 pluginManager 变更 |

### 1.3 非目标（首期不做）

- **不自动发现普通进程、端口或 token。** Docker 容器候选由 `docker ps` 自动列出（本机在进入模式/打开配置/刷新时；远程在显式点击扫描/刷新时，已保存配置可自动扫描一次），容器扫描本身不读取日志；**仅 Docker 载体**在用户选择扫描候选或显式点击「自动识别 token 与 DSH_HOME」时，才读取该容器当前运行的配置与启动日志（`docker inspect` / `docker logs`）以识别 `DSH_HOME`、token 与目标地址/端口。识别不自动连接、不自动保存；失败保留手动输入。普通 `ssh-tcp` / `local-tcp` 宿主进程不做日志/token 自动识别。
- **不接管生命周期**：不提供停止、重启、升级、恢复外部实例；外部实例重启或 token 轮换后，由用户更新接入信息后重连。
- **不向外部实例注入或同步配置**：不做 `local-proxy` / `local-env` 模型凭据注入、第三方模型提供商同步、默认模型同步、npm 网络与环境变量注入；外部实例使用自己的模型配置与凭据。
- **不做配置/数据同步、模型/环境注入与插件更新**：不把本地插件配置、数据、模型供应商、默认模型、npm 网络或环境变量写入外部实例；仅允许经显式确认的插件安装/卸载（走外部 DSH 自身的 `pluginManager`）。插件更新、配置/数据同步等仍由外部实例自己的 UI 操作，或后续另行评审。
- **不支持无 SSH 的远程直连 HTTPS 入口（已决定不做）**：出于安全考虑，远程接入必须经 SSH 转发的本机回环网关；不实现直连远程 HTTPS、企业反向代理、TLS 终止、Cookie 改写等载体，本机 DSH/Docker 则走本机回环载体。
- **不自动适配 Kubernetes、Windows 容器、Podman**：本机 Docker 指本机可用的 `docker` CLI 所连接的、运行 Linux 容器的 Docker daemon（含 Docker Desktop 的 Linux 容器与本机 Docker Engine）；本机 `docker ps` 会列出其运行中容器，但仍由用户选择并填写端口/token。其他执行器后续可复用同一载体接口。
- **不做多用户权限模型**，不共享或代管他人的 token。

## 2. 术语与核心决策

| 术语 | 含义 |
|---|---|
| 托管运行时（managed） | 本插件在远端托管根下安装、启动并拥有的 DSH 进程；现有全部行为 |
| 外部运行时 / 已接入运行时（attached） | 已在本插件之外启动的 DSH 进程；插件只作为客户端接入 |
| 接入主机（attach host） | 本地保存的一条接入配置，代表一个可打开的外部运行时；在主列表中与 SSH/WSL 主机并列，但来源为 `attach` |
| 接入载体（carrier） | 本地控制面到外部 DSH HTTP 端口的字节通道：`ssh-tcp`、`local-tcp` 或 `docker-exec`（`via: 'ssh' \| 'local'`） |
| 本地网关（gateway） | 插件在本地 `127.0.0.1:<localPort>` 监听、把浏览器/webview 流量经载体转发到外部 DSH 的 TCP 网关；沿用现有 `Tunnel` 的角色 |
| 启动 token | DSH 启动后打印在入口 URL 中的进程凭据，例如 `http://127.0.0.1:3080/?token=...`；用于换取会话 Cookie |

核心决策：

- **D1：attach 是独立的主机来源与生命周期。** 新增 `AttachHostRecord` 与本地存储文件，不复用 `ManualMachine` 的托管语义；`MachineInfo.source` 增加 `'attach'`，并带 `ownership: 'managed' | 'attached'` 供界面与工具判断。同一套 attach 模型同时覆盖远程（SSH）与本机（无需 SSH）接入。
- **D2：本地渲染与认证方式不变。** 仍然由本地回环网关承载原始 TCP，窗口加载 `http://127.0.0.1:<localPort>/?token=<token>`，DSH 用 token 换 Cookie；桌面 webview 分区、多标签与外部浏览器模式全部复用。网关透传 HTTP 与 WebSocket，不解析、不改写报文。
- **D3：不伪造 `RunInfo`。** 会话类型拆分为托管与接入两类（判别联合），接管流程不进入 install/profile/start 等托管代码；没有 `paths` / `runtime` / `run.pid` 这些托管概念的外部实例不会被误杀或误重启。
- **D4：最小侵入、写操作显式确认。** 外部实例上新增的运行时对象只有 `docker-exec` 模式的临时 Node 中继进程（同机或容器内）；不自动写远端/容器文件、不监听容器端口、不自动重启外部实例。唯一对外部实例 profile 的写入是经用户显式确认的插件安装/卸载（由外部 DSH 的 `pluginManager` 执行），且不涉及配置/数据同步。
- **D5：需要信任用户提供的 token 与接入权限。** 接入的权限不超过用户已有的 SSH 权限或本机 Docker CLI/daemon 权限；本地网关只监听回环地址。

## 3. 场景与前置条件

### 3.1 共同前置条件

- 外部 DSH 为 0.3.x Web 服务，使用启动 token 认证；能从其启动输出/启动 URL 取得 token。无法取得时请重启该实例并保存新的入口 URL，再更新接入配置。
- 外部 DSH 在它的网络命名空间内提供 **明文 HTTP**（`--tls-cert`/`--tls-key` 的本地 TLS 监听与经外部 TLS 反向代理的入口均不在支持范围内；无 SSH 的直连 HTTPS 已决定不做，见 1.3）。
- 远程接入需要本地到该网络命名空间有 SSH 访问；SSH 账号可登录、且（远程 `docker-exec` 时）可执行 `docker exec`。
- 本机 Docker 接入不需要 SSH：本机 DSH 进程的用户能执行 `docker` CLI 并访问 Docker daemon（Docker Desktop 的 Linux 容器或本机 Docker Engine）。本机端口直连（L2）只要求已发布端口在本机回环可达；本机 `docker exec` 中继（L1）还要求容器内有可执行的 Node。

### 3.2 场景矩阵

| 场景 | 外部 DSH 的位置与监听 | 接入载体与目标 | 说明 / 要求 |
|---|---|---|---|
| H1 宿主上已有实例 | SSH 宿主机上监听 `127.0.0.1:3080` | `ssh-tcp`，`targetHost=127.0.0.1`，`targetPort=3080` | 最简单；只要求 SSH 转发可用 |
| D1 Docker，已发布端口 | 容器内监听容器网卡地址 `172.x.x.x:3080`，用 `-p 127.0.0.1:3080:3080` 发布到宿主机回环 | `ssh-tcp`，目标 `127.0.0.1:3080`（宿主机回环） | DSH 的 `--host` 不接受通配地址，只接受具体地址；发布端口要求 DSH 监听容器网卡地址而不是容器 `127.0.0.1` |
| D2 Docker，容器 IP 可从宿主访问 | 容器内监听容器 IP `172.x.x.x:3080`，未发布 | `ssh-tcp`，目标 `172.x.x.x:3080` | 容器 IP 由宿主机路由可达；容器重建后 IP 可能变化，需要用户更新配置 |
| D3 Docker，仅容器回环 + 无发布端口 | 容器内默认监听 `127.0.0.1:3080`，宿主机无该端口 | `docker-exec`（`via: 'ssh'`），`container` 从远程 `docker ps` 候选选择，`targetPort=3080` | 不要求重新启动或改监听地址；中继进程在容器网络命名空间内连接 `127.0.0.1:3080`；容器名/ID 自动列出供选择（可刷新、可手动回退） |
| L1 本机 Docker，仅容器回环 + 无发布端口 | 本机 Docker 容器内默认监听 `127.0.0.1:3080`，宿主机无该端口 | `docker-exec`（`via: 'local'`），`container` 从本机 `docker ps` 候选选择，`targetPort=3080` | 不要求重新启动或改监听地址；本机启动同一 Node 中继进程连接容器 `127.0.0.1:3080`；容器名/ID 自动列出供选择（可刷新、可手动回退） |
| L2 本机 Docker，已发布到本机回环 | 容器内监听容器网卡地址，`-p 127.0.0.1:3080:3080` 发布到本机 | `local-tcp`，`targetPort=3080` | 本机网关直连 `127.0.0.1:3080`；无需 SSH 与中继进程 |
| L3 本机宿主已有实例 | 本机直接运行的 DSH 监听 `127.0.0.1:3080` | `local-tcp`，`targetPort=3080` | 附带的直接收益：本机已有 DSH 也能接入，不需要 Docker |

> 典型容器里用默认参数启动的 DSH 只监听容器回环，因此 **`docker-exec`（远程 D3、本机 L1）是「真正接入已经在 Docker 里跑着、无需重新起」的关键路径**；`ssh-tcp`（远程）与 `local-tcp`（本机）覆盖已发布/可路由的场景，实现成本最低。远程与本机 `docker-exec` 共用同一中继脚本与帧协议，只是启动方式不同：远程经 SSH exec，本机用 `child_process.spawn` 直接启动本机 `docker exec`。本机与远程 Docker 的容器名/ID 都由接入表单通过对应位置的 `docker ps` 自动列出供选择（见 7.3）：本机自动扫描/刷新，远程显式点击「扫描远程容器」/刷新。

### 3.3 关于 `--trusted-host`

已核对当前安装的 DSH 0.3 文档（见第 13 节）：其连接栅栏接受 **loopback authority**、监听器绑定地址以及 `--trusted-host` 点名的 authority。本地网关始终让浏览器以 `http://127.0.0.1:<localPort>` 访问，Host/Origin 是 loopback，因此 **接入已有实例不要求对端原先带某个 `--trusted-host` 参数，也不需要改写 Host/Origin**。托管实例启动参数中的 `--trusted-host 127.0.0.1:<localPort>` 维持现状，不作为 attach 的前提。

若以后允许从非 loopback 地址打开远端窗口，才需要 `--trusted-host` 或专门代理设计；当前不做。

## 4. 总体架构

```mermaid
flowchart LR
  UI["本地渲染容器<br/>webview / 浏览器标签"] -->|"HTTP + WebSocket<br/>127.0.0.1:localPort"| GW["本地回环网关（复用 Tunnel）"]
  UI --> EV["本地 /api/open 或 ui-events"]
  EV --> SVC["RemoteWorkspaceService<br/>Attach 会话"]
  SVC --> GW
  SVC --> API["RemoteApi<br/>token 换 Cookie + RPC 探活"]
  API --> GW
  GW -->|"ssh-tcp<br/>openChannel(port)"| SSH["SshTransport.forwardOut(targetHost, port)"]
  GW -->|"docker-exec via ssh"| RELAY["SSH exec 启动的<br/>容器内临时 Node 中继"]
  SSH --> DSH1["远程宿主 / 已发布端口 / 可达容器 IP 的 DSH"]
  RELAY -->|"127.0.0.1:targetPort"| DSH2["远程容器回环上的 DSH"]
  GW -->|"local-tcp<br/>127.0.0.1:targetPort"| DSH3["本机已有 DSH<br/>或本机已发布容器端口"]
  GW -->|"docker-exec via local"| LRELAY["本机 docker exec 启动的<br/>容器内临时 Node 中继"]
  LRELAY -->|"127.0.0.1:targetPort"| DSH4["本机容器回环上的 DSH"]
  SVC -. "可选只读 dshHome" .-> FS["SFTP 读 workspace.json / 本机读取<br/>或 docker exec cat"]
  SVC --> STORE["attach-hosts.json + machine-secrets.json"]
```

职责：

- **Attach 主机配置**：只保存在本地（第 5 节），包含 SSH 参数、载体参数、可选 `dshHome` 与只写密钥引用。
- **载体**（第 7 节）：负责在外部 DSH 所在网络命名空间内打开一个 TCP 通道（远程宿主 SSH 转发、本机直连、远程/本机 `docker exec` 中继）。对上层只暴露极小的通道接口；不负责认证，也不解析 HTTP。
- **本地网关**：绑定 `127.0.0.1:<localPort>`，每个本地连接调用载体的 `openChannel(targetPort)` 打开到外部 DSH 的连接并双向 pipe。对 HTTP/WS 透明。
- **RemoteApi**：沿用现有 `src/host/remote-api/client.ts`，经本地网关做 `GET /?token=...` 换 Cookie，再调用 `POST /api/pluginManager/listBundles` 做协议探活；随后供本地插件清单与经显式确认的插件安装/卸载使用。无论外部 DSH 在远程、本机还是容器里，这一层完全相同。
- **服务层 Attach 会话**：不进入 `ensureRuntime` / `ensureProfile` / `startRuntime` / `stopRuntime`；接入状态只包含传输、载体、网关、`RemoteApi`、token（内存）与接入配置。

建议的载体/网关抽象（实现细节可调整，语义如下）：

```ts
interface AttachCarrier {
  /** 在外部 DSH 的网络命名空间内打开到 targetPort 的字节通道；目标地址由载体配置决定 */
  openChannel(targetPort: number): Promise<RemoteChannel>
  close(): Promise<void>
}

// Tunnel 不再固定 transport.forwardOut('127.0.0.1', remotePort)，而是由调用方注入 opener：
//   managed        : (port) => transport.forwardOut('127.0.0.1', port)
//   attach ssh-tcp : (port) => transport.forwardOut(targetHost, port)
//   attach local-tcp: (port) => net.connect({ host: '127.0.0.1', port })
//   attach docker-exec (via ssh/local): (port) => relay.openChannel(port)
```

## 5. 配置、数据模型与界面

### 5.1 本地记录

新增 `attach-hosts.json`（位于本地 profile 数据目录，权限同其他本地数据文件），与现有 `machines.json` 分离。示例类型：

```ts
type AttachCarrierConfig =
  | {
      kind: 'ssh-tcp'
      /** 在 SSH 宿主机的网络命名空间内解析的目标地址；默认 127.0.0.1 */
      targetHost: string
      targetPort: number
    }
  | {
      kind: 'local-tcp'
      /** 本机 127.0.0.1 上的端口；适用于已发布到本机回环的容器端口或本机宿主 DSH */
      targetPort: number
    }
  | {
      kind: 'docker-exec'
      /** 远端经 SSH 启动 docker exec（'ssh'）；本机直接启动本机 docker exec（'local'） */
      via: 'ssh' | 'local'
      /** 容器名称或 ID；本机模式由 docker ps 候选选择后填名称（无名称用 ID），仍可手动输入 */
      container: string
      /** 容器网络命名空间内可连接的 DSH 地址；默认 127.0.0.1；实例只监听容器网卡 IP 时填该 IP */
      targetHost?: string
      /** 容器回环上的 DSH 端口（默认通常为 3080） */
      targetPort: number
      /** 容器内 Node 可执行文件；默认 "node" */
      nodePath?: string
    }

interface AttachHostRecord {
  id: string                 // attach:<随机 ID>，创建后不变
  name: string               // 本地显示名；默认 <host> 或 <container>
  createdAt: number
  /** ssh-tcp 与 via='ssh' 的 docker-exec 必填；本机载体（local-tcp、via='local'）省略 */
  ssh?: {
    host: string
    port: number             // 默认 22
    user: string
    identityFile?: string
  }
  carrier: AttachCarrierConfig
  /** 可选：外部实例的 DSH_HOME（位于 carrier 对应的命名空间内），仅用于只读列出工作区 */
  dshHome?: string
}
```

- **SSH 密码与 token**：两者都是本地只写密钥，放入现有 `machine-secrets.json`（`0600`，扩展 `MachineSecretRecord` 为 `{ password?: string; token?: string }` 并收紧归一化白名单），不进入 `attach-hosts.json`。`MachineInfo` 仅暴露 `hasPassword` / `hasToken`；本机载体不需要 SSH 密码。
- **本机载体的约束**：`local-tcp` 固定连接本机 `127.0.0.1`，不允许指定任意远程主机，避免成为通用网络代理；`docker-exec via local` 只能启动本机 `docker` CLI 并对用户填写的容器执行 `exec`。目标端口与容器名做与远程相同的校验。
- **回环端口**：复用 `ports.json`，按 attach 主机 id 记录首选本地端口。
- **SSH 主机密钥**：复用 `known-hosts.json` 的 TOFU 固定方式。
- **不缓存**外部实例的 `run/remote.json`、PID、URL 或运行时状态；外部实例的运行时信息只在连接内存中存在，展示用的地址仅由配置推导。
- 不提供跨机器同步布局或迁移；本地删除接入主机只删除本地记录和密钥。

### 5.2 本地 HTTP API

现有 `/api/dsh-remote-workspace/*` 为同源已鉴权接口。新增/扩展：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/attach-hosts` | 新建接入主机：名称、SSH 参数（含可选只写 password）、carrier 配置、可选 token 或启动 URL（只写） |
| POST | `/attach-hosts/update` | 更新接入配置；`password` / `token` 字段省略表示保留原密钥，传入新值则替换；`clearPassword` / `clearToken` 显式清除。`id` 必填 |
| POST | `/attach-hosts/remove` | 删除本地接入主机与密钥；若当前连接着先断开本地连接；不触碰远端 |
| GET | `/state` | 现有机器列表中加入 attach 主机；额外返回 `ownership`、`carrierKind`、接入摘要、`hasToken`，**绝不返回 token 或密码** |
| POST | `/connect`、`/connect/abort`、`/disconnect`、`/open`、`/operations/...` | 复用现有路径，按主机 `ownership` 分流 |
| POST | `/workspaces/remote` | attach 主机按第 8 节读取；不可用时返回空数组 |
| GET | `/machines/:id/plugins` | attach 主机已连接时可用（插件清单） |
| GET | `/local-docker/containers` | 本机只读：通过本机 `docker ps` 返回运行中容器候选与可用性状态，供「本机 Docker 容器」表单选择；失败不抛 500，返回 `available=false` 与原因；结构见 7.3 |
| POST | `/remote-docker/containers` | 远程只读扫描：用表单中的 SSH 参数（或已保存 attach 主机的 SSH/密码）临时执行远端 `docker ps`，返回同结构的容器候选与可用性；不保存配置/密码、不写日志；结构见 7.3 |
| POST | `/docker-runtime/detect` | 仅 Docker 模式：按 `via`（`local`/`ssh`）与容器名读取 `docker inspect` 与本次运行 `docker logs`，返回 `DSH_HOME`、目标 IP/端口与 token（仅同源响应用于表单自动填充）；不保存、不写日志；结构见 7.3 |
| POST | `/runtime/stop` | attach 主机返回稳定错误 `NOT_MANAGED`，不执行任何远端 operation |
| POST | `/plugins/plan` | attach 主机只允许生成插件 `install` / `uninstall`（含批量）计划：忽略/拒绝配置与数据同步开关，显示「将修改外部实例插件、不自动重启、无本地备份」告警；`update` / `sync` 动作返回 `ATTACH_UNSUPPORTED_OPERATION` |
| POST | `/plugins/apply` | attach 主机必须带 `confirmExternal: true`（用户显式确认后由 UI 附带），否则返回 `ATTACH_CONFIRMATION_REQUIRED`；仅执行计划中的安装/卸载，不执行配置/数据同步，不自动重启；构建脚本审批沿用现有独立确认 |
| 现有同步、模型同步、配置/数据备份恢复等入口 | attach 主机返回 `ATTACH_UNSUPPORTED_OPERATION`；不进入 managed 的备份/同步/重启分支 |

> 接入配置的创建/修改只允许通过本地已鉴权 UI 提交。现有 agent 工具与 slash 命令不允许接收密码、token 等密钥，因此**不新增可通过对话/工具创建或更新接入主机的能力**；它们只操作已配置好的 attach 主机。attach 主机上的插件计划/安装/卸载工具与命令可以调用，但必须经过 DSH 现有的一次性审批门禁/显式确认参数；其余写能力返回 `ATTACH_UNSUPPORTED_OPERATION`。

### 5.3 界面

**添加/配置接入主机**（工作区页新增入口「接入已有运行时」）：

- 基本信息：名称；仅 SSH 载体需要 SSH 主机、端口（22）、用户名、私钥路径（可选）、密码（可选，只写），与现有手动机器的 SSH 表单一致并复用同一套连接校验。本机载体不显示 SSH 字段。
- 接入方式（四选一，按「运行位置 + 接入载体」区分）：
  - 「SSH 转发（端口已可达）」：目标地址默认 `127.0.0.1`、目标端口必填。提示可填宿主机回环端口、已发布端口或可从宿主访问的容器 IP；说明目标地址由 SSH 宿主机解析。
  - 「远程 Docker 容器（SSH + docker exec）」：填写 SSH 连接后点击「扫描远程容器」，插件用当前 SSH 参数临时连接宿主机执行远端 `docker ps`，列出运行中容器；候选显示名称/短 ID、镜像、状态与端口摘要，支持搜索。选择候选后自动填入「容器名/ID」（优先名称，无名称用 ID）并**自动尝试识别运行时元数据**（见 7.3：读取容器本次运行日志与 inspect 配置填入 token、DSH_HOME、目标 IP/端口；也可点击「自动识别 token 与 DSH_HOME」手动触发）；仍允许手动输入，扫描失败时可刷新重试并查看原因。打开已保存的此类主机配置且 SSH 密码已保存（或使用密钥）时可自动扫描一次；新建或修改 SSH 参数后由用户点击扫描，避免每次输入都发起 SSH 连接。其余填写容器内端口（默认 3080）、可选 Node 路径（默认 `node`）以及**可选容器内目标地址**（默认 `127.0.0.1`；识别到非回环 IP 时会自动填入，例如 `172.18.0.7`）；粘贴启动 URL 时可自动带出非回环主机名与端口。提示不要求发布端口、不改变容器监听地址，但要求 SSH 账号能执行 `docker exec` 且容器内有 Node。
  - 「本机 Docker 容器（本机 docker exec）」：不需要 SSH。进入该模式、打开已保存的此类主机配置或点击刷新时，表单自动调用本机 `docker ps` 列出运行中容器；候选显示名称/短 ID、镜像、状态与端口摘要，支持搜索。选择候选后自动填入「容器名/ID」（优先名称，无名称用 ID），并自动尝试从本机 `docker inspect`/`docker logs` 识别运行时元数据（也可手动点击识别）；仍允许手动输入。扫描不可用时在字段下方显示原因，保留手动输入回退。其余填写容器内端口（默认 3080）、可选 Node 路径与可选容器内目标地址（同上，默认 `127.0.0.1`）；提示适用于本机 Docker Desktop 的 Linux 容器或本机 Docker Engine，要求本机 DSH 进程可执行 `docker` CLI 且容器内有 Node。**扫描只获取容器身份与展示元数据；选择后的自动识别另行读取当前运行日志与配置，不自动连接或保存。**
  - 「本机端口直连（127.0.0.1）」：只填本机端口。适用于已通过 `-p 127.0.0.1:<端口>:<端口>` 发布到本机回环的 Docker 容器，或本机宿主直接启动的 DSH。
- 启动 token：一个密码型输入框 / 文本域，可粘贴完整的启动 URL（界面本地解析出 `token`，不展示也不写日志）；或单独粘贴 token。已保存时只显示「已保存」，留空表示保留，另设「清除」，与现有 SSH 密码的只写语义一致。若粘贴的 URL 带有端口且目标端口为空，可在表单中自动填入（用户仍可修改）。
- 高级（可选）：`DSH_HOME`（位于载体对应命名空间内的绝对路径）。提示「仅用于只读列出工作区；不提供时仍可连接并打开远端窗口，只是主机卡不显示工作区快捷入口」。Docker 容器模式填容器内路径；本机端口直连只有目标本就是本机宿主 DSH 时该路径才可直接读取，已发布端口的容器请留空或改用 Docker 容器模式。

**主机卡片**：

- 来源标记「已有运行时 / 外部实例」，显示载体摘要（如 `ssh 隧道 → 127.0.0.1:3080`、`本机直连 → 127.0.0.1:3080`、`docker exec api → 容器内 127.0.0.1:3080`）与本地回环地址。
- 操作：连接/重试、连接中中断、断开、配置…、移除；隐藏/显示、打开窗口复用现有交互。**不显示「停止远端运行时」**（`stopRuntime` 对 attach 返回后端错误，作为防御）。
- 配置弹窗对 attach 主机只显示接入相关项，隐藏托管专属的 npm 网络、镜像源、Node 下载源、自定义环境变量、模型凭据来源。`dshVersionOverride`、`profileName` 等托管设置不作用于 attach 主机。
- 远端插件页对 attach 主机：显示远端插件清单与状态；允许安装与卸载（含批量安装/卸载），但隐藏/禁用「更新」「批量更新」、配置同步、数据同步及备份恢复；页面明确提示「将修改外部实例的插件，不自动重启该实例，不备份/同步配置与数据」。选择安装/卸载后先生成 Plan 预览，再弹出独立显式确认框（列出主机名、动作、插件名与版本、影响与「不自动重启」提示；默认焦点在取消，不提供「以后不再提醒」）；用户确认后才调用 apply。若外部实例返回需重启，页面提示用户自行重启外部实例后重新连接/更新 token。若安装触发构建脚本审批，沿用现有独立审批流程，重试安装/卸载同样需要重新显式确认，不因之前确认而自动放行。
- 探活失败或 token 失效时照常显示连接错误，不修改外部实例。
- 所有新增文案进入中英文 i18n 字典；操作步骤与日志不包含 token。

## 6. 连接流程与状态机

### 6.1 建立接入连接

```mermaid
sequenceDiagram
  autonumber
  participant U as 本地用户/窗口
  participant LH as 本地宿主（Attach 流程）
  participant CH as 接入链路（SSH / 本机 docker CLI / 本机 TCP）
  participant C as 载体（ssh-tcp / local-tcp / docker-exec）
  participant GW as 本地网关 127.0.0.1:localPort
  participant RT as 外部 DSH（宿主或容器内）
  U->>LH: 点击「连接」
  LH->>CH: 建立接入链路（远程用 SshTransport.connect，本机无需 SSH）
  LH->>C: 按配置创建载体并完成握手（docker-exec 启动容器内临时中继）
  LH->>LH: 取本地空闲回环端口（首选 ports.json 中的端口）
  LH->>GW: 监听 127.0.0.1:localPort，opener = carrier.openChannel
  LH->>GW: 经网关 GET /?token=... 换 Cookie
  GW->>C: openChannel(targetPort)
  C->>RT: TCP 连接（SSH forwardOut / 本机直连 / 中继连容器 127.0.0.1:targetPort）
  RT-->>LH: 303 + Set-Cookie（或错误）
  LH->>RT: POST /api/pluginManager/listBundles（RPC 协议探活）
  alt 成功
    LH-->>U: 状态 connected；保存内存会话
    U->>GW: 打开 http://127.0.0.1:localPort/?token=...
    GW->>RT: 透传 HTTP + WebSocket
  else 失败
    LH->>GW: 关闭网关；关闭载体与接入链路
    LH-->>U: status failed + 稳定错误码；不改动外部 DSH
  end
```

步骤与规则：

1. **校验输入**：`name` 非空；`targetPort` 为 1–65535 的整数；`ssh-tcp` 或 `docker-exec via ssh` 要求 SSH 字段与端口合法；`docker-exec` 的容器名非空、符合 Docker 名称字符集，`targetHost` 可选（默认 `127.0.0.1`，不能含空白）；`dshHome` 若填写必须为绝对路径。token 与 SSH 密码只从本地 secret store 读取。
2. **接入链路**：远程载体复用 `SshTransport.connect`，支持私钥文件/默认密钥文件与密码（沿用现状）、known-hosts 首次信任并固定、取消信号；连接失败 → `ATTACH_SSH_FAILED`（具体文案沿用现有 SSH 错误分类）。`local-tcp` 不需要建链；本机 `docker-exec` 不需要 SSH，直接使用本机 Docker CLI。
3. **载体初始化**：`ssh-tcp` 与 `local-tcp` 无需额外进程；`docker-exec` 启动一个容器内中继（远程经 `SshTransport` 的独立 exec 通道执行 `docker exec -i`；本机通过 `child_process.spawn('docker', ['exec', '-i', ...])`），等待中继就绪帧。容器不存在、Docker/CLI 不可用或无权限、Node 不存在、`docker exec` 被中止 → `ATTACH_CARRIER_FAILED`，错误详情截断并脱敏。
4. **本地网关**：优先使用 `ports.json` 中该主机的端口，否则分配临时回环端口。若端口被占用：**释放并重新分配，重试（有上限）后更新 `ports.json`；绝不停止外部运行时**。这与 managed 不同：managed 因为启动时带 `--trusted-host 127.0.0.1:<localPort>` 且需要重启才能改变，所以原逻辑在冲突时会停止自己刚启动的实例；attach 没有任何需要重启的远端参数，换本地端口即可。网关只绑定 `127.0.0.1`。
5. **认证与探活**：经本地网关执行现有 `RemoteApi.connect(localPort, token)`（`GET /?token=...`，须得到 `Set-Cookie`），再调用 `pluginManager/listBundles`。两步都通过才进入 `connected`：
   - 网关能连但连接被拒/被重置/超时 → `ATTACH_UNREACHABLE`（目标端口没在监听，或容器内地址不对）。
   - token 交换返回 401/403 或无 Cookie → `ATTACH_AUTH_FAILED`（token 错误或已随进程重启而变化）。
   - 得到 Cookie 但 RPC 非 200/非 JSON/`missingResult` → `ATTACH_PROTOCOL_UNSUPPORTED`（对端不是兼容的 DSH 或不是完整 Web 服务）。
   - 探活失败同样只清理本地资源，不触碰外部进程。
6. **保存会话**：仅在内存中保存载体、网关、`RemoteApi`、token 与配置快照/etag；设置 `status.state='connected'`、`localPort`、`remotePort=targetPort`。`runtimeVersion` 对 attach 不伪造；如需要展示则显示「外部实例（未校验版本）」。
7. **打开窗口**：复用 `openWindow` / `openWhenConnected` / `ui-events`：本地窗口拿到 `http://127.0.0.1:<localPort>/?token=...`。窗口加载、会话选择、终端、文件上传下载等都在远端 DSH 内完成，网关只透传字节；现有 webview 分区与标签栏无需修改。

### 6.2 状态与操作

- 状态机只走 `disconnected → checking → tunnelling → connected`，任一步失败进入 `failed`；不使用 `provisioning` / `starting`。操作步骤为：接入链路（远程为 SSH 连接；本机可省略）/ Docker 中继（必要时）/ 本地网关与认证；不显示「准备运行时」「启动」步骤。
- `connect` 过程中 `abortConnect`：置取消信号，关闭网关、中继与接入链路（如有），最终 `disconnected` 或 `failed`（`ABORTED`）；不杀死外部 DSH。
- `disconnect`：关闭本地网关、载体（含中继子进程）与 SSH 连接（如有），清空会话；外部 DSH 与容器保持原样。再次连接会重新做完整校验。
- `openWhenConnected` 若尚未连接会先 connect；成功后经 UI 事件打开窗口；失败返回稳定错误。
- attach 插件的 `plan` / `apply` / 卸载：执行前检查 `ownership` 与连接态；只允许 `install` / `uninstall`（含批量），`update` / `sync` 与同步入口返回 `ATTACH_UNSUPPORTED_OPERATION`；`apply` 必须带用户显式确认标记 `confirmExternal: true`，缺失返回 `ATTACH_CONFIRMATION_REQUIRED`。安装/卸载仅调用外部 DSH 的 `pluginManager` RPC，不读取/写外部配置与数据，不进入 managed 的备份、同步、重启分支。
- 外部 `pluginManager` 返回 `restart-required` 时：操作本身按完成记录并附带「需要手动重启外部实例」的结果/提示（`restartRequired: true`，提示码 `ATTACH_RESTART_REQUIRED`），**绝不自动调用 `restartSessionRuntime` / `stopRuntime`**。外部实例重启后 token/端口可能变化，按上一节提示用户更新配置并重连；若环境提供无需重启的热应用则按其结果正常完成。
- 外部实例重启、崩溃、token 轮换：本地网关不会自动重建外部进程。下一次连接/操作探活失败时返回 `ATTACH_AUTH_FAILED` 或 `ATTACH_UNREACHABLE`，界面提示更新 token/目标端口后重试。连接中断后旧会话按现有 disconnected/失败路径清理。
- `stopRuntime`：attach 主机返回 `NOT_MANAGED`，不创建操作；`/remote-workspace stop` 与 agent 工具 `remote_workspace_stop_runtime` 沿用该错误。

### 6.3 错误码

| 错误码 | 含义 |
|---|---|
| `INVALID_ATTACH_CONFIG` | 配置校验失败（缺少必填项、端口非法、非法容器名/路径等） |
| `ATTACH_TOKEN_MISSING` | 未保存启动 token |
| `ATTACH_SSH_FAILED` | SSH 连接/认证/主机密钥失败（可沿用现有 SSH 错误细节） |
| `ATTACH_CARRIER_FAILED` | Docker 中继无法启动（容器不存在、Docker/CLI 不可用或无权限、容器内 Node 不可用等） |
| `ATTACH_UNREACHABLE` | 载体到目标端口的 TCP 连接失败/超时/被重置 |
| `ATTACH_AUTH_FAILED` | token 交换被拒或未得到 Cookie |
| `ATTACH_PROTOCOL_UNSUPPORTED` | 对端不是兼容的 DSH 0.3 认证 API |
| `NOT_MANAGED` | 对 attach 主机调用了仅托管实例支持的操作（如停止运行时） |
| `ATTACH_UNSUPPORTED_OPERATION` | 对 attach 主机调用了不支持的能力（插件更新/同步、配置/数据同步、模型同步、备份恢复等） |
| `ATTACH_CONFIRMATION_REQUIRED` | 对 attach 主机执行插件安装/卸载时缺少显式确认（`confirmExternal` 不为 true） |
| `ATTACH_RESTART_REQUIRED` | 外部插件管理器提示需要重启外部实例；插件不会自动重启，提示用户自行处理 |

错误消息不得包含完整启动 URL 或 token（沿用 managed 的脱敏做法）；操作日志只记录步骤与错误摘要。

## 7. 接入载体实现

### 7.1 `ssh-tcp`：SSH 端口转发

- 复用现有 `SshTransport` 与 `ssh2` 的 `forwardOut`。实际上 `SshTransport.forwardOut(remoteHost, remotePort)` 已支持任意目标 host，只有 `Tunnel` 层目前写死 `'127.0.0.1'`（`src/host/tunnel/forward.ts`）。
- 改动：为 `Tunnel` 注入 opener（或目标 host 参数），managed 调用保持 `forwardOut('127.0.0.1', remotePort)`；attach 使用配置的 `targetHost` 与 `targetPort`。
- `targetHost` 可以为 `127.0.0.1`（SSH 宿主机回环，对应 H1、D1）、容器 IP（D2）或其他 SSH 宿主机可达地址；由远端 sshd 解析/连接。无需额外服务端组件，不需要远端执行任何命令。
- `dshHome` 若填写：仅通过 SFTP 只读读取 `<dshHome>/storages/workspace.json`。适合 DSH 运行在 SSH 宿主机上、或容器内 DSH_HOME 被挂载到宿主机可读路径的情况；否则留空并放弃工作区快捷列表。

### 7.2 `local-tcp`：本机端口直连

- 适用于 L2/L3：本机已发布到回环的容器端口，或本机宿主直接运行的 DSH。载体 opener 直接 `net.connect({ host: '127.0.0.1', port: targetPort })`；不建 SSH、不启子进程、不需要容器内有 Node，也不需要容器内中继。
- 目标地址固定为 `127.0.0.1`，只接受校验后的 `targetPort`（1–65535）；不提供任意 host 参数，避免把插件变成可访问任意主机的代理。
- 本机 Docker 已发布端口场景要求容器内 DSH 监听容器网卡地址（DSH 的 `--host` 不接受通配地址）；若容器内 DSH 只监听容器回环，Docker 的端口发布无法到达它，应改用 `docker-exec via local`（L1）。
- `dshHome` 只适用于本机宿主可直接读取的路径（L3 本机宿主 DSH）；已发布端口的容器在宿主机文件系统里看不到容器内 `DSH_HOME`，请留空或改用 Docker 容器模式。

### 7.3 Docker 容器候选发现（本机与远程 `docker ps`）

本机与远程 Docker 的 `docker-exec` 表单都提供运行中容器候选，用户从自动列出的名称/ID 中选择；也可刷新或手动输入回退。两边共享同一候选结构：

```ts
interface DockerContainerCandidate {
  id: string        // 完整容器 ID
  shortId: string   // ID 前 12 位，用于展示/兜底
  name: string      // Docker 首个容器名（去掉前导 '/'）；无名称时用 shortId
  image: string
  state: string     // 如 running
  status: string    // 如 Up 3 hours
  ports: string     // Docker ps 的端口摘要文本，例如 127.0.0.1:3080->3080/tcp
}
```

**命令与解析（两边一致）**：

- `docker ps --no-trunc --format '{{json .}}'`：`docker ps` 默认只列运行中容器，`--no-trunc` 保留完整 ID。
- 本机：本地宿主进程用 `child_process.execFile('docker', ['ps', '--no-trunc', '--format', '{{json .}}'], { timeout: 5000, maxBuffer: 2 * 1024 * 1024, windowsHide: true })`；固定 argv、不经过 shell、不拼接任何用户输入，CLI 从本机 DSH 进程的 PATH 查找。
- 远程：用 `SshTransport.runCommand` 在 SSH 宿主机执行同一固定命令（format 字符串为固定常量，不含用户输入；命令经既有 SSH 连接执行）。扫描总超时 15 秒（含临时 SSH 建连），stdout 设上限，扫描完关闭临时 SSH 连接（若该 attach 会话已连接，也可复用其现有 transport）。
- 两边都按行解析 JSON，最多映射 200 条，仅返回上表白名单字段（`Labels`、`Mounts`、`Command`、`Env` 一律丢弃；缺失/非字符串字段按空字符串处理）。不读取容器环境变量、日志或 DSH 启动 URL/token；输出非法或退出码非零按扫描失败处理。

**接口返回**：

- 本机：`GET /api/dsh-remote-workspace/local-docker/containers`，无入参。
- 远程：`POST /api/dsh-remote-workspace/remote-docker/containers`，入参为表单当前的 `{ ssh: { host, port, user, identityFile? }, password?: string, attachHostId?: string }`；`password` 仅作本次临时 SSH 建连使用，不落盘、不写日志。编辑已保存主机且未改 SSH 目标、密码留空时，可传 `attachHostId` 复用本地已保存的密码；传了新密码则只用新密码。SSH 建连沿用 `SshTransport` 校验与 `known-hosts` TOFU：显式扫描视为用户发起的连接，首次指纹按既有流程固定；扫描结束即关闭临时连接，不改变 `attach-hosts.json`。
- 两者成功/失败都返回同构结果：`{ available: boolean, containers: DockerContainerCandidate[], reason?: string, message?: string }`。`reason` 取值：`DOCKER_CLI_UNAVAILABLE`、`DOCKER_DAEMON_UNAVAILABLE`、`DOCKER_PERMISSION_DENIED`、`DOCKER_TIMEOUT`、`DOCKER_SCAN_FAILED`，以及远程专用的 `SSH_UNREACHABLE`、`SSH_AUTH_FAILED`。未安装 `docker` CLI、daemon 未启动、当前用户无权限、超时、输出非法或退出码非零均返回 `available=false` 与分类原因（消息截断并脱敏，不回显大段原始 stderr），**不使表单不可用**：界面显示原因并保留手动输入容器名/ID 的能力。

**触发时机**：

- 本机 Docker 模式：选择「本机 Docker 容器（本机 docker exec）」、打开已保存的此类主机配置或点击「刷新」时自动调用 `GET /local-docker/containers`；不做后台轮询，不在连接/断开/空闲时执行。远程模式不调用本机 `docker`，本机模式不扫描远程宿主。
- 远程 Docker 模式：新建或修改 SSH 参数后，由用户显式点击「扫描远程容器」或「刷新」调用 `POST /remote-docker/containers`，避免每次输入都发起 SSH 连接；打开已保存且 SSH 凭据齐全（有保存密码或使用密钥）的此类主机配置时自动扫描一次。扫描不自动保存表单、不自动连接。

**选择与输入语义**：

- 用户选中候选后表单写入 `container = name`（可读且在容器重启后通常保持稳定；无名称时用 `shortId` 兜底），同时显示短 ID 辅助辨识，并自动尝试运行时元数据识别（见下方）；`nodePath` 不会被自动修改，识别不到的字段保持原值。已保存容器不在当前运行列表时保留该值并标注「当前未在运行列表中」，允许刷新或重新选择。
- 候选为可搜索下拉，同时保留手动输入容器名/ID。扫描失败、刚启动的容器尚未出现、或用户要填写未列出容器时都可直接输入；点击刷新重新扫描。扫描结果只在表单内使用，不写入 `attach-hosts.json`，不作为后台缓存。候选最终仍以连接时 `docker exec` 是否成功为准；容器改名/重建后刷新并重新选择即可。

**Docker 运行时元数据识别（`DSH_HOME` / token / 目标地址）**：

- **范围**：仅 `docker-exec` 的远程（SSH）与本机（本机 Docker CLI）容器模式。普通 `ssh-tcp` / `local-tcp` 宿主进程不读取进程日志，token 与 `DSH_HOME` 仍由用户填写；本机 Docker 识别要求本机 DSH 进程的 PATH 中能找到 `docker`。
- **触发**：用户从扫描候选选择容器（输入值匹配候选名/ID）时自动尝试一次；或点击「自动识别 token 与 DSH_HOME」按钮。不后台轮询，不在扫描 `docker ps` 时读取日志，也不自动连接/保存。
- **只读命令**：先 `docker inspect <container>`（固定命令/参数，容器名经校验）读取 `State.Running`、`State.StartedAt`、`Config.Env`；容器未运行则识别失败。再 `docker logs --tail 5000 --since <State.StartedAt> <container>` 只读取**当前这次运行**的日志（避免拿到上次启动遗留的旧 token），合并 stdout/stderr；远程经 SSH 执行（超时/输出上限，复用与扫描相同的 SSH 参数与 `attachHostId` 已保存密码规则），本机用 `execFile('docker', [...])`，均不经过 shell 拼接用户输入。
- **解析**：`DSH_HOME` 优先取 `Config.Env` 中的 `DSH_HOME=`，否则解码日志里的 `DSH_HOME=...`（如 `[dsh] DSH_HOME=/home/dsh/.dsh`）；token 取最后一条 `dsh web: http(s)://.../?token=...` 启动 URL 的 query 参数；`targetPort` 与 URL 端口一致；仅当 URL host 是**非回环 IP 字面量**（如 `172.18.0.7`）时自动填 `targetHost`，若是域名（可能来自 `--public-url`）则保留默认 `127.0.0.1` 以免误填。
- **返回与保存**：`POST /api/dsh-remote-workspace/docker-runtime/detect` 返回 `{ found, token?, dshHome?, targetHost?, targetPort?, missing: ('token'|'dshHome')[], message? }`。token 只在这次显式/选候选的响应中交给同源本地表单用于填入只写输入框，**响应不缓存、不写日志、不落盘**；点击「保存接入配置」后才写入本地 `machine-secrets.json`。`found` 表示找到 token；部分命中时填入命中的字段并提示缺少项，全部失败时保留用户已填/已保存的 token 与 `DSH_HOME` 并允许手改。
- **失败与限制**：`docker inspect` / `docker logs` 失败、超时、权限不足、容器未运行、`printUrl: false`、日志被关闭/轮转、使用不含 DSH 启动行的日志驱动时都返回缺失项与脱敏原因（`token=...` 被替换为 `token=***`），不回显容器日志正文；用户可继续手动填 token/`DSH_HOME`。该识别依赖容器自身输出 token 的启动日志，不等价于从 DSH API 获取凭据；未启动/已停止的容器需启动后重新识别。
- **安全边界**：`docker logs` 会暴露容器 stdout/stderr，其中可能含 DSH 启动 token 或其他应用日志。本功能只在用户主动选择候选或点击识别时执行（不自动、不后台），token 视同外部实例凭据仅保存在本地；请只在受信任的本机 DSH 上使用，不要把识别结果分享到对话或日志。

### 7.4 `docker-exec`：容器内 stdio 中继（远程经 SSH / 本机经本机 Docker CLI）

**目标**：在远程或本机 Docker 容器里已经有 DSH 在运行、且它只监听容器回环（默认）也没有发布端口时，不重启、不改监听、不写容器文件，也能从本地访问它的 HTTP/WS。

**路径**：

```text
本地 webview → 127.0.0.1:<localPort> 本地网关（Tunnel 泛化）
   ├─ via='ssh'（远程）：复用 SSH 连接的独立 exec 通道
   │    → ssh 执行：docker exec -i <container> <nodePath> -e '<固定中继脚本>'
   └─ via='local'（本机）：本机 Node 直接 spawn docker CLI
        → docker exec -i <container> <nodePath> -e '<固定中继脚本>'
   → 容器内 Node 中继（仅 stdio，不监听 TCP 端口）
   → 连接 <targetHost>:<targetPort>（容器网络命名空间中的 DSH；targetHost 默认 127.0.0.1）
```

**启动层（两种 via 共用同一中继与 mux）**：

- **远程 `via: 'ssh'`**：给 `SshTransport` 增加 `openExec(command): Promise<Duplex/RemoteChannel>`（基于现有 `ssh2` Client 的 `exec`，返回可读写的 channel），不要用收集 stdout 的 `runCommand`。容器名、`nodePath` 经校验并 shell-quote 后才拼入命令；脚本正文为固定常量（非用户输入），不写入远端文件。
- **本机 `via: 'local'`**：用 `child_process.spawn('docker', ['exec', '-i', container, nodePath, '-e', RELAY_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] })` 启动，参数经 argv 直接传递、不经过 shell；`child.stdin`/`child.stdout` 作为帧通道，`stderr` 收集错误信息。`docker` 从当前本地 DSH 进程的 PATH 查找（Docker Desktop 的 Linux 容器集成已把它放入 PATH；本机 Docker Engine 同理）；找不到 CLI、daemon 不可达或当前用户无权限 → `ATTACH_CARRIER_FAILED`。不需要 `docker` 预先安装到容器内，也不需要为本机模式增加任何本地监听端口。
- 一条 attach 会话使用一个独立的 `docker exec` 通道/子进程承载全部本地连接；远程与本机只在「如何启动 docker exec 及其 stdio」上不同，帧协议、流控、清理与错误语义完全一致。

**中继协议（设计基线）**：

- 新的 `docker-relay-script.ts` 作为容器内脚本（类似 `src/host/wsl/relay-script.ts`，但载体是单条 `docker exec` 的 stdin/stdout，不再通过 WSL 本地端口）。控制端（本地）与 helper（容器内）通过同一条双工流传输定界二进制帧：

  ```text
  [type: 1 字节][channelId: 4 字节][length: 4 字节][payload: length 字节]  // 大端
  ```

  `type` 至少包含：helper→控制端的 `READY`/`OPENED`/`OPEN_ERROR`（错误码）/`DATA`/`CLOSE`/`WINDOW`；控制端→helper 的 `OPEN`（携带目标端口 u16；host 在 helper 启动时经 `DRW_RELAY_HOST` 环境变量固定为配置的 `targetHost`，默认 `127.0.0.1`）/`DATA`/`CLOSE`（或半关闭）/`WINDOW`。所有整数/长度做边界校验，单帧 payload 设上限（如 256 KiB）。
- **多路复用**：本地网关每接受一个本地 TCP 连接分配一个 `channelId`；helper 对每个 OPEN 在容器内 `net.connect({host:'127.0.0.1', port})`，建成后回 `OPENED`，随后双向转发。不同浏览器连接（HTTP keep-alive、WebSocket、并行资源请求）互不阻塞；单个 channel 失败只关闭对应本地 socket。
- **背压**：使用每通道信用窗口（例如初始 256 KiB，消费后回 `WINDOW`）；本地 socket 暂停读取/不继续发 DATA，helper 同理。禁止无界缓存；大帧拆分为小 DATA 帧。这样 DSH Web UI 的上传/下载或大量并发资源通过中继时不会因无界内存或某个慢连接拖垮整条会话。
- **生命周期**：`connect` 启动一次中继并等待 helper 的 `READY` 帧（错误写 stderr）；`disconnect`/`abort`/SSH 关闭/终止本机 `docker` 子进程时关闭 Docker exec channel 或结束本地子进程，helper 收到 EOF 后退出。helper 异常退出、通道关闭或本机子进程退出时，控制端关闭所有关联本地 socket 并标记会话不可用；下次连接重新创建。标准输出只走帧，诊断写 stderr，帧数据不写日志。
- **约束**：helper 在容器内默认以 `docker exec` 的用户运行，只需要能执行 `node` 并连接 `targetHost:<targetPort>`；它不开放任何监听端口，只向已获授权的本机控制端（远程模式由 SSH 权限约束，本机模式由本机用户/Docker 权限约束）提供已配置目标地址/端口的转发。实现中发现真实容器内 DSH 常按 `--host <容器IP>` 监听，因此 `targetHost` 必须可配置（不能只写死回环）。容器内不含 `node` 或 `nodePath` 不在 PATH 时给出 `ATTACH_CARRIER_FAILED` 并提示在高级项填写 Node 路径；DSH 能运行即通常意味着容器内有 Node，但路径/用户环境可能不同。
- **`dshHome` 只读**：`docker-exec`（两种 via 相同）若提供 `dshHome`，工作区列表通过一次 `docker exec <container> cat <dshHome>/storages/workspace.json` 只读读取（限制大小/超时，失败返回空列表并记录调试日志，不影响连接）。远程用 SSH 执行、经 shell-quote；本机用 argv 直接执行。不写容器文件、不做 `docker cp`。

### 7.5 明确不做的方向与后续候选项

- **已决定不做：`direct-https`**。不经过 SSH 直接访问已公开/可路由的 HTTPS 入口会引入 TLS 终止、Cookie `Secure`/作用域、Host/Origin 栅栏与本地网关代理等新的安全面；按 2026-12-19 评审结论不再列入设计或后续计划。
- Kubernetes `kubectl exec` / Podman：可在同一载体与发现接口语义下扩展，后续视需求另行评审。

## 8. 与现有模块的集成与能力矩阵

### 8.1 能力矩阵

| 能力 | managed 现状 | attach 首期 | 说明 |
|---|---|---|---|
| 连接 / 中断 / 断开 / 重试 | 有 | 有 | attach 跳过引导与启动 |
| 本地窗口渲染、远端 UI 的全部功能（会话、工具、终端等） | 有 | 有 | 远端 UI 本身运行在外部 DSH；本地只渲染，经原始 TCP 网关 |
| 主机卡列出工作区 | 读托管 `storages/workspace.json` | 仅配置了可读 `dshHome` 时 | 未配置/读取失败返回空；不影响窗口打开 |
| 外部实例的插件清单（本地查看） | 有 | 有（连接后经 RPC） | `GET /machines/:id/plugins` |
| 本地发起插件安装/卸载（含批量；Plan → 预览 → 显式确认 → Apply） | 有 | 有（仅 `install` / `uninstall`） | 经外部 DSH 的 `pluginManager`；必须 `confirmExternal`；不自动重启；构建脚本仍需独立审批 |
| 插件更新（含批量更新） | 有 | 无（`ATTACH_UNSUPPORTED_OPERATION`） | 可在外部 DSH 自己的 UI 操作；或显式卸载后再显式安装 |
| 配置/数据同步、SQLite 快照、备份恢复 | 有 | 无（`ATTACH_UNSUPPORTED_OPERATION`） | 不写外部配置/数据；本地插件不为外部实例创建备份 |
| 模型凭据：`local-proxy` / `local-env` / `remote-native` | 三种模式 | 仅外部实例自己的配置 | attach 不注入凭据、不下载本地模型/供应商配置 |
| npm 网络、镜像源、Node 镜像、环境变量、运行时升级/版本对齐 | 有 | 无 | 这些是启动/安装期能力 |
| 停止运行时 | 有 | 禁止（`NOT_MANAGED`） | 外部实例不归插件所有（无论远程或本机） |
| 本地插件列表对比、操作日志、i18n、窗口模式 | 有 | 有 | 沿用现有页面与设置 |
| agent 工具 / `/remote-workspace` | 全部 | list/status/connect/disconnect/open/插件清单/plan/apply/uninstall/操作查询 | 工具不接受密钥，不能新建/更新接入主机；安装/卸载必须经 DSH 一次性审批（命令需显式确认参数）；stop/update/sync 等返回明确错误 |

### 8.2 代码改造点（实现阶段）

- `src/shared/types.ts`：`MachineInfo.source` 加入 `'attach'`、`ownership`、`carrierKind`、`hasToken` 等；新增 `AttachHostRecord`（`ssh` 可选，按载体必填） / `AttachCarrierConfig`（含 `local-tcp`、`docker-exec.via`）/ `DockerContainerCandidate` / 操作错误码；`ApplyRequest`（或 `ApplyExtras`）增加 `confirmExternal?: boolean`，`PlanResult`/操作快照带 `external: true` 与 `restartRequired?: boolean`；`Settings` 不新增 attach 全局选项。
- `src/host/store.ts`：新增 `attachHosts` 的 `JsonFile`、归一化与校验；`MachineSecretRecord` 增加 `token?`。
- `src/host/service.ts`：
  - 会话判别联合：`ManagedSession`（保持现有 `runtime/paths/run/installConfig` 等）与 `AttachedSession`（`attachHost`、`carrier`、`token`、`remotePort`），公共 `tunnel/api/status`；`transport` 仅 SSH 载体（`ssh-tcp`、`docker-exec via ssh`）存在，本机载体没有 SSH transport，因此 `isConnected` 等公共判断不能再强制要求 `transport`。
  - `listMachines` 合并 attach 记录；新增 `addAttachHost` / `updateAttachHost` / `removeAttachHost`；`resolveMachine` 等按现有 id 规则兼容 `attach:` 前缀。
  - 新增 `ensureAttached(machine, op, t)`（第 6 节流程）；`connect` 按 `ownership` 分流。保持现有 `ensureConnected` 的 managed 逻辑不变或仅抽取公共部分。
  - `requireSession` 拆分为公共连接校验与 `requireManagedSession`；`openWindow` / `isConnected` / `publishOpenEvent` 对两类会话通用；`getRemotePluginsView` 只需公共会话（读取插件 RPC）。
  - 插件读写下放给 attach：`plan` 对 attach 只允许 `install` / `uninstall`（含批量），强制 `syncConfig=false`、`syncData=false`，不生成配置/数据预览，只基于本地插件版本解析安装 spec 与远端清单指纹，结果标记 `external: true` 并附带外部变更告警；`update` / `sync` 及配置/数据同步入口返回 `ATTACH_UNSUPPORTED_OPERATION`。
  - `applyPlan` / `apply` / `startApplyOperation`：attach 必须校验 `ownership` 且 `confirmExternal === true`，否则 `ATTACH_CONFIRMATION_REQUIRED`；只执行安装/卸载，跳过 `syncConfigToRemote` / `syncDataToRemote` 与本地备份/恢复；把 `installRemotePlugin` / `uninstallRemotePlugin` 依赖的 managed 部分（npm 网络日志、代理统计、`restartSessionRuntime`）拆成可选或仅托管路径，attach 只调用 `api.inspect` / `api.installBundle` / `api.removeBundle`（构建脚本审批沿用现有 `approvedBuilds` 流程）；返回 `restart-required` 时只记录 `restartRequired: true` 与提示，不重启外部实例。
  - `getRemoteWorkspaces` 根据所有权走不同只读路径；attach 的可选 `dshHome` 通过载体只读能力读取（`ssh-tcp` 经 SFTP；`docker-exec` 经 `docker exec cat`；`local-tcp` 本机宿主路径经本地 `fs`，已发布容器端口场景不支持）。
  - `disconnect` / `abortConnect` 的清理逻辑按会话类型分支；attach 永不调用 `stopRuntime` / `startRuntime`，shared cleanup 不得按 `run.pid` 发信号。
- `src/host/tunnel/forward.ts`：`Tunnel` 构造参数从 `(transport, remotePort)` 改为注入 opener（或增加 target host），保持 managed 调用兼容；本地监听始终仅 `127.0.0.1`。
- `src/host/ssh/transport.ts`：新增 `openExec`（M2，仅远程 `docker-exec via ssh` 使用）。
- 新文件：`src/host/attach/`（配置校验、载体接口、`ssh-tcp` / `local-tcp` 载体、`docker-exec` 载体的两种启动方式——SSH exec 与本机 `child_process.spawn`、Docker 中继脚本及控制端 mux、Docker 容器发现）。中继 mux 与现有 WSL relay 的帧思路可相互参考，但为避免回归，首期不必强行合并 WSL 实现；如抽取共用模块须保持 WSL 测试全绿。
- `src/host/attach/docker-discovery.ts`：共享 `DockerContainerCandidate` 解析/白名单/条数上限/原因分类；`discoverLocalDockerContainers()` 以 `execFile` 调 `docker ps --no-trunc --format '{{json .}}'`；`discoverRemoteDockerContainers(ssh, password)` 复用 `SshTransport.connect`/`runCommand` 临时执行同一命令并关闭连接；不持久化扫描结果或密码，便于假 SSH 单测。
- `src/host/attach/runtime-detect.ts`：`detectLocalDockerRuntime` / `detectRemoteDockerRuntime` 以只读 `docker inspect` + 当前运行 `docker logs` 识别 `DSH_HOME`、token、目标 IP/端口；解析与诊断脱敏独立可单测；不写本地存储/日志，不保存表单。
- `src/host/routes.ts`：新增 `/attach-hosts` 系列路由与输入白名单，以及 `GET /local-docker/containers`、`POST /remote-docker/containers`、`POST /docker-runtime/detect`；扫描接口失败返回结构化 `available=false` 而非 500；不复用托管 `setMachineConfig` 的字段。
- `src/host/tools.ts` / `commands.ts`：不新增接收密钥的工具；attach 主机允许 `remote_plugin_plan` / `remote_plugin_apply` / `remote_plugin_uninstall`（以及对应 slash 命令）但只接受安装/卸载，必须经过现有一次性审批门禁，命令 `apply` 需显式 `--confirm-external`；审批描述中列出外部实例与变更；`remote_plugin_sync`、`update`、`stop_runtime` 等返回 `ATTACH_UNSUPPORTED_OPERATION` / `NOT_MANAGED`；`list`/`status` 可显示「已接入（外部）」。
- `src/client/*`：工作区页「接入已有运行时」入口与表单/配置弹窗（四种接入方式；本机方式隐藏 SSH 字段；本机 Docker 模式进入/打开配置即自动扫描，远程 Docker 模式提供「扫描远程容器」/刷新并在已保存配置打开时自动扫描一次；均可搜索、可手动输入回退、显示加载/失败/空列表状态）。主机卡片按 ownership 隐藏停止、展示「外部实例」徽标；插件页允许安装/卸载但禁用更新、配置同步、数据同步与备份恢复，增加外部变更告警与二次确认对话框（显式 `confirmExternal`）；安装/卸载结果显示需手动重启提示；补充 `locales` 中英文文案。`WindowMode`、浮层标签管理与 `RemoteShell` 无需按来源改动。
- `README.md` / `docs/design.md`：功能说明与交叉链接在实现版本更新；本文为当前设计依据。

### 8.3 会话结构与防误操作

现有 `MachineSession` 以 `run/paths/runtime` 为前提（`service.ts` 的 `isConnected`、`requireSession`、`openWindow` 等）；接入会话没有这些字段。为避免用 `pid=0`、伪 `dshHome` 或伪 `RunInfo` 伪装成托管实例导致清理/重启逻辑误触，显式拆为：

```text
MachineSession = ManagedSession | AttachedSession
  ManagedSession  : ownership='managed'  + runtime + paths + run + installConfig + 原有字段
  AttachedSession : ownership='attached' + attachHost + carrier + token(内存) + remotePort + api + tunnel + transport?(仅 SSH 载体)
公共字段：status、tunnel、api；SSH 载体另有 transport
```

- 访问托管专属字段的函数参数类型直接要求 `ManagedSession`，调用前无法绕过；写操作路由与工具在服务层再按 `ownership` 校验并返回稳定错误。
- `AttachedSession` 不经过 `syncModelProviders`、`installEnv`、`ensureNode`、`ensureRuntime`、`ensureProfile`、`startRuntime`、`stopRuntime`；代码评审与测试需覆盖这一点。

## 9. 安全模型

1. **token 只存本地、只写不回显**：与 SSH 密码相同的本地 `0600` 密钥存储；状态接口只给 `hasToken`；UI 输入框不预填；日志、操作快照与错误消息脱敏；只在 `POST /machines/:id/open` 的同源已鉴权响应、或 UI 事件的长轮询通道里把带 token 的本地 URL 交给渲染进程（与现有 managed 行为一致）。
2. **本地回环**：网关只监听 `127.0.0.1` 的临时/首选端口；不监听局域网；每个 attach 主机独立端口。远端窗口仍在既有 webview partition 中隔离。
3. **传输链路**：远程 `ssh-tcp` 与 `docker-exec via ssh` 的流量都在 SSH 加密通道内；`docker-exec via local` 只通过本机 Docker CLI 到本机 daemon 的既有本地通道与其容器内临时中继通信；`local-tcp` 只连本机 `127.0.0.1`。启动 token 与 Cookie 绝不经明文网络离开本机（远程链路经 SSH 保护）。出于安全考虑已决定不做无 SSH 的远程直连 HTTPS/反代入口，因此不存在本地网关到远程 TLS 的证书与 Cookie 改写处理。
4. **对 DSH 栅栏的依赖**：本地网关让 DSH 看到的 Host/Origin 为 `http://127.0.0.1:<localPort>`，属于 loopback，被 DSH 0.3 接受；网关不修改头。这同时意味着本地任何能访问该回环端口的进程都在 DSH 的访问边界内——与现有托管隧道相同；插件不额外暴露端口。
5. **写操作仅限经显式确认的插件安装/卸载**：除用户显式确认后经外部 DSH 自身 `pluginManager` 执行的插件安装/卸载外，连接路径不创建远端/容器目录或文件，不写 `run/remote.json`，不修改 profile、配置或数据；不做配置/数据同步，本地插件不为外部实例创建备份或回滚快照。`docker-exec` 中继脚本通过命令行常量传入、不落盘，不监听 TCP；退出连接即清理本地子进程与通道。`dshHome` 只读读取，不写回。外部 DSH 自身运行产生的数据读写不受影响。
6. **外部实例写操作的显式确认**：插件安装/卸载的 Plan 预览必须标注「外部实例、动作、插件名/版本、将修改其插件、不自动重启、不备份/同步配置与数据」；UI 二次确认框默认焦点在取消、不提供「以后不再提醒」/永久放行；用户点击确认后调用才附带 `confirmExternal: true`，服务端缺少该标记一律拒绝。agent 工具与 slash 命令必须经 DSH 现有的一次性审批或在命令中显式传入确认参数，审批描述中列出外部变更；构建脚本审批保持独立，不因本次确认而自动批准。`restart-required` 仅提示用户自行重启外部实例，绝不自动重启。
7. **Docker 容器发现为受控只读查询；运行时识别为显式只读动作**：`docker ps` 扫描用固定 argv `execFile('docker', ...)`（本机）或固定 SSH 命令（远程），不接受用户拼接输入，只返回名称、ID、镜像、状态、端口等白名单字段，不读取环境变量、Labels、Mounts、Command、日志或 token。**另有的 Docker 运行时识别**（仅 `docker-exec` 模式，用户选择候选或点击按钮时触发）只读执行 `docker inspect` 与 `docker logs --since <StartedAt>` 以获取 `DSH_HOME`/token/目标 IP/端口；`docker logs` 正文只在服务端内存解析、不写日志、不回显，错误诊断会把 `token=...` 脱敏；结果仅经已鉴权同源本地 API 交给表单，token 只在这次响应中用于填只写输入框，不落盘直到用户保存。远程扫描/识别的请求密码仅驻留内存、不落盘不写日志，临时 SSH 连接结束即关闭并沿用 `known-hosts` TOFU；仅当未修改 SSH 目标且未提供新密码时才按 `attachHostId` 复用已保存密码。普通 `ssh-tcp`/`local-tcp` 不做日志/token 自动识别。
8. **最小权限与提示**：远程接入的 SSH 账号需要能登录并（M2）执行 `docker exec`；本机 Docker 模式需要本机 DSH 进程的用户能执行 `docker` CLI、访问 Docker daemon 且容器内有 Node。`docker` 权限通常等价于宿主机 root，属于用户已持有的权限，插件不提升权限。容器内 helper 以 `docker exec` 默认用户运行，只连接配置校验通过的容器回环端口。移除本地接入配置不改动远端或容器。建议界面/文档说明：不要把含 token 的启动 URL 分享给他人；token 等同于该实例的登录凭据；安装/卸载外部插件可能影响该实例稳定性，由用户显式决定。
9. **资源与取消**：所有异步步骤（SSH 握手、本机子进程启动、中继握手、探活、容器扫描）响应 `AbortSignal`/超时；中继做帧长/缓冲上限与背压；网关关闭即销毁所有本地 socket；Docker 中继 child 退出后回收监听资源；`docker ps` 本地子进程/临时 SSH 连接超时或取消后终止/关闭。

## 10. 里程碑与实现拆分

| 阶段 | 内容 | 产出/验收 |
|---|---|---|
| M0 验证 | 用真实 DSH 0.3 验证关键假设：loopback 栅栏；经 SSH 转发与本机 `local-tcp` 直连访问外部预启动实例的 HTTP+WS；`docker exec -i`（SSH exec 与本机子进程两种启动方式）stdio 中继可承载页面 WebSocket、静态资源与大流量；核对本机与远端 Docker CLI 的 `docker ps --no-trunc --format '{{json .}}'` 输出；核对真实 DSH `pluginManager` 安装/卸载返回（含 `restart-required`） | 验证记录；若发现协议差异先调整设计 |
| M1 接入基础 + SSH / 本机端口直连 | 接入记录/密钥存储/CRUD 路由/表单与卡片；`AttachedSession` 分支与 `ensureAttached`；`Tunnel` 泛化；`ssh-tcp` 与 `local-tcp` 载体；打开窗口；可选 `dshHome` 只读工作区；外部插件清单；错误码、能力门禁与 i18n | 场景 H1/D1/D2（远程）与 L2/L3（本机已发布容器端口/本机宿主 DSH）可连接、可打开、可断开；外部进程 PID 与文件无变化；managed 回归全绿 |
| M2 Docker exec 接入 + 容器候选发现 + 运行时元数据识别（远程 + 本机） | `SshTransport.openExec`（远程）与本机 `docker` 子进程启动；Docker 中继脚本与 mux（OPEN/DATA/WINDOW/背压/清理）；`docker-exec` 的两种 `via` 与配置 UI；本机 `GET /local-docker/containers` 与远程 `POST /remote-docker/containers` 的 `docker ps` 候选（自动/显式扫描、候选下拉、刷新与手动回退）；`POST /docker-runtime/detect` 从 inspect/当前运行日志识别 `DSH_HOME`、token、目标 IP/端口（选择候选自动尝试 + 手动按钮 + 失败保留手填）；`dshHome` 读取 | 场景 D3（远程容器）与 L1（本机容器）都可完整打开并交互；选择候选后自动填入名称并识别到 `DSH_HOME`/token/目标地址端口并可直接连接；`printUrl:false`/日志不含 URL 时提示缺少项且仍可手填；普通 `ssh-tcp`/`local-tcp` 不发起日志/token 识别；资源使用与长连接测试通过 |
| M3 显式确认的插件安装/卸载（首期） | attach 的 `plan` / `apply` / 卸载只允许安装/卸载（含批量），强制关闭配置/数据同步；Plan 预览外部变更告警；独立二次确认与 `confirmExternal` 服务端校验；复用 `RemoteApi` 的 `inspect`/`installBundle`/`removeBundle`，构建脚本审批沿用现有流程；`restart-required` 只提示手动重启、不自动重启；agent/slash 审批与显式参数；插件页开放安装/卸载、禁用更新/同步等项 | 未确认时服务端拒绝（`ATTACH_CONFIRMATION_REQUIRED`）；确认后仅调用外部实例 pluginManager 完成安装或卸载，不写外部配置/数据、不创建本地备份、不调用重启/停止；需重启时给出提示且外部进程保持运行；`update`/`sync`/同步等仍明确拒绝；managed 回归全绿 |

首期交付范围 = M1 + M2 + M3。已确认不做的项（无 SSH 直连 HTTPS、配置/数据同步、模型/环境注入、插件更新等）不在计划内。M0 的结论如与设计假设不符，应在本文档修订记录中更新后再进入实现。

## 11. 测试策略与验收

### 11.1 单元/集成测试

- **配置与密钥**：`attach-hosts.json` 归一化/默认值/非法值（`ssh-tcp`、`docker-exec via ssh` 缺 SSH 字段报错；`local-tcp`、`docker-exec via local` 无需 SSH；`local-tcp` 不接受自定义 host）；`token` 与 `password` 不进入 `MachineInfo`、状态响应、日志；`update` 省略密钥时保留、传空/清除标记时清除；移除主机清理密钥与端口。
- **连接流程（假 SSH/假载体/假本机 docker）**：
  - 成功：不走 `ensureRuntime` / `ensureProfile` / `startRuntime` / `stopRuntime`；本地监听仅 `127.0.0.1`；状态到 `connected`；`openWindow` 返回正确 URL。
  - 端口冲突：重新分配回环端口并成功，**断言没有调用任何远端停止/启动方法**；首选端口被外部占用也不影响外部实例。
  - 失败分类：错误 token（401/无 Cookie）→ `ATTACH_AUTH_FAILED`；端口拒绝 → `ATTACH_UNREACHABLE`；非 DSH 页面/非 JSON RPC → `ATTACH_PROTOCOL_UNSUPPORTED`；容器/节点缺失 → `ATTACH_CARRIER_FAILED`。失败清理本地全部句柄，不触发 kill。
  - 取消与断开：`abortConnect`、`disconnect` 立即释放网关 socket、载体与 SSH 通道/本机子进程；不调用 stop。
  - 本机载体：`local-tcp` 只向 `127.0.0.1:<targetPort>` 建连并复用现有探测/窗口流程；`docker-exec via local` 用 argv 启动本机 `docker exec -i`、无需 SSH transport 也能到达 `connected`，断开/取消时本机子进程被回收。
  - 能力门禁：attach 上 `stopRuntime` → `NOT_MANAGED`；`update` / `sync` / 配置与数据同步等入口 → `ATTACH_UNSUPPORTED_OPERATION`；`apply` 缺少 `confirmExternal: true` → `ATTACH_CONFIRMATION_REQUIRED`；agent 工具/slash 命令遵守相同门禁；不接受通过工具传入的 token/password。
- **Docker 中继**：
  - 帧编解码分片/粘包/非法长度；二进制安全；多通道并发；各通道不同关闭顺序/半关闭；单个 channel 被拒不影响其他 channel；子进程退出时所有本地 socket 关闭并可重连。
  - 背压：一个慢读 channel 不阻塞其他 channel，内存有界；大 payload（静态资源或文件上传）经中继校验字节一致。
  - 命令构造：远程模式容器名/Node 路径校验与 shell 转义，无命令注入；本机模式参数以 argv 传给 `docker`、不经过 shell；helper 不写文件、不监听端口（可通过测试/静态断言辅助）。
- **Docker 容器候选发现（本机与远程）**：
  - 解析 `docker ps --no-trunc --format '{{json .}}'` 的逐行 JSON：多容器、名称缺失/含前导 `/`、字段缺失、非字符串字段、空输出、非 JSON 行、`>200` 条截断；断言仅返回白名单字段（`id/shortId/name/image/state/status/ports`），不泄漏其他字段。
  - 本机失败分类：模拟 `execFile` 的 `ENOENT`、非零退出（daemon 未启动/无权限）、超时、stderr/输出过长；断言返回 `available=false` 与对应 `reason`，不抛 500、不使表单不可用。断言调用为固定 argv、`timeout`/`maxBuffer`/`windowsHide` 生效、无 shell、不拼接表单输入。
  - 远程扫描：用假 SSH 验证 `POST /remote-docker/containers` 执行固定远端命令并解析同构候选；SSH 不可达/认证失败、远端无 docker、daemon 异常、超时、输出过大分别返回对应 `reason`；扫描结束总是关闭临时 transport；请求中的密码不落盘、不写日志、不回显，`attachHostId` 仅在 SSH 目标未改且未提供新密码时复用已保存密钥。
  - 运行时识别：解析多行/带 ANSI 的 `DSH_HOME=...` 与最后一条 `dsh web:` 启动 URL（取最新 token，URL 编码正确解码）；`docker inspect` 的 Env/StartedAt/Running 解析；`--public-url` 域名不当作 `targetHost`，非回环 IP 字面量才填入；诊断消息中的 `token=...` 被脱敏；识别接口不写 `attach-hosts.json`/`machine-secrets.json`，容器未运行/日志不含 URL 时返回 `missing` 并保留手动输入。
  - UI 行为（组件/交互测试或手动验收支撑）：本机进入 Docker 模式自动扫描、远程点击「扫描远程容器」/刷新（已保存配置打开自动扫描一次）；加载/空列表/失败状态；选中候选把容器名写入 `container` 且不改端口/token；刷新后新容器出现；已保存容器不在运行时保留并标注；失败时仍可手动输入并连接。
- **插件安装/卸载（显式确认）**：
  - `plan`：attach 仅允许 `install` / `uninstall`（含批量）；`syncConfig` / `syncData` 即使传 true 也被强制关闭/拒绝且不读取本地同步数据；`update` / `sync` 返回 `ATTACH_UNSUPPORTED_OPERATION`；计划预览标记 `external: true` 并带外部变更告警；计划绑定 attach 主机与远端插件指纹，不能跨主机复用。
  - `apply`：缺少 `confirmExternal` / 值为 false → `ATTACH_CONFIRMATION_REQUIRED` 且不调用远端；`confirmExternal: true` 时假 `RemoteApi` 只收到 `inspect` / `installBundle` / `removeBundle`；断言未调用配置/数据同步、备份恢复、`restartSessionRuntime`、`stopRuntime`、`startRuntime`；若返回 `restart-required`，操作结果带 `restartRequired: true` 且外部进程未被重启；构建脚本仍须独立 `approvedBuilds` 审批，`confirmExternal` 不自动批准构建脚本。
  - 工具/命令：agent 的 plan/apply/uninstall 仅允许 attach 安装/卸载并经过既有一致性审批；slash `apply` 对 attach 计划要求 `--confirm-external`；`sync`、`update`、`stop` 返回对应错误；请求体/工具参数不接受 token/password。
  - UI：attach 插件页允许安装/卸载，禁用更新/同步/备份；Plan 预览显示外部变更告警；确认框列出主机、动作、全部插件名/版本、无自动重启/无本地备份提示，默认焦点在取消且无「以后不再提醒」；取消不会调用 apply；需要重启时显示手动重启提示。
- **工作区只读能力**：有/无 `dshHome` 时工作区列表行为；`workspace.json` 缺失/损坏返回 `[]`；只读路径确实不写文件（含 `docker-exec` 分支）。
- **回归**：现有 managed 的连接、复用、端口冲突停机、插件安装/同步/停止测试全部保持通过；`Tunnel` 泛化后 managed 调用与 WS 行为不变。

### 11.2 真实集成测试（可用时加入 CI，Docker 不可用则跳过并记录）

1. 远程 SSH：在测试宿主上用隔离 `DSH_HOME` 启动真实 DSH（**不经插件**），以默认 loopback 监听并记录启动 URL/token；用真实 SSH（容器/回环 sshd 均可）以 `ssh-tcp` 接入：连接成功、打开 UI 可建立会话/发送消息、`listBundles` 成功；断开后 DSH 进程 PID 不变；再次连接成功；错误 token 报 `ATTACH_AUTH_FAILED`；故意占用首选本地端口后能重新分配且 DSH 未重启；断言远端未出现插件托管根/`run/remote.json` 变更。
2. 远程 Docker：启动真实 DSH Docker 容器；调用 `POST /remote-docker/containers` 验证经 SSH 返回候选并包含该容器名称/短 ID/镜像/状态/端口摘要；选择候选自动填入名称并调用 `POST /docker-runtime/detect` 验证从当前运行日志识别到 `DSH_HOME`、token、目标 IP/端口；以 `docker-exec via ssh` 接入：打开 UI、创建/切换会话、WebSocket 长连接稳定，上传/下载或大资源通过中继无损坏；断开后中继退出、容器与 DSH 进程仍存活；再次连接成功。已发布端口到宿主机回环的 DSH 容器用 `ssh-tcp` 接入；可路由容器 IP 场景（如环境支持）用 `ssh-tcp` 指定 `targetHost` 接入。
3. 本机 Docker（环境有 Docker Desktop/Linux 容器或 Docker Engine 时执行）：启动真实 DSH 容器；调用 `GET /local-docker/containers` 验证返回 `available=true` 且候选包含该容器的名称、短 ID、镜像、状态与端口摘要；在表单选择候选后自动填入容器名称并从本机 `docker inspect`/`docker logs` 识别到 `DSH_HOME`/token/目标地址端口，以 `docker-exec via local` 接入：完整打开 UI 并交互，断开后本机中继子进程退出、容器与 DSH 进程仍存活，再次连接成功。另起一个 DSH 监听容器网卡并 `-p 127.0.0.1:<端口>:<端口>` 发布到本机回环，用 `local-tcp` 接入并验证同样可用。本机宿主直接运行的 DSH 用 `local-tcp` 接入作为 L3 补充。Docker daemon 停止或改用不含 `docker` 的 PATH 启动插件进程时，接口应返回对应不可用原因且表单仍可手动输入。
4. 插件安装/卸载（有可用测试插件包时执行）：对已接入的真实外部 DSH 经 Plan 预览后不带确认调用 apply，断言被拒且远端插件清单不变；带显式确认后安装一个测试插件，验证远端清单出现该插件、外部 DSH 未被本地插件重启或停止（PID 不变）、未调用配置/数据同步或写入本地备份；再经显式确认卸载，清单恢复；若插件返回 `restart-required`，断言操作结果提示手动重启且外部进程仍由用户控制。安装过程使用外部实例自身的 npm 网络/环境。
5. 安全断言：流程日志、操作快照、状态接口均无 token/密码；本地网关仅绑定 `127.0.0.1`；除显式确认的插件安装/卸载外，远程与容器内无插件写入文件；本机 `docker-exec` 子进程随断开被回收；扫描响应不包含容器环境变量、Labels、Mounts 或日志；远程扫描不持久化表单中的密码。

### 11.3 手动验收清单（实现后补充到 README/验收文档）

- 添加接入主机：四种接入方式切换时字段正确显示/隐藏（本机方式不显示 SSH）；表单必填项/错误提示；粘贴启动 URL 自动解析 token（输入内容不回显在日志）；已保存后编辑留空保留、清除后连接失败提示 `ATTACH_TOKEN_MISSING`。
- 本机 Docker 模式：切换到该模式后自动列出本机运行中容器；候选可搜索，显示名称/短 ID、镜像、状态与端口摘要；选择后容器名/ID 自动填入，刷新能反映新启动/已停止容器；随后只需补填容器内端口与 token 即可连接只监听容器回环、未发布端口的本机容器。停止 Docker daemon 或让插件进程看不到 `docker` 时，表单显示不可用原因且仍可手动输入。已发布到本机回环的容器/本机 DSH 可用「本机端口直连」连接。
- 远程 Docker 模式：填好 SSH 后点击「扫描远程容器」，列出远端运行中容器；选择后自动填入名称（可刷新/可手动输入）；SSH 错误或远端 Docker 不可用时显示原因且不丢失表单，不将密码写入日志。打开已保存且凭据齐全的远程 Docker 主机配置自动扫描一次。
- 成功连接后卡片显示「已接入」和载体摘要，无停止按钮；断开只关本地连接；移除后远端不变。
- 远端插件页对外部实例展示清单；更新/同步/备份禁用；点击安装或卸载先显示 Plan 预览与外部变更告警，取消二次确认不执行；确认后完成安装/卸载并检查外部实例 PID 不变；需要重启时显示手动重启提示，不自动重启。
- 托管主机能力不受影响。

## 12. 风险与待决问题

| 风险/问题 | 影响 | 缓解/待决 |
|---|---|---|
| `docker-exec` 中继的背压、多路复用与生命周期实现较复杂 | M2 工期与稳定性；大流量/慢客户端可能破坏页面 | 先做 M0 stdio 中继原型并用并发/慢读者/大文件测试；简化协议但保留必须的流控；SSH 通道/本地子进程断开统一清理；把中继隔离为独立小模块，两种启动层共用同一 mux 测试 |
| 容器内 Node 不在 `docker exec` 的 PATH、容器使用非 root 用户，或本机 DSH 进程找不到 `docker` CLI / Docker Desktop 未启动 | 中继启动失败或本机 Docker 模式不可用 | 配置可选 `nodePath` 并给出明确错误提示；本机要求运行 DSH 的用户 PATH 中可见 `docker`；文档写明前置条件；必要时后续补充可配置 `docker` 路径与 `docker exec -u` |
| `docker ps` 扫描慢、daemon 无响应、SSH 建连慢或容器很多 | 表单等待、候选难以查找 | 仅用户动作或打开已保存配置时触发、不后台轮询；本机 5 秒、远程 15 秒超时与输出/条数上限；可搜索候选+刷新；失败降级手动输入，不阻塞填写或连接 |
| 远程容器扫描携带表单中的 SSH 密码、返回宿主机容器清单 | 凭据或主机信息泄漏给本机其他进程/日志 | 仅经本机已鉴权同源接口、仅用户显式扫描或已保存配置；密码只在内存中用于本次连接，不落盘/不写日志；临时 SSH 结束即关闭；只返回白名单字段；沿用 known-hosts TOFU |
| 插件安装/卸载修改外部实例，可能影响其稳定性；npm 包可能含构建脚本 | 外部实例插件异常、构建脚本执行、服务需重启 | 每次操作 Plan 预览 + 独立显式确认（不提供永久放行）；服务端校验 `confirmExternal`；构建脚本沿用独立审批；不自动重启/不写配置数据/无本地备份；失败与 `restart-required` 如实提示；可在外部实例自己的 UI 管理 |
| 本机 Docker 仅支持 Linux 容器；Windows 容器、非 Docker 运行时（Podman 等）不兼容 | 对应环境无法使用本机 Docker 接入 | 设计与非目标中明确；错误信息说明；后续按同一载体接口扩展 |
| 外部 DSH 版本差异、token 轮换、重启后端口变化 | 认证/协议失败或需手动更新 | 探活 + 稳定错误码；文档明确首期手动更新；未来可另行设计外部实例/token 的只读自动发现 |
| 对端启用了本地 TLS 或只提供公开 HTTPS/反代入口 | 无法接入（已决定不支持直连 HTTPS） | 明确告知需要经 SSH 或本机可达的明文 HTTP 入口，或让用户直接使用外部实例自己的 UI；不再设计直连 HTTPS 载体 |
| 用户误以为本地插件控制面拥有外部实例 | 期待停止/配置同步等能力落空，或试图误停 | 主机归属徽标、外部实例提示、不支持项不显示，服务端硬拒绝（`NOT_MANAGED` / `ATTACH_UNSUPPORTED_OPERATION`）；安装/卸载必须确认且明确不自动重启 |
| token 泄露（日志、对话、截图、操作记录） | 外部实例被他人访问 | token 只写、本地 0600、日志脱敏、不进工具/对话；README 安全说明 |
| 本机其他进程可访问回环端口 | 与现有托管隧道相同边界；DSH Cookie 同 hostname 多端口共享的既有约束 | 网关仅本机回环，沿用现有 `windowMode` 说明与桌面分区；不新增网络暴露 |
| 容器重建导致 `docker exec` 目标名仍匹配但实例已换/token 改变 | 连接失败或连到新实例 | 连接前 token 交换+探活；失败提示用户确认容器与 token；不自动信任同名新容器 |

已确认决策（2026-12-19 评审）：

1. attach 主机允许从本地控制面安装/卸载插件，但必须是**显式确认**的操作；不自动重启外部实例，不做配置/数据同步与插件更新。
2. 本机与远程 Docker 都通过 `docker ps` 自动列出容器候选供选择（本机进入模式/刷新自动扫描；远程显式点击扫描/刷新，已保存配置打开时自动扫描一次）；手动输入只作失败或未列出时的回退。
3. **不实现**无 SSH 的远程直连 HTTPS 入口（安全考虑）；配置/数据同步、模型/环境注入、插件更新同样不在首期范围。

## 13. 参考资料

- 本项目：
  - `src/host/service.ts` — 现有 managed 连接主流程（`ensureConnected`）、`openWindow`、`getRemotePluginsView`、`stopRuntime`。
  - `src/host/runtime/manager.ts` — 启动参数（`--host 127.0.0.1 --port 0 --no-open --trusted-host 127.0.0.1:<localPort>`）、`RunInfo`/`run/remote.json`。
  - `src/host/tunnel/forward.ts` — 本地回环 `Tunnel`（当前固定转发到远端回环）。
  - `src/host/remote-api/client.ts` — token 换 Cookie 与 RPC 封装。
  - `src/host/ssh/transport.ts`、`src/host/wsl/transport.ts`、`src/host/wsl/relay-script.ts` — SSH 传输与 WSL 中继实现参考。
  - `src/host/store.ts`、`src/host/routes.ts`、`src/shared/types.ts` — 本地存储、HTTP API 与共享类型。
- DSH 0.3 安装包内文档（当前桌面安装的 `@deepseek-ai/dsh`）：
  - `dsh-web-app/README.zh.md`「监听、信任与公开部署」：`--host` 只接受具体本机地址、不接受通配地址；默认只监听 loopback；Host/Origin 栅栏与 `--trusted-host`；默认端口 3080；启动 URL 含进程凭据。
  - `dsh/docs/user/guide/public-deployments.zh.md`「信任浏览器使用的 authority」：栅栏接受 loopback、监听器绑定地址以及 `--trusted-host` 点名的 authority；`--public-url` 只是公告不授予信任。
  - `dsh-host-authentication-token/README.zh.md`：启动 Token 经根路径换取 Cookie；API 客户端经 `/connect` 交换；Cookie 与 token 的权限边界。
