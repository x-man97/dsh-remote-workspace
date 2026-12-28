# dsh-remote-workspace

[![npm version](https://img.shields.io/npm/v/@x-man007/dsh-remote-workspace)](https://www.npmjs.com/package/@x-man007/dsh-remote-workspace)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-1f6feb.svg)](https://github.com/topics/dsh-plugin)

**English** · [简体中文](#简体中文)

Remote Workspaces for DeepSeek Harness (DSH 0.4): the remote machine runs the full DSH runtime, the local side manages hosts and renders the remote UI. The local page reads locally installed plugins and can install them to the remote via npm with one click, optionally syncing plugin configuration and data. Model credentials (DeepSeek API key or local DeepSeek account sign-in, plus third-party providers) can be proxied from this machine without leaving it. The local agent can drive the same control plane through 13 `remote_*` tools, and users can use the `/remote-workspace` slash command from the composer.

Design doc (Chinese): [docs/design.md](docs/design.md).
Remote file upload/download bridge, DSH Desktop companion capability spec and Windows manual acceptance guide (Chinese): [docs/remote-file-transfer.md](docs/remote-file-transfer.md).

## English

### Requirements

- Local DSH `^0.4.0-rc.1` (Desktop or Web profile; Desktop recommended for the overlay multi-tab window).
- Remote host: Linux or macOS reachable over SSH. On a Windows local host, local WSL distributions are discovered automatically (no sshd needed).
- Development: Node.js `>= 22`.

### Quick start

1. Install the plugin in your local DSH profile (see [Installation](#installation-local-dsh)).
2. Open **Remote Workspace** in the sidebar. Hosts from `~/.ssh/config` are listed automatically, and manual SSH hosts can be added; on Windows, WSL distributions are listed automatically too.
3. Optionally open **Configure...** on a host: SSH connection fields and write-only password, npm network config, npm registry mirror, Node download source mirror, and model credential source.
4. Click **Connect** — an in-flight connection can be aborted from the host card. Once connected from a host card, the remote window opens automatically (overlay tab on Desktop, new browser tab on Web subject to popup blocking), and workspaces already present on the remote DSH are listed on the card. Connecting from the **Remote Plugins** page only establishes the connection so its remote plugin list can load; it does not open a remote window or tab.
5. Switch to the **Remote Plugins** tab to install local plugins to the remote, sync config/data, or uninstall; every change goes through a Plan preview before it is applied.
6. From the local conversation, type `/remote-workspace` (or ask the agent to use the `remote_*` tools) to list hosts, open remote windows, or plan/apply remote plugin changes.

### Features (v0.3)

**Remote Workspaces page** (tabs: Workspaces / Remote Plugins / Operation Logs / Settings)

- Manages hosts only, with no local workspace registry: `~/.ssh/config` auto-discovery + manual entries + WSL distributions on Windows.
- Host card actions: Connect / Retry, Abort while connecting, Disconnect, Stop Remote Runtime, Configure..., Hide/Show (hidden hosts toggle), Remove (manual hosts only).
- Host cards can be reordered by dragging the handle beside the title; the order is saved locally and survives refresh/restart. With the handle focused, `ArrowUp`/`ArrowDown` move the host, and hidden hosts keep their own order in the hidden section.
- After connecting, the card lists remote DSH workspaces (read from remote `$DSH_HOME/storages/workspace.json`), each openable in a remote window.
- Host "Configure..." dialog: SSH connection settings (display name, host, port, username, private key path, optional write-only password) plus per-host network and credential settings:
  - **npm network config**: `remote direct` (default) or `tunnel to local network`;
  - **npm registry mirror** (optional, http(s) URL);
  - **Node download source mirror** (optional, http(s) base URL following the Node dist layout `<base>/v<version>/<file>`);
  - **Custom environment variables** (optional key/value pairs, e.g. `NODE_OPTIONS=--report-exclude-network`): injected only into the remote DSH runtime launch; plugin-managed credential, proxy and npm registry variables take precedence; changes restart the remote runtime on the next connect;
  - **Model credential source**: `local-proxy` (default), `local-env`, `remote-native`, with live availability/source status of local credentials (never echoes secrets).
  - **Remote connection (optional, SSH and WSL hosts)**: enables DSH Web's native remote connection by binding the managed remote DSH to a selected remote NIC IPv4 or IPv6 address (one address per host). An optional public address (IPv4/IPv6 or hostname) and port (default `3080`) set `--public-url`/`--trusted-host` when the public address differs from the bind address; IPv6 authorities are bracketed (`[addr]:port`). This is plain HTTP without TLS or a reverse proxy — use it only on a trusted LAN or Tailscale. Local remote tabs still go through the SSH tunnel (for WSL, through an in-distro TCP relay to the selected bind address); changes take effect on the next (re)connect. The host card shows the resulting remote URL. Reading interfaces while disconnected briefly opens an SSH connection and closes it after the probe. The same section is available in the Add Host form under Advanced; its Read interfaces action uses the entered SSH fields for a one-shot probe and does not save them.
  - **Keep running runtime (optional, off by default)**: when enabled, connecting to a host whose managed remote runtime is still alive attaches to that instance as-is instead of stopping/restarting it, even if host settings or the runtime version differ. The connection uses the instance's recorded tunnel port and re-establishes the proxy/credential reverse ports it was started with. Settings that need a restart (credential source, network proxy, environment variables, remote connection, runtime version) take effect only after the runtime is stopped explicitly and the next connection is made. The option is also available in the Add Host form under Advanced.
- Operation steps and live logs are shown in the Operation Logs tab.

**Remote runtime (isolated managed root, VS Code Server style)**

- Everything lives under `~/.dsh-remote-workspace/` on the remote: `runtime/` (Node + `@deepseek-ai/dsh` + pnpm), `home/` (dedicated `DSH_HOME` with managed profile `remote`), `agents/`, `run/`, `logs/`, `uploads/`, `backups/`. The remote native `~/.dsh` is never read or written.
- If the remote has no compatible Node, Node 24.22.3 is downloaded automatically (built-in sources: nodejs.org, then npmmirror; a per-host Node download source mirror replaces them), then DSH matching the local version is installed via npm and the managed profile is initialized from the `web` template on first connect.
- Runtime installation and plugin installation share the per-host npm network config: **remote direct** accesses the internet from the remote; **tunnel to local network** exposes a local HTTP/CONNECT proxy through a reverse tunnel (SSH reverse port forwarding; a Node relay inside the distro for WSL) so Node/DSH downloads and pnpm installs use the local network. Optional npm registry and Node download mirrors apply as described above. Changing these settings restarts the remote runtime on the next connect to apply them, unless the host enables "Keep running runtime".

**Local rendering & window modes**

- Desktop overlay multi-tab (default on Desktop): uses `window.dshDesktop.browser` webview leases plus a persistent top tab bar — "Local DSH" is always the first tab, one remote tab per machine (separate webview/partition, switching does not reload; closing a tab only closes the view and keeps the tunnel/connection and the remote runtime alive — reopening from the host card is instant; use the Disconnect button to drop the tunnel, which also closes that machine's overlay tab). Stopping the remote runtime closes its overlay tab too. On Windows the tab bar shares the 40px caption strip with DSH's own caption menu / sidebar toggle and reserves room for both.
- Window mode setting: `auto` (default; overlay on Desktop when the bridge is available, otherwise a browser tab), `overlay` (in-window overlay tabs), `external-browser` (system browser window via `window.open`; subject to browser popup blocking and the shared `127.0.0.1` cookie jar across ports).

**Remote Plugins page**

- Connecting from this page only establishes the tunnel and loads remote plugin status; it does not automatically open a remote tab or browser window.
- Lists locally installed plugins with remote status (not installed / installed / version mismatch / disabled / error / remote-only); supports install/update/reinstall to remote, sync config/data, uninstall, "install all missing", and batch install/uninstall.
- Installation uses **npm install** instead of packing/uploading: builds `name@version` from the local version (git/tarball sources pass through as-is) and runs remote `pluginManager/inspect` + `installBundle` against the registry; `link:`/`file:` dev plugins cannot be installed remotely via npm and are flagged in the preview.
- When pnpm build-script approval blocks an install, offers "approve build scripts and retry"; on `restart-required`, restarts the remote runtime and reconnects automatically.
- If another remote plugin operation holds the profile writer lock during uninstall, the removal is retried once and the remote bundle list is checked afterwards, so a removal completed by the other writer is still reported as success.

**Config & data sync** (Plan preview → confirm)

- Config: reads the plugin's entries from the local profile `cordis.patch.yml` (preserving `!!js` tags and comments) and writes them into the remote managed profile; the default conflict policy is **keep remote**, with optional overwrite from local (backup first).
- Data: scans profile/home-level plugin data directories; excludes secret files (`secrets.json`, `*.credentials.yaml`, `.env`, ...), logs/caches/lock files and symlinks; SQLite files are exported as consistent snapshots via `node:sqlite` `VACUUM INTO`, swapped in, and stale `-wal/-shm` files are cleaned up.
- Backups are written to remote `backups/<opId>/` before changes; per-file failures are recorded and backups are kept for inspection.

**Model credentials & model sync**

- Credential source per host:
  - `local-proxy` (default): establishes a reverse tunnel on connect to the local credential proxy (SSH reverse port forwarding; Node relay in WSL; remote loopback port recorded in remote `run/remote.json` 0600). The remote runtime only receives a placeholder credential and a `DEEPSEEK_BASE_URL` pointing at the reverse port — real credentials never touch the remote disk. At request time the proxy resolves the local DeepSeek credential (API key from `.credentials.yaml` refs → process env → `$DSH_HOME/.env`; falls back to the local DeepSeek account sign-in record `deepseek-account-platform/default`; prefers whichever matches the local default model route). Account tokens are sent as `x-dsh-auth-token` plus client identity headers and only to the official `https://api.deepseek.com` origin. When the tunnel is down, remote model calls fail instead of falling back to direct connections.
  - `local-env`: injects local key environment variables into the remote launch environment (process env only, not written to disk; API key only) and injects third-party provider configs into the remote profile.
  - `remote-native`: uses the remote managed home's own credentials (configure under Models in the remote window).
- Third-party model providers (`llm-pi-ai` providers from the local DSH Models page) follow the credential mode: `local-proxy` forwards them through `/providers/<id>` with per-protocol real keys (Bearer for OpenAI-compatible, `x-api-key` for Anthropic, `x-goog-api-key` for Gemini) so keys and local-network gateways stay on this machine; `local-env` injects their configs and passes keys via the launch env. The proxy uses the provider's explicit `baseURL`, or for a built-in DSH catalog route the fixed default endpoint from the local `llm.listConfigurableProviders()` directory (for example `qwen-token-plan-individual-cn` needs no `baseURL` in the profile). It also mirrors the credential header chosen by the remote DSH, so built-in routes may omit `api` as well. Providers with neither an explicit nor a fixed catalog endpoint (for example deployment- or environment-templated endpoints) still cannot be proxied and are skipped with a log note. Switching back to `remote-native` restores the remote profile's own entries.
- Default model sync: in `local-env` / `local-proxy` modes the local `agent-default-model` selection (provider, model, `reasoningEffort`) is mirrored into the remote managed profile; the `deepseek-account` route is mapped to `deepseek-official` (the route that carries the injected credential). Switching back to `remote-native` restores the remote's own selection.
- Switching the credential mode restarts the remote runtime on the next connect to apply it (unless "Keep running runtime" is enabled).

**WSL remotes (Windows host)**

- WSL distributions are discovered via `wsl.exe --list --quiet` and listed as `WSL · <distro>` hosts — no sshd needed inside WSL.
- The transport runs a POSIX shell inside the distro via `wsl.exe -d <distro> -- sh -s`; file read/write/backup/sync go through the shell + base64. The managed root stays at `~/.dsh-remote-workspace/` inside the distro.
- Platform probing filters out `/mnt/<drive>` Windows PATH entries so Windows node/curl are not picked up by mistake.
- The local tunnel (Windows → WSL) relies on WSL localhost forwarding (`localhostForwarding`, on by default); reverse tunnels (local network proxy / local credential proxy) are multiplexed through the same connection by a Node relay helper inside the distro, so no WSL → Windows outbound access or firewall rules are required.
- In "tunnel to local network" mode, if WSL has no Node yet, a Node archive is downloaded on the Windows host (built-in sources or the configured Node download source mirror) and uploaded/extracted to serve as relay and managed runtime; everything else is identical to SSH hosts.
- Only appears on Windows hosts (`process.platform === 'win32'`); WSL2 is recommended.

**Agent tools & slash command** (implementation design: [docs/agent-tools-slash-commands.md](docs/agent-tools-slash-commands.md))

- 13 agent tools registered when the local host composes `tools`: `remote_workspace_list/status/open/connect/disconnect/stop_runtime`, `remote_plugins_list`, `remote_plugin_plan/apply/sync/uninstall`, `remote_operation_status/cancel`. Read-only tools return structured JSON envelopes; write tools request DSH one-shot approval (same gate as `plugin_manager`, `danger-full-access` runs directly, everything else fails closed without approval) and never accept secrets.
- `/remote-workspace` slash command (no short alias): `list`, `status`, `open`, `connect`, `disconnect`, `stop`, `plugins`, `install`, `sync`, `uninstall`, `apply`, `ops`, `cancel`, `help`. Mutation subcommands first generate a stored plan (10-minute TTL, remote fingerprint check) and return a `planId`; `/remote-workspace apply <planId>` confirms execution, with `--approve-builds` for build-script approval.
- An `open-remote` UI event (host long-poll `GET /api/dsh-remote-workspace/ui-events`) opens/focuses the remote overlay tab or browser window; a `close-remote` event closes that machine's local remote tab when it disconnects or its remote runtime stops. The launch token URL only travels over this authenticated local channel, never into tool/command output.
- A managed remote runtime is launched with `DSH_REMOTE_WORKSPACE_RUNTIME=1`, where the plugin disables its entire control plane.

Example:

```text
/remote-workspace list
/remote-workspace open wsl:Ubuntu
/remote-workspace install wsl:Ubuntu dsh-pet --config
/remote-workspace apply plan-xxxx-1
/remote-workspace ops
```

**Security notes**

- Credential modes (`local-proxy` / `local-env` / `remote-native`) trade off isolation against convenience:
  - `local-proxy` (default) keeps real credentials on this machine, but while connected the remote side can make model requests through the local reverse-tunneled proxy using your quota. Disconnect to cut it off.
  - `local-env` injects the local API key into the remote process environment (not written to disk, but readable by remote processes, including root, while running). Use only with hosts you trust.
  - `remote-native` uses only remote-side credentials; local credentials never reach the remote.
- SSH host keys are pinned on first connect (TOFU — verify the fingerprint if the host is not trusted). Passwords are stored only locally (`0600`) and never echoed; prefer keys or ssh-agent.
- Agent write tools go through DSH's one-shot approval gate (`danger-full-access` sessions run directly; missing/rejected approval fails closed). Tool and command arguments never accept passwords, keys, or tokens, and launch tokens never appear in tool/command output or logs.
- In `local-proxy` mode, DeepSeek account tokens are only sent to the official `https://api.deepseek.com` origin; third-party providers are forwarded with their own per-protocol keys.

**Internationalization (all DSH languages)**

- Client UI, settings page, remote tab bar, and host-side operation steps/logs, plan previews and error messages ship with dictionaries for every language DSH supports: 简体中文, English, 日本語, Español, Français, Deutsch, Русский, Português. The client follows "Settings → General → UI language" live; host output follows the `x-drw-locale` request header (tools/commands use the system locale) with English fallback. Plugin metadata (`locale/*.json`) and localized DSH bundle metadata use the same language set.

**Settings page (DSH Settings → Remote Workspace / the "Settings" tab in the panel)**

- Default sync config/data toggles, default conflict policy, window mode, remote managed root and profile name, DSH version override (empty follows local).

### Not yet implemented (future versions)

- Baseline hashes for data sync (three-way conflict detection) and a backup history restore page;
- Native desktop standalone windows (requires a multi-window bridge from DSH Desktop, see design doc 5.2.1);
- Offline/intranet runtime package upload (`upload` strategy), native Windows remotes (non-WSL), macOS remote verification.

### Installation (local DSH)

After installing this plugin in your local DSH (Desktop or Web profile), a "Remote Workspace" entry appears in the sidebar, and a "Remote Workspace" settings page appears in DSH Settings.

```bash
# Install from npm into a local profile (desktop or web profile)
dsh plugin --profile desktop add @x-man007/dsh-remote-workspace
dsh plugin --profile web add @x-man007/dsh-remote-workspace
```

Installing from npm needs no pnpm build-script approval: the published tarball already contains `lib/` and the bundled pure-JavaScript `ssh2`, and the package has no install-time build steps. Installing straight from the GitHub repository (`github:x-man97/dsh-remote-workspace`) is a source install: pnpm builds it via `prepack` and will ask you to approve build scripts.

For development, build the project and link the local directory into a profile instead (the profile loads `lib/` directly):

```bash
npm run build
dsh plugin --profile desktop add link:/absolute/path/to/dsh-remote-workspace
```

### Development

```bash
npm install --registry=https://registry.npmjs.org/
npm run typecheck
npm run build          # host -> lib/  client -> lib/client.js
npm test               # unit + local shell launcher tests (WSL2 integration test runs on Windows with DRW_WSL_IT_DISTRO=<distro>)
```

`lib/` is generated by `npm run build` and is not committed (it is in `.gitignore`). `npm publish` runs `prepack`, which builds the host, bundles `ssh2` into `lib/vendor/ssh2.cjs` and builds the client, so the npm tarball needs no build-script approval on install: `ssh2` is only a devDependency for that bundle, and the only runtime dependency (`yaml`) has no install script. The bundled pure-JavaScript `ssh2` omits its optional native binding; its licenses are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Layout:

```text
src/host/      local control plane: SSH/WSL transports, remote runtime, tunnels, remote API, credential proxy, model providers, plugin sync, config/data sync, local routes
src/client/    React local UI: workspaces, remote plugins, plan preview, overlay multi-tab window, settings page
src/shared/    types shared between host and client
docs/          design doc (Chinese)
scripts/       client bundle build
test/          node:test suites
```

### Releasing to npm

- Version lives in `package.json`, `package-lock.json` and `dsh.plugin.json`; bump all three (e.g. `npm version 0.3.1 --no-git-tag-version`) and commit.
- Push a tag `vX.Y.Z` matching the package version (via proxy if needed):

```bash
git tag -a v0.3.1 -m "release v0.3.1"
git push origin v0.3.1
```

- [.github/workflows/publish.yml](.github/workflows/publish.yml) runs on `v*` tags: verifies the tag matches `package.json`, runs `npm ci` and `npm run typecheck`, then publishes with **npm Trusted Publishing (OIDC)** — no npm token secret required (the GitHub Actions trusted publisher is configured on the npm package). `prepack` builds the host, bundles `ssh2` and builds the client before publishing.
- npm runs a post-publish security scan, so the new version may return 404 / keep the old `latest` for several minutes after the workflow succeeds; poll `https://registry.npmjs.org/@x-man007%2fdsh-remote-workspace/<version>` instead of republishing.

### Remote files & uninstall

- All remote files live under `~/.dsh-remote-workspace/`; to completely remove the remote environment, `pkill` the DSH process on the remote, then `rm -rf ~/.dsh-remote-workspace`.
- The remote native `~/.dsh` and `~/.agents` are never read or modified.

### License

MIT

---

## 简体中文

DeepSeek Harness 的远程工作区插件（DSH 0.4）：远端机器运行完整的 DSH 运行时，本地只做主机管理与远端 UI 渲染。本地页面读取本地已安装插件，可一键通过 npm 安装到远端并可选同步插件配置与数据；模型凭据（DeepSeek API Key 或本地 DeepSeek 账号登录，以及第三方模型提供商）可经本机代理提供，真实凭据不出本机。本地 agent 可通过 13 个 `remote_*` 工具驱动同一套控制面，用户也可在输入框使用 `/remote-workspace` 命令。

设计文档见 [docs/design.md](docs/design.md)。
远端文件上传/下载桥接、DSH Desktop 配套能力说明与 Windows 手动验收见 [docs/remote-file-transfer.md](docs/remote-file-transfer.md)。

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

### 环境要求

- 本地 DSH `^0.4.0-rc.1`（Desktop 或 Web profile；桌面端推荐，用于浮层多标签窗口）。
- 远端主机：可通过 SSH 访问的 Linux 或 macOS；Windows 本机会自动发现本机 WSL 分发版（无需 sshd）。
- 开发：Node.js `>= 22`。

### 快速开始

1. 在本地 DSH profile 中安装插件（见[安装](#安装本地-dsh)）。
2. 打开侧栏的 **远程工作区**：`~/.ssh/config` 中的主机自动列出，也可手动添加 SSH 主机；Windows 下自动列出 WSL 分发版。
3. 可选：在主机卡片点「配置...」，设置 SSH 连接参数与只写密码、npm 网络配置、npm 镜像源、Node 下载源镜像、模型凭据来源。
4. 点击主机卡片的「连接」——连接过程中可随时用主机卡片的「中断」按钮中止；连接完成后自动打开远端窗口（桌面端为浮层标签页，Web 端为新浏览器标签页、受弹窗拦截影响），卡片上会列出远端 DSH 已有的工作区。在「远程插件」页点击「连接」只建立连接以加载远端插件列表，不会自动打开远端窗口或标签页。
5. 切到 **远程插件** 页签，可把本地插件安装到远端、同步配置/数据或卸载；所有变更先经过 Plan 预览再执行。
6. 在本地对话中输入 `/remote-workspace`（或让 agent 调用 `remote_*` 工具），即可列出主机、打开远端窗口或生成/执行远端插件计划。

### 当前版本（v0.3）已实现

**远程工作区页**（页签：工作区 / 远程插件 / 操作日志 / 设置）

- 只维护主机，不维护本地工作区登记：`~/.ssh/config` 自动读取 + 手动登记 + Windows 本机 WSL 分发版自动发现。
- 主机卡片操作：连接 / 重试、连接中「中断」、断开、停止远端运行时、配置...、隐藏 / 显示（「显示已隐藏的主机」）、移除（仅手动登记主机）。
- 主机卡片可按住标题旁的拖动手柄拖动排序，顺序会保存在本机并在刷新/重启后保留；手柄聚焦时可用 `↑`/`↓` 方向键移动，已隐藏主机在隐藏区域内保持各自的顺序。
- 连接后在卡片列出远端 DSH 已有工作区（读取远端 `$DSH_HOME/storages/workspace.json`），可直接在远端窗口打开。
- 主机「配置...」弹窗：SSH 连接参数（显示名称、地址、端口、用户名、私钥路径、可选的只写密码）以及按主机配置的网络与凭据项：
  - **npm 网络配置**：远端直装（默认）/ 隧道到本地网络；
  - **npm 镜像源**（可选，http(s) URL）；
  - **Node 下载源镜像**（可选，http(s) 基地址，保持 Node dist 目录结构 `<base>/v<version>/<file>`）；
  - **自定义环境变量**（可选键→值，如 `NODE_OPTIONS=--report-exclude-network`）：仅注入远端 DSH 运行时启动环境，插件管理的凭据/代理/npm 源变量优先；修改后下次连接自动重启远端运行时生效；
  - **模型凭据来源**：`local-proxy`（默认）/ `local-env` / `remote-native`，并实时显示本机凭据是否可用及来源（不回显密钥）。
  - **远程连接（可选，SSH 与 WSL 主机）**：把托管远端 DSH 绑定到所选的远端网卡 IPv4 或 IPv6 地址（每台主机一个地址），从而开启 DSH Web 原生远程连接。可填写对外地址（IPv4/IPv6 或域名）与对外端口（默认 `3080`）；对外地址与绑定地址不同时自动设置 `--public-url`/`--trusted-host`，IPv6 地址会自动写成 `[地址]:端口`。仅明文 HTTP，不使用 TLS 或反向代理，请只在可信局域网或 Tailscale 中使用。本地远端标签仍经 SSH 隧道访问（WSL 经分发版内的 TCP 中继转发到所选绑定地址），修改后需重新连接生效。主机卡片会显示生成的远程连接地址。未连接时读取网卡会临时建立一次连接，读取完成后立即关闭。添加主机表单的「高级」区域也包含同一套远程连接配置；添加前点击「读取网卡」会用当前填写的 SSH 参数临时探测，不保存这些参数。
  - **连接时保留运行中运行时（可选，默认关闭）**：开启后，连接时若托管远端运行时仍在运行，会直接连接到该实例，不因主机配置或运行时版本不同而停止/重启它。连接沿用该实例记录的本地隧道端口，并按它启动时的设置重建网络代理/本地凭据代理的反向端口。需要重启才能生效的改动（凭据来源、网络代理、环境变量、远程连接、运行时版本）需先手动停止远端运行时，下次连接才会生效。添加主机表单的「高级」区域同样提供该选项。
- 操作步骤与实时日志在「操作日志」页签展示。

**远端运行时（隔离托管根，对标 VS Code Server）**

- 全部落在远端 `~/.dsh-remote-workspace/`：`runtime/`（Node + `@deepseek-ai/dsh` + pnpm）、`home/`（独立 `DSH_HOME` 与托管 profile `remote`）、`agents/`、`run/`、`logs/`、`uploads/`、`backups/`；不读写远端原生 `~/.dsh`。
- 远端无兼容 Node 时自动下载 Node 24.22.3（内置源 nodejs.org → npmmirror 回退；配置了 Node 下载源镜像则用镜像），再用 npm 安装与本地版本一致的 DSH；首次连接自动用 `web` 模板初始化托管 profile。
- 运行时安装与插件安装共用主机级 npm 网络配置：**远端直装**——远端直接访问外网；**隧道到本地网络**——本地起 HTTP/CONNECT 代理并经反向隧道（SSH 反向端口转发；WSL 下为分发版内 Node 中继）供下载 Node/DSH 与 pnpm 安装走本机网络。可选 npm 镜像源与 Node 下载源镜像如上。修改后下次连接自动重启远端运行时以应用；开启「连接时保留运行中运行时」的主机除外。

**本地渲染与窗口形态**

- 桌面端浮层多标签（桌面默认）：`window.dshDesktop.browser` webview 租约 + 顶部常驻标签栏——「本地 DSH」固定为第一个标签，每台机器一个远端标签（独立 webview/partition，切换不重载；关闭标签只关闭视图，保留隧道连接与远端运行时，从主机卡片重新打开即时恢复；需断开请点「断开」，断开时也会关闭该机器的远端标签；停止远端运行时同样会关闭标签）。Windows 下标签栏与 DSH 自身标题条（应用/编辑菜单、侧栏折叠按钮）共用顶部 40px 并为其留位，避免重叠。
- 设置页「窗口形态」：`auto`（默认；桌面端有浮层桥时用浮层，否则浏览器新标签页）、`overlay`（主窗口内浮层多标签）、`external-browser`（系统浏览器窗口，`window.open`；受浏览器弹窗拦截与同主机 `127.0.0.1` 多端口共享 Cookie 罐限制）。

**远程插件页**

- 在本页点击「连接」只建立连接并加载远端插件状态，不会自动打开远端标签页或浏览器窗口。
- 列出本地已安装插件及远端状态（未安装 / 已安装 / 版本不一致 / 已停用 / 异常 / 仅远端）；支持安装/更新/重装到远端、同步配置/数据、卸载、「安装全部缺失」、批量安装/卸载。
- 安装采用 **npm 安装**（不打包上传）：按本地版本生成 `name@version`（git/tarball 源透传原 spec），远端 `pluginManager/inspect` + `installBundle` 从 registry 安装；`link:`/`file:` 本地开发插件不支持远端 npm 安装并在预览中提示。
- 被 pnpm 构建脚本审批拦截时给出「批准构建脚本并重试」；`restart-required` 时自动重启远端运行时并重建连接。
- 卸载时若另一个远端插件操作占用了 profile 写入锁，会重试一次并在之后检查远端插件列表；若插件已被另一个操作移除，则按卸载成功处理。

**配置与数据同步**（Plan 预览 → 确认执行）

- 配置：读取本地 profile `cordis.patch.yml` 中属于该插件的条目（保留 `!!js` 与注释），写入远端托管 profile；冲突策略默认**保留远端**，可选本地覆盖（先备份）。
- 数据：扫描 profile/home 级插件数据目录；自动排除密钥文件（`secrets.json`、`*.credentials.yaml`、`.env` 等）、日志/缓存/锁文件与符号链接；SQLite 文件用 `node:sqlite` 的 `VACUUM INTO` 取一致快照后替换并清理旧 `-wal/-shm`。
- 写入前备份到远端 `backups/<opId>/`；单文件失败记录，失败后保留备份可查。

**模型凭据与模型同步**

- 按主机的模型凭据来源：
  - `local-proxy`（默认）：连接时建立反向隧道（SSH 反向端口转发；WSL 下为分发版内 Node 中继；远端回环端口记录于远端 `run/remote.json` 0600）→ 本机凭据代理。远端运行时只拿到占位凭据与指向反向端口的 `DEEPSEEK_BASE_URL`，真实凭据不落远端磁盘。本机代理按请求实时解析本地 DeepSeek 凭据（API Key：`.credentials.yaml` refs → 进程环境变量 → `$DSH_HOME/.env`；无 API Key 时回退本地 DeepSeek 账号登录记录 `deepseek-account-platform/default`；两者都有时跟随本地默认模型路由选择）。账号 token 以 `x-dsh-auth-token` + 客户端标识头发送，且只发往官方 `https://api.deepseek.com` 源站。隧道断开后远端模型调用直接失败，不降级直连。
  - `local-env`：启动远端运行时注入本地密钥环境变量（只存在远端进程环境，不落盘；仅 API Key），并把第三方模型提供商配置注入远端 profile。
  - `remote-native`：使用远端托管 home 自己的凭据（在远端窗口 Models 中配置）。
- 第三方模型提供商（本地 DSH 模型页配置的 `llm-pi-ai` 提供商）跟随凭据模式生效：`local-proxy` 经 `/providers/<id>` 转发并按协议注入真实密钥（OpenAI 兼容 Bearer、Anthropic `x-api-key`、Gemini `x-goog-api-key`），真实密钥与本地内网网关留在本机；`local-env` 注入其配置并通过启动环境变量传入密钥。代理优先使用提供商显式声明的 `baseURL`；内置 DSH 目录路由没有显式 `baseURL` 时，使用本地 `llm.listConfigurableProviders()` 目录给出的固定默认端点（例如 `qwen-token-plan-individual-cn` 无需在 profile 填写 `baseURL`），并按远端 DSH 实际发送的凭据请求头匹配协议，因此内置路由也可以省略 `api`。既没有显式地址也没有固定目录端点的提供商（例如按部署或环境变量拼接地址的端点）仍无法代理，会跳过并记录日志。切回 `remote-native` 恢复远端 profile 原有配置。
- 默认模型同步：`local-env` / `local-proxy` 模式下把本地 `agent-default-model`（provider、model、`reasoningEffort`）镜像到远端托管 profile；账号路由 `deepseek-account` 映射为持有注入凭据的 `deepseek-official`；切回 `remote-native` 时恢复远端原有选择。
- 切换凭据模式后下次连接自动重启远端运行时以应用（开启「连接时保留运行中运行时」的主机除外）。

**WSL 远端（Windows 本机）**

- 通过 `wsl.exe --list --quiet` 自动发现本机 WSL 分发版，作为 `WSL · <distro>` 主机列出——**不需要在 WSL 里配置 sshd**。
- 传输层通过 `wsl.exe -d <distro> -- sh -s` 在分发版内执行 POSIX shell，文件读写/备份/同步经 shell + base64 完成；托管根仍在分发版内 `~/.dsh-remote-workspace/`。
- 平台探测过滤 `/mnt/<盘符>` 的 Windows PATH 条目，避免误选 Windows 的 node/curl。
- 本地隧道（Windows → WSL）依赖 WSL localhost 转发（`localhostForwarding`，默认开启）；反向隧道（本地网络代理 / 本地凭据代理）由分发版内 Node 中继 helper 经同一条 Windows→WSL 连接复用，不依赖 WSL → Windows 出站网络或防火墙放行。
- 「隧道到本地网络」模式下若 WSL 尚无 Node，会在本机下载 Node 压缩包（使用内置源或配置的 Node 下载源镜像）并上传解压作为中继与托管运行时；其余与 SSH 主机完全一致。
- 仅在 Windows 本机（`process.platform === 'win32'`）出现；推荐 WSL2。

**Agent 工具与 slash 命令**（实现设计见 [docs/agent-tools-slash-commands.md](docs/agent-tools-slash-commands.md)）

- 本地宿主组合了 `tools` 时注册 13 个 agent 工具：`remote_workspace_list/status/open/connect/disconnect/stop_runtime`、`remote_plugins_list`、`remote_plugin_plan/apply/sync/uninstall`、`remote_operation_status/cancel`。只读工具返回结构化 JSON；写工具在审批策略允许时逐次请求 DSH 原生审批（与内置 `plugin_manager` 同级，`danger-full-access` 直接执行，其余模式审批拒绝/不可用即失败且不降级），参数不接受任何密钥。
- `/remote-workspace` slash 命令（仅全名，不注册短别名）：`list`、`status`、`open`、`connect`、`disconnect`、`stop`、`plugins`、`install`、`sync`、`uninstall`、`apply`、`ops`、`cancel`、`help`。变更类子命令先生成并登记 Plan（10 分钟有效、远端指纹校验），返回 `planId`；再用 `/remote-workspace apply <planId>` 确认执行，`--approve-builds` 用于批准构建脚本。
- 打开远程窗口通过宿主长轮询 `GET /api/dsh-remote-workspace/ui-events` 推送 `open-remote` 事件（桌面浮层/浏览器窗口），断开或停止远端运行时时推送 `close-remote` 事件关闭该机器的本地远端标签；带启动 token 的 URL 只走该本地鉴权通道，不进入工具/命令输出与日志。
- 托管远端运行时以 `DSH_REMOTE_WORKSPACE_RUNTIME=1` 启动，该实例内的插件不注册任何控制面（routes/tools/commands）。

示例：

```text
/remote-workspace list
/remote-workspace open wsl:Ubuntu
/remote-workspace install wsl:Ubuntu dsh-pet --config
/remote-workspace apply plan-xxxx-1
/remote-workspace ops
```

**安全说明**

- 三种模型凭据来源（`local-proxy` / `local-env` / `remote-native`）在隔离性与便利性之间取舍：
  - `local-proxy`（默认）：真实凭据留在本机，但连接期间远端可经本机反向隧道代理发出模型请求并消耗本机额度；断开连接即切断。
  - `local-env`：把本地 API Key 注入远端进程环境（不落盘，但运行期间远端进程含 root 可读取），仅建议用于可信主机。
  - `remote-native`：只使用远端托管 home 自己的凭据，本机凭据不会到达远端。
- SSH 主机密钥首次连接固定（TOFU，非可信主机请人工核对指纹）；密码只保存在本机（`0600`）且不回显，优先使用私钥或 ssh-agent。
- agent 写工具受 DSH 一次性审批门槛约束（`danger-full-access` 会话直接执行，审批缺失/被拒即 fail-closed）；工具与命令参数不接受密码、密钥或 token，启动 token 不进入工具/命令输出与日志。
- `local-proxy` 模式下 DeepSeek 账号 token 只发往官方 `https://api.deepseek.com` 源站；第三方模型提供商按对应协议注入各自密钥后转发。

**多语言（支持 DSH 的全部语言）**

- 客户端界面、设置页、远端标签栏，以及宿主侧操作步骤/日志、计划预览与错误提示均提供 DSH 支持的全部语言词典：简体中文、English、日本語、Español、Français、Deutsch、Русский、Português。客户端跟随「设置 → 通用 → 界面语言」即时切换；宿主侧按请求头 `x-drw-locale` 输出对应语言（工具/命令使用系统语言），缺失时回退英文。插件元数据（`locale/*.json`）与 DSH 本地化 bundle 元数据同样覆盖这些语言。

**设置页（DSH 设置 → 远程工作区 / 面板「设置」页签）**

- 默认同步配置/数据开关、默认冲突策略、窗口形态、远端管理根与 profile 名、DSH 版本覆盖（留空跟随本地）。

### 尚未实现（后续版本）

- 数据同步基线哈希（三方冲突判定）与备份历史恢复页面；
- 桌面原生独立窗口（需 DSH Desktop 提供多窗口桥，详见设计文档 5.2.1）；
- 离线/内网上传运行时包（`upload` 策略）、Windows 原生远端（非 WSL）、macOS 远端验证。

### 安装（本地 DSH）

在本地 DSH（Desktop 或 Web profile）中安装本插件后，侧栏会出现「远程工作区」入口，DSH 设置中出现「远程工作区」设置页。

```bash
# 从 npm 安装到本地 profile（desktop 或 web profile）
dsh plugin --profile desktop add @x-man007/dsh-remote-workspace
dsh plugin --profile web add @x-man007/dsh-remote-workspace
```

从 npm 安装不需要 pnpm 的构建脚本放行：已发布的 tarball 自带 `lib/` 和打包好的纯 JavaScript `ssh2`，包本身没有安装期构建步骤。直接从 GitHub 仓库安装（`github:x-man97/dsh-remote-workspace`）属于源码安装，pnpm 会通过 `prepack` 构建，因而会要求放行构建脚本。

开发期请先构建，再把本地目录链接进 profile（profile 直接加载 `lib/`）：

```bash
npm run build
dsh plugin --profile desktop add link:/本仓库绝对路径/dsh-remote-workspace
```

### 开发

```bash
npm install --registry=https://registry.npmjs.org/
npm run typecheck
npm run build          # host -> lib/  client -> lib/client.js
npm test               # 单元测试 + 本地 shell 启动器测试（WSL2 集成测试需在 Windows 设置 DRW_WSL_IT_DISTRO=<发行版> 运行）
```

`lib/` 由 `npm run build` 生成，不提交进 git（已在 `.gitignore` 中）。`npm publish` 会触发 `prepack`：构建 host、把 `ssh2` 打包进 `lib/vendor/ssh2.cjs`、构建 client，所以发布出的 npm tarball 在安装时不需要任何构建脚本放行——`ssh2` 只作为该打包步骤的 devDependency，唯一的运行时依赖 `yaml` 也没有 install 脚本。打包的是纯 JavaScript 的 `ssh2`（不含可选原生绑定），所含第三方许可证见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

目录：

```text
src/host/      本地控制面：SSH/WSL 传输、远端运行时、隧道、远端 API、凭据代理、模型提供商、插件同步、配置/数据同步、本地路由
src/client/    React 本地页面：工作区、远程插件、计划预览、浮层多标签窗口、设置页
src/shared/    宿主/客户端共享类型
docs/          设计文档
scripts/       客户端打包脚本
test/          node:test 测试
```

### 发布到 npm

- 版本号位于 `package.json`、`package-lock.json`、`dsh.plugin.json` 三处，需同步修改（如 `npm version 0.3.1 --no-git-tag-version`）并提交。
- 推送与包版本一致的 tag `vX.Y.Z`（必要时走代理）：

```bash
git tag -a v0.3.1 -m "release v0.3.1"
git push origin v0.3.1
```

- [.github/workflows/publish.yml](.github/workflows/publish.yml) 在 `v*` tag 上运行：校验 tag 与 `package.json` 版本一致 → `npm ci` → `npm run typecheck` → 通过 **npm Trusted Publishing（OIDC）** 发布，无需 npm Token Secret（已在 npm 包上配置 GitHub Actions 信任发布者）。`prepack` 会在发布前自动构建 host、打包 `ssh2`、构建 client。
- npm 发布后还会执行自动安全扫描，工作流成功后的数分钟内版本接口可能仍返回 404、`latest` 仍指向旧版属于正常现象；请轮询 `https://registry.npmjs.org/@x-man007%2fdsh-remote-workspace/<version>`，不要重复发布同一版本。

### 远端落盘与卸载

- 所有远端文件都在 `~/.dsh-remote-workspace/`；完全卸载远端环境 = 在远端 `pkill` 对应 DSH 进程后 `rm -rf ~/.dsh-remote-workspace`。
- 远端原生 `~/.dsh`、`~/.agents` 默认不被读取或修改。

### 许可证

MIT
