# dsh-remote-workspace

**English** · [简体中文](#简体中文)

Remote workspaces for DeepSeek Harness (v0.1): the remote machine runs the runtime while the local side handles rendering. The local page reads your locally installed plugins and can install them to the remote with one click, optionally syncing plugin configuration and data.

Design doc (Chinese): [docs/design.md](docs/design.md).

## English

### Implemented in v0.1

- **Remote Workspaces page** (tabs: Workspaces / Remote Plugins / Operation Logs / Settings): manages hosts only (`~/.ssh/config` auto-discovery + manual entries; **on Windows, WSL distributions are discovered automatically**, see "WSL remotes" below) and keeps no local workspace registry. One-click connect / disconnect / stop remote runtime; an in-flight connection can be interrupted with the "Abort" button on the host card. Once a connection completes, the remote window opens automatically (overlay tab on Desktop, new browser tab on Web subject to popup blocking). After connecting, the host card lists the workspaces already present in the remote DSH (read from remote `$DSH_HOME/storages/workspace.json`), which can be opened directly in a remote window. Each host has a "Configure..." dialog: for SSH hosts it edits connection settings (display name, host, port, username, private key path and an optional write-only password), and for every host it sets the model credential source and "npm network config" (remote direct (default) / tunnel to local network) plus an optional npm registry mirror and Node download source mirror. The "Add SSH Host" form also supports the password plus npm network and credential options in one step. Hosts can be hidden from the list and shown again via the "Show hidden hosts" toggle. Operation steps and live logs are shown in the Operation Logs tab.
- **Remote runtime (isolated managed root, VS Code Server style)**:
  - Everything lives under `~/.dsh-remote-workspace/` on the remote: `runtime/` (Node + `@deepseek-ai/dsh` + pnpm), `home/` (dedicated `DSH_HOME` with managed profile `remote`), `agents/`, `run/`, `logs/`, `uploads/`, `backups/`.
  - Never reads or writes the remote native `~/.dsh`. If the remote has no compatible Node, Node 24.22.3 is downloaded automatically (built-in sources: nodejs.org / npmmirror; a per-host Node download source mirror can override them), then DSH matching the local version is installed via npm. Runtime installation and plugin installation share the per-host "npm network config": remote direct (default, direct internet access) or SSH reverse tunnel through the local network.
  - The managed profile is initialized from the `web` template on first connect.
- **Local rendering**: on Desktop, uses `window.dshDesktop.browser` webview leases plus a persistent top tab bar — "Local DSH" is always the first tab, one remote tab per machine (separate webview/partition, switching does not reload, closing a tab only drops the tunnel and keeps the remote runtime alive by default; switching back to "Local DSH" shifts the local page down to make room for the tab bar). In a browser it falls back to `window.open` tabs.
- **Remote Plugins page**: lists locally installed plugins with their remote status (not installed / installed / version mismatch / disabled / error / remote-only); supports installing to remote, syncing config/data, uninstalling, and "install all missing".
  - Installation uses **npm install** instead of packing/uploading: generates `name@version` from the local version (git/tarball sources are passed through as-is) and runs remote `pluginManager/inspect` + `installBundle` against the registry; `link:`/`file:` local dev plugins are not supported for remote npm installation and are flagged in the preview.
  - npm network config is per host ("Workspaces → Host → Configure...", applies to both runtime and plugin installation): **remote direct (default)** — the remote accesses the internet directly; **tunnel to local network** — a local HTTP/CONNECT proxy is exposed through a reverse SSH tunnel (in WSL, a Node relay inside the distro), so remote Node/DSH downloads, pnpm plugin installs and the remote DSH's own outbound requests all use the local network. An optional **npm registry mirror** (http(s) URL) is applied via `--registry` / `npm_config_registry` to both runtime npm install and remote DSH pnpm installs. An optional **Node download source mirror** (http(s) base URL using the Node dist layout `<base>/v<version>/<file>`, e.g. `https://npmmirror.com/mirrors/node`) replaces the built-in nodejs.org / npmmirror sources when Node is provisioned on the host. Changing the config restarts the remote runtime on the next connect to apply it.
  - When pnpm build-script approval blocks the installation, offers "approve build scripts and retry"; on `restart-required`, restarts the remote runtime and reconnects automatically.
- **Config & data sync** (Plan preview → confirm):
  - Config: reads entries belonging to the plugin from the local profile `cordis.patch.yml` (preserving `!!js` tags and comments) and writes them into the remote managed profile; the default conflict policy is **keep remote**, optionally overwrite with local (backup first).
  - Data: scans profile/home level plugin data dirs; automatically excludes secret files (`secrets.json`, `*.credentials.yaml`, `.env`, ...), logs/caches/lock files and symlinks; SQLite files are snapshotted consistently via `node:sqlite` `VACUUM INTO`, then swapped in with stale `-wal/-shm` cleaned up; backups are written to remote `backups/<opId>/` before changes.
  - Backups before changes, per-file failure records, and backups kept for inspection after failures.
- **Third-party model providers** (`llm-pi-ai` providers configured in the local DSH Models page) follow the host credential mode: `local-env` injects their provider configs into the remote managed profile and passes their API keys only through the remote launch environment; `local-proxy` routes them through the local credential proxy (`/providers/<id>` per provider, rewriting `baseURL` and injecting the real key per protocol — Bearer for OpenAI-compatible, `x-api-key` for Anthropic, `x-goog-api-key` for Gemini) so real keys and local-network gateways stay on this machine; providers without a `baseURL` cannot be proxied and are skipped with a log note. Switching back to `remote-native` restores the remote profile's own provider entries.
- **Model credential source** (per host, in the host "Configure..." dialog together with npm network config): `local-proxy` (default, local credential proxy; real credentials never leave this machine), `local-env` (inject local key environment variables when starting the remote runtime), `remote-native` (remote managed credentials):
  - `local-proxy` establishes a reverse tunnel on connect (SSH reverse port forwarding; in WSL, a Node relay inside the distro; the remote loopback fixed port is recorded in remote `run/remote.json` with mode 0600) to the local credential proxy; the remote runtime only receives placeholder credentials and a `DEEPSEEK_BASE_URL` pointing at the reverse port — no real key ever touches the remote disk.
  - The local proxy resolves the DeepSeek credential at request time following the local DSH credential order (`.credentials.yaml` refs → process env → `$DSH_HOME/.env`), falling back to the local DeepSeek account sign-in record (`deepseek-account-platform/default` in `.credentials.yaml`) and preferring whichever matches the local default model route (`deepseek-account` prefers the account token). The account token is sent as `x-dsh-auth-token` plus client identity headers and only to the official `https://api.deepseek.com` origin. The placeholder credentials are replaced and requests go to the locally configured DeepSeek upstream (`DEEPSEEK_BASE_URL` or the official endpoint). The real credential never leaves the machine; after the tunnel is closed, remote model calls fail instead of falling back to direct connections.
  - In `local-env` / `local-proxy` modes the local default model selection (`agent-default-model`, including `reasoningEffort`) is mirrored into the remote managed profile; the `deepseek-account` route is mapped to `deepseek-official` (the route that carries the injected credential). Switching back to `remote-native` restores the remote's own selection.
  - The host "Configure..." dialog shows whether local DeepSeek credentials are available and their source (never echoes the key); switching the credential mode restarts the remote runtime on the next connect to apply it.
- **WSL remotes (Windows host, experimental)**: on Windows, DSH discovers local WSL distributions via `wsl.exe --list --quiet` and lists them as `WSL · <distro>` hosts — **no sshd is needed inside WSL** (similar to VS Code Remote-WSL):
  - The transport runs a POSIX shell inside the distro via `wsl.exe -d <distro> -- sh -s`; file read/write/backup/sync go through the shell + base64. The managed root stays at `~/.dsh-remote-workspace/` inside the distro, isolated from its native `~/.dsh`.
  - Platform probing filters out `/mnt/<drive>` Windows PATH entries so Windows node/curl are not picked up by mistake.
  - The local tunnel (Windows → WSL remote DSH port) relies on WSL localhost forwarding (`localhostForwarding`, on by default); reverse tunnels (local network proxy / local credential proxy) are multiplexed through the same Windows→WSL connection by a Node relay helper inside the distro, so no WSL → Windows outbound access or firewall rules are required.
  - In "tunnel to local network" mode, if WSL has no Node yet, a Node archive is downloaded on the Windows host (from the built-in sources or the configured Node download source mirror) and uploaded/extracted to serve as relay and managed runtime; everything else (npm mirror, credential source, plugin install/sync, operation logs and i18n) is identical to SSH hosts.
  - Only appears on Windows hosts (`process.platform === 'win32'`); WSL1 and WSL2 both work, WSL2 is recommended. WSL transport is marked **experimental** in the UI.
- **Internationalization (Chinese / English)**: client UI, settings page, remote tab bar, and host-side operation steps/logs, plan previews and error messages all ship with Chinese and English dictionaries; the client registers dictionaries through the DSH `locale` service and follows "Settings → General → UI language" live (Chinese when Chinese is selected, English otherwise); the host localizes output per the `x-drw-locale` request header.
- **Settings page (DSH Settings → Remote Workspace / the "Settings" tab in the panel)**: default sync config/data toggles, default conflict policy, window mode, remote managed root and profile name, DSH version override.

### Not yet implemented (future versions)

- Agent tools (`remote_*`) and the `/remote-workspace` slash command;
- Baseline hashes for data sync (three-way conflict detection) and a backup history restore page;
- Native desktop standalone windows (requires a multi-window bridge from DSH Desktop, see design doc 5.2.1);
- Offline/intranet runtime package upload (`upload` strategy), native Windows remotes (non-WSL), macOS remote verification.

### Installation (local DSH)

After installing this plugin in your local DSH (Desktop or Web profile), a "Remote Workspace" entry appears in the sidebar, and a "Remote Workspace" settings page appears in DSH Settings.

```bash
# Install from npm into a local profile (desktop profile shown)
dsh plugin --profile desktop add @x-man007/dsh-remote-workspace
```

During development you can also link this directory into the profile's `node_modules/@x-man007/dsh-remote-workspace` and add the package name to `<profile>/package.json`'s `dependencies` and `dsh.profile.bundles`.

### Development

```bash
npm install --registry=https://registry.npmjs.org/
npm run typecheck
npm run build          # host -> lib/  client -> lib/client.js
npm test               # unit + local shell launcher tests (WSL2 integration test runs on Windows with DRW_WSL_IT_DISTRO=<distro>)
```

Layout:

```text
src/host/      local control plane: SSH, remote runtime, tunnels, remote API, plugin sync, config/data sync, local routes
src/client/    React local UI: workspaces, remote plugins, plan preview, overlay multi-tab window, settings page
src/shared/    types shared between host and client
docs/          design doc (Chinese)
```

### Remote files & uninstall

- All remote files live under `~/.dsh-remote-workspace/`; to completely remove the remote environment, `pkill` the DSH process on the remote, then `rm -rf ~/.dsh-remote-workspace`.
- The remote native `~/.dsh` and `~/.agents` are never read or modified by default (a "reuse remote ~/.agents" option is reserved in settings but not wired in v0.1).

### License

MIT

---

## 简体中文

DeepSeek Harness 的远程工作区插件（v0.1）：远端为运行时、本地负责渲染；本地页面读取本地已装插件，可一键安装到远端并可选同步插件配置与数据。

设计文档见 [docs/design.md](docs/design.md)。

### 当前版本（v0.1）已实现

- **远程工作区页**（页签：工作区 / 远程插件 / 操作日志 / 设置）：只维护主机（`~/.ssh/config` 自动读取 + 手动登记；**Windows 本机自动发现 WSL 分发版**，见下文「WSL 远端」），不维护本地工作区登记；一键连接/断开/停止远端运行时，连接过程中可通过主机卡片的「中断」按钮中止连接；连接完成后自动打开远端窗口（桌面端为覆盖标签页，Web 端为新浏览器标签页、受弹窗拦截影响）；连接后在主机卡片中显示远端 DSH 已有的工作区（读取远端 `$DSH_HOME/storages/workspace.json`），可直接打开远端窗口；每台主机可通过「配置...」按钮配置：SSH 主机可修改连接参数（显示名称、地址、端口、用户名、私钥路径及可选的只写密码），所有主机都可配置模型凭据来源与「npm 网络配置」（远端直装（默认）/ 隧道到本地网络）及可选 npm 镜像源、Node 下载源镜像；「添加 SSH 主机」表单同样支持一次填写密码、npm 网络配置与模型凭据；主机支持从列表隐藏并通过「显示已隐藏的主机」重新显示；操作步骤与实时日志在「操作日志」页签展示。
- **远端运行时（隔离托管根，对标 VS Code Server）**：
  - 全部落在远端 `~/.dsh-remote-workspace/`：`runtime/`（Node + `@deepseek-ai/dsh` + pnpm）、`home/`（独立 `DSH_HOME` 与托管 profile `remote`）、`agents/`、`run/`、`logs/`、`uploads/`、`backups/`；
  - 不读写远端原生 `~/.dsh`；远端无兼容 Node 时自动下载 Node 24.22.3（内置源 nodejs.org / npmmirror，可按主机配置 Node 下载源镜像覆盖），再用 npm 安装与本地版本一致的 DSH；运行时安装与插件安装共用主机级「npm 网络配置」：默认远端直装（直接访问外网），也可按主机切换为经 SSH 反向隧道走本地网络；
  - 首次连接自动用 web 模板初始化托管 profile。
- **本地渲染**：桌面端使用 `window.dshDesktop.browser` webview 租约 + 顶部统一标签栏——「本地 DSH」作为第一个固定标签，每台机器一个远端标签（独立 webview/partition，切换不重载，关闭标签只断隧道、默认保活远端运行时；标签栏常驻，切回「本地 DSH」时本地页面整体下移让出标签栏）；浏览器端降级为 `window.open` 新标签页。
- **远程插件页**：列出本地已安装插件与远端状态差异（未安装/已安装/版本不一致/已停用/异常/仅远端）；支持安装到远程、同步配置/数据、卸载，以及「安装全部缺失」。
  - 安装：不再打包上传，改为 **npm 安装**——按本地版本生成 `name@version`（git/tarball 源透传原 spec），远端 `pluginManager/inspect` + `installBundle` 从 registry 安装；`link:`/`file:` 本地开发插件不支持远端 npm 安装并在预览中提示；
  - npm 网络配置按主机配置（「工作区 → 主机 → 配置...」，同时作用于运行时安装与插件安装）：**远端直装（默认）**——远端直接访问外网；**隧道到本地网络**——本地起 HTTP/CONNECT 代理并经反向隧道（SSH 反向端口转发；WSL 下为分发版内 Node 中继），远端下载 Node / npm 安装 DSH 运行时、pnpm 安装插件以及远端 DSH 自身的出网请求都走本机网络；可选 **npm 镜像源**（http(s) URL），通过 `--registry` / `npm_config_registry` 同时作用于运行时 npm install 与远端 DSH 的 pnpm 安装；可选 **Node 下载源镜像**（http(s) 基地址，保持 Node dist 目录结构 `<base>/v<version>/<file>`，如 `https://npmmirror.com/mirrors/node`），设置后替代内置的 nodejs.org / npmmirror 下载源。修改配置后下次连接自动重启远端运行时以应用；
  - 被 pnpm 构建脚本审批拦截时给出「批准构建脚本并重试」；`restart-required` 时自动重启远端运行时并重建连接。
- **配置与数据同步**（Plan 预览 → 确认执行）：
  - 配置：读取本地 profile `cordis.patch.yml` 中属于该插件的条目（保留 `!!js` 与注释），写入远端托管 profile；冲突策略默认**保留远端**，可选本地覆盖（先备份）；
  - 数据：扫描 profile/home 级插件数据目录；自动排除密钥文件（`secrets.json`、`*.credentials.yaml`、`.env` 等）、日志/缓存/锁文件与符号链接；SQLite 文件用 `node:sqlite` 的 `VACUUM INTO` 取一致快照后替换并清理旧 `-wal/-shm`；写入前备份到远端 `backups/<opId>/`；
  - 变更前备份、单文件失败记录、失败后保留备份可查。
- **第三方模型提供商**（本地 DSH 模型页配置的 `llm-pi-ai` 提供商）跟随主机凭据模式生效：`local-env` 会把提供商配置注入远端托管 profile，并只通过远端启动环境变量传入其 API 密钥；`local-proxy` 则经由本地凭据代理（每个提供商路径 `/providers/<id>`）转发并按协议注入真实密钥（OpenAI 兼容用 Bearer、Anthropic 用 `x-api-key`、Gemini 用 `x-goog-api-key`），真实密钥与本地内网网关都留在本机；未声明 `baseURL` 的提供商无法代理，会跳过并记录日志。切回 `remote-native` 时恢复远端 profile 原有的提供商配置。
- **模型凭据来源**（按主机配置，在主机「配置...」弹窗中与 npm 网络配置同一页面）：`local-proxy`（默认，本地凭据代理，真实凭据不出本机）、`local-env`（启动远端运行时注入本地密钥环境变量）、`remote-native`（远端托管凭据）：
  - `local-proxy` 在连接时建立反向隧道（SSH 反向端口转发；WSL 下为分发版内 Node 中继，远端回环固定端口，记录于远端 `run/remote.json` 0600）→ 本机凭据代理；远端运行时只注入占位凭据与指向反向端口的 `DEEPSEEK_BASE_URL`，不落盘任何真实密钥；
  - 本机代理按本地 DSH 凭据解析顺序实时读取 DeepSeek 凭据（`.credentials.yaml` refs → 进程环境变量 → `$DSH_HOME/.env`），无 API Key 时回退到本地 DeepSeek 账号登录记录（`.credentials.yaml` 的 `deepseek-account-platform/default`），并跟随本地默认模型路由选择（`deepseek-account` 优先账号 token）；账号 token 以 `x-dsh-auth-token` + 客户端标识头发送，且只发往官方 `https://api.deepseek.com` 源站，替换占位凭据后转发到本地配置的 DeepSeek 上游（`DEEPSEEK_BASE_URL` 或官方端点）；真实凭据不出本机，断开隧道后远端模型调用失败而非降级直连；
  - `local-env` / `local-proxy` 模式下同时把本地默认模型选择（`agent-default-model`，含 `reasoningEffort`）同步到远端托管 profile：账号路由 `deepseek-account` 映射为持有注入凭据的 `deepseek-official`；切回 `remote-native` 时恢复远端原有选择；
  - 主机「配置...」弹窗显示本机 DeepSeek 凭据是否可用及来源（不回显密钥）；切换凭据模式后下次连接自动重启远端运行时以应用。
- **WSL 远端（Windows 本机，实验性）**：Windows 上的 DSH 自动通过 `wsl.exe --list --quiet` 发现本机 WSL 分发版，作为 `WSL · <distro>` 主机列出，**不需要在 WSL 里配置 sshd**（类似 VS Code Remote-WSL）：
  - 传输层通过 `wsl.exe -d <distro> -- sh -s` 在分发版内执行 POSIX shell，文件读写/备份/同步经 shell + base64 完成；托管根仍在分发版内 `~/.dsh-remote-workspace/`，与远端原生 `~/.dsh` 隔离；
  - 平台探测会过滤 `/mnt/<盘符>` 的 Windows PATH 条目，避免误选 Windows 的 node/curl；
  - 本地隧道（Windows → WSL 远端 DSH 端口）依赖 WSL 的 localhost 转发（`localhostForwarding`，默认开启）；反向隧道（本地网络代理 / 本地凭据代理）由分发版内 Node 中继 helper 经同一条 Windows→WSL 连接复用，不依赖 WSL → Windows 出站网络或防火墙放行；
  - 「隧道到本地网络」模式下若 WSL 尚无 Node，会先在本机下载 Node 压缩包（使用内置源或配置的 Node 下载源镜像）并上传解压作为中继与托管运行时；其余配置（npm 镜像源、凭据来源、插件安装/同步、操作日志与 i18n）与 SSH 主机完全一致；
  - 仅在 Windows 本机（`process.platform === 'win32'`）出现；WSL1 / WSL2 均可，推荐 WSL2；界面中标记为「实验性」。
- **多语言（中 / 英）**：客户端界面、设置页、远端标签栏，以及宿主侧的操作步骤与日志、计划预览、错误提示均提供中文与英文词典；客户端通过 DSH `locale` 服务注册词典并跟随「设置 → 通用 → 界面语言」即时切换（选中文用中文，其余语言回退英文）；宿主侧按请求头 `x-drw-locale` 输出对应语言文案。
- **设置页（DSH 设置 → 远程工作区 / 面板「设置」页签）**：默认同步配置/数据开关、默认冲突策略、窗口形态、远端管理根与 profile 名、DSH 版本覆盖。

### 尚未实现（后续版本）

- agent 工具（`remote_*`）与 `/remote-workspace` slash 命令；
- 数据同步基线哈希（三方冲突判定）与备份历史恢复页面；
- 桌面原生独立窗口（需 DSH Desktop 提供多窗口桥，详见设计文档 5.2.1）；
- 离线/内网上传运行时包（`upload` 策略）、Windows 原生远端（非 WSL）、macOS 远端验证。

### 安装（本地 DSH）

在本地 DSH（Desktop 或 Web profile）中安装本插件后，侧栏会出现「远程工作区」入口，DSH 设置中出现「远程工作区」设置页。

```bash
# 从 npm 安装到本地 profile（示例为 desktop profile）
dsh plugin --profile desktop add @x-man007/dsh-remote-workspace
```

开发期也可把本目录链接进 profile 的 `node_modules/@x-man007/dsh-remote-workspace`，并把包名加入 `<profile>/package.json` 的 `dependencies` 与 `dsh.profile.bundles`。

### 开发

```bash
npm install --registry=https://registry.npmjs.org/
npm run typecheck
npm run build          # host -> lib/  client -> lib/client.js
npm test               # 单元测试 + 本地 shell 启动器测试（WSL2 集成测试需在 Windows 设置 DRW_WSL_IT_DISTRO=<发行版> 运行）
```

目录：

```text
src/host/      本地控制面：SSH、远端运行时、隧道、远端 API、插件同步、配置/数据同步、本地路由
src/client/    React 本地页面：工作区、远程插件、计划预览、浮层多标签窗口、设置页
src/shared/    宿主/客户端共享类型
docs/          设计文档
```

### 远端落盘与卸载

- 所有远端文件都在 `~/.dsh-remote-workspace/`；完全卸载远端环境 = 在远端 `pkill` 对应 DSH 进程后 `rm -rf ~/.dsh-remote-workspace`。
- 远端原生 `~/.dsh`、`~/.agents` 默认不被读取或修改（可选设置里仍预留「复用远端 ~/.agents」，v0.1 暂未接线）。

### 许可证

MIT
