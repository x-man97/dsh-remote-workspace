# dsh-remote-workspace

DeepSeek Harness 的远程工作区插件（v0.1）：远端为运行时、本地负责渲染；本地页面读取本地已装插件，可一键安装到远端并可选同步插件配置与数据。

设计文档见 [docs/design.md](docs/design.md)。

## 当前版本（v0.1）已实现

- **远程工作区页**（页签：工作区 / 远程插件 / 操作日志 / 设置）：只维护主机（`~/.ssh/config` 自动读取 + 手动登记），不维护本地工作区登记；一键连接/断开/停止远端运行时；连接后在主机卡片中显示远端 DSH 已有的工作区（读取远端 `$DSH_HOME/storages/workspace.json`），可直接打开远端窗口；每台主机可通过「配置...」按钮配置该主机的模型凭据来源与「npm 网络配置」（远端直装（默认）/ SSH 隧道到本地网络）及可选 npm 镜像源；操作步骤与实时日志在「操作日志」页签展示。
- **远端运行时（隔离托管根，对标 VS Code Server）**：
  - 全部落在远端 `~/.dsh-remote-workspace/`：`runtime/`（Node + `@deepseek-ai/dsh` + pnpm）、`home/`（独立 `DSH_HOME` 与托管 profile `remote`）、`agents/`、`run/`、`logs/`、`uploads/`、`backups/`；
  - 不读写远端原生 `~/.dsh`；远端无兼容 Node 时自动下载 Node 24.22.3（nodejs.org / npmmirror），再用 npm 安装与本地版本一致的 DSH；运行时安装与插件安装共用主机级「npm 网络配置」：默认远端直装（直接访问外网），也可按主机切换为经 SSH 反向隧道走本地网络；
  - 首次连接自动用 web 模板初始化托管 profile。
- **本地渲染**：桌面端使用 `window.dshDesktop.browser` webview 租约 + 顶部统一标签栏——「本地 DSH」作为第一个固定标签，每台机器一个远端标签（独立 webview/partition，切换不重载，关闭标签只断隧道、默认保活远端运行时；标签栏常驻，切回「本地 DSH」时本地页面整体下移让出标签栏）；浏览器端降级为 `window.open` 新标签页。
- **远程插件页**：列出本地已安装插件与远端状态差异（未安装/已安装/版本不一致/已停用/异常/仅远端）；支持安装到远程、同步配置/数据、卸载，以及「安装全部缺失」。
  - 安装：不再打包上传，改为 **npm 安装**——按本地版本生成 `name@version`（git/tarball 源透传原 spec），远端 `pluginManager/inspect` + `installBundle` 从 registry 安装；`link:`/`file:` 本地开发插件不支持远端 npm 安装并在预览中提示；
  - npm 网络配置按主机配置（「工作区 → 主机 → 配置...」，同时作用于运行时安装与插件安装）：**远端直装（默认）**——远端直接访问外网；**SSH 隧道到本地网络**——本地起 HTTP/CONNECT 代理并经 SSH 反向端口转发，远端下载 Node / npm 安装 DSH 运行时、pnpm 安装插件以及远端 DSH 自身的出网请求都走本机网络；可选 **npm 镜像源**（http(s) URL），通过 `--registry` / `npm_config_registry` 同时作用于运行时 npm install 与远端 DSH 的 pnpm 安装。修改配置后下次连接自动重启远端运行时以应用；
  - 被 pnpm 构建脚本审批拦截时给出「批准构建脚本并重试」；`restart-required` 时自动重启远端运行时并重建连接。
- **配置与数据同步**（Plan 预览 → 确认执行）：
  - 配置：读取本地 profile `cordis.patch.yml` 中属于该插件的条目（保留 `!!js` 与注释），写入远端托管 profile；冲突策略默认**保留远端**，可选本地覆盖（先备份）；
  - 数据：扫描 profile/home 级插件数据目录；自动排除密钥文件（`secrets.json`、`*.credentials.yaml`、`.env` 等）、日志/缓存/锁文件与符号链接；SQLite 文件用 `node:sqlite` 的 `VACUUM INTO` 取一致快照后替换并清理旧 `-wal/-shm`；写入前备份到远端 `backups/<opId>/`；
  - 变更前备份、单文件失败记录、失败后保留备份可查。
- **模型凭据来源**（按主机配置，在主机「配置...」弹窗中与 npm 网络配置同一页面）：`remote-native`（默认，远端托管凭据）、`local-env`（启动远端运行时注入本地密钥环境变量）、`local-proxy`（本地凭据代理）：
  - `local-proxy` 在连接时建立 SSH 反向隧道（远端回环固定端口，记录于远端 `run/remote.json` 0600）→ 本机凭据代理；远端运行时只注入占位凭据与指向反向端口的 `DEEPSEEK_BASE_URL`，不落盘任何真实密钥；
  - 本机代理按本地 DSH 凭据解析顺序实时读取 DeepSeek API Key（`.credentials.yaml` refs → 进程环境变量 → `$DSH_HOME/.env`），替换占位凭据后转发到本地配置的 DeepSeek 上游（`DEEPSEEK_BASE_URL` 或官方端点）；真实密钥不出本机，断开隧道后远端模型调用失败而非降级直连；本地凭据配置不支持 DeepSeek 账号登录（仅支持 API Key），配置弹窗内会明确提醒；
  - 主机「配置...」弹窗显示本机 DeepSeek 凭据是否可用及来源（不回显密钥）；切换凭据模式后下次连接自动重启远端运行时以应用。
- **多语言（中 / 英）**：客户端界面、设置页、远端标签栏，以及宿主侧的操作步骤与日志、计划预览、错误提示均提供中文与英文词典；客户端通过 DSH `locale` 服务注册词典并跟随「设置 → 通用 → 界面语言」即时切换（选中文用中文，其余语言回退英文）；宿主侧按请求头 `x-drw-locale` 输出对应语言文案。
- **设置页（DSH 设置 → 远程工作区 / 面板「设置」页签）**：默认同步配置/数据开关、默认冲突策略、窗口形态、远端管理根与 profile 名、DSH 版本覆盖。

## 尚未实现（后续版本）

- agent 工具（`remote_*`）与 `/remote-workspace` slash 命令；
- 数据同步基线哈希（三方冲突判定）与备份历史恢复页面；
- 桌面原生独立窗口（需 DSH Desktop 提供多窗口桥，详见设计文档 5.2.1）；
- 离线/内网上传运行时包（`upload` 策略）、WSL/Windows 远端、macOS 远端验证。

## 安装（本地 DSH）

在本地 DSH（Desktop 或 Web profile）中安装本插件后，侧栏会出现「远程工作区」入口，DSH 设置中出现「远程工作区」设置页。

```bash
# 在本地 profile 中安装（示例为 desktop profile）
dsh plugin --profile desktop add /Users/liuxuan/src/dsh-remote-workspace
```

开发期也可把本目录链接进 profile 的 `node_modules/dsh-remote-workspace`，并把包名加入 `<profile>/package.json` 的 `dependencies` 与 `dsh.profile.bundles`。

## 开发

```bash
npm install --registry=https://registry.npmjs.org/
npm run typecheck
npm run build          # host -> lib/  client -> lib/client.js
```

目录：

```text
src/host/      本地控制面：SSH、远端运行时、隧道、远端 API、插件同步、配置/数据同步、本地路由
src/client/    React 本地页面：工作区、远程插件、计划预览、浮层多标签窗口、设置页
src/shared/    宿主/客户端共享类型
docs/          设计文档
```

## 远端落盘与卸载

- 所有远端文件都在 `~/.dsh-remote-workspace/`；完全卸载远端环境 = 在远端 `pkill` 对应 DSH 进程后 `rm -rf ~/.dsh-remote-workspace`。
- 远端原生 `~/.dsh`、`~/.agents` 默认不被读取或修改（可选设置里仍预留「复用远端 ~/.agents」，v0.1 暂未接线）。

## 许可证

MIT
