# 远端浮层标签页文件上传 / 下载：根因、桥接架构与 DSH Desktop 配套能力

本文说明 `dsh-remote-workspace` 浮层多标签 webview 中「上传文件/上传文件夹/下载/Zip and download」无反应的根因、当前插件侧兼容桥的实现、与理想 DSH Desktop 配套 bridge 的边界，以及 Windows Desktop 的验收步骤。

## 1. 根因（DSH Desktop 主进程侧）

`dsh-remote-workspace` 的浮层标签页通过 `window.dshDesktop.browser.acquire(workspace)` 租用 webview，并用该 lease 的 `partition` 创建 `<webview>`。DSH Desktop 的 `DesktopBrowserGuests` 把这类 guest 当作 Sidebar Browser 的受限沙箱处理：

1. **下载全部被取消**：`configureSession(session.fromPartition(partition))` 注册
   `browserSession.on("will-download", (event) => { event.preventDefault(); })`。
   better-sidebar 的下载（文件树右键下载的 `download=1` 路由链接、`<a download>` 预览下载、`/sidebar/archive` 压缩包下载）最终都交给 Chromium 下载管理器，于是触发 `will-download` 后被无条件取消：没有保存框、没有落盘、页面也没有错误。
2. **文件选择器被禁用**：`bind()` 的 `will-attach-webview` 强制写入
   `disableDialogs: true`、`sandbox: true`、`contextIsolation: true`，清空插件传入的 preferences，也不提供 preload 或 `select-file` IPC 代理。better-sidebar 的「上传文件/上传文件夹」只是点击隐藏的 `<input type="file" multiple>` / `<input type="file" multiple webkitdirectory>`；`onChange` 永不触发，后续 `/sidebar/upload` POST 就不会发生。
3. **权限面**：该 guest session 的 permission handler 一律拒绝，无 `window.dshDesktop`。因此不能从 guest 内直接调用 Electron 原生保存/选择 API。

结论：只改 better-sidebar 或远端路由无法解决；这是 guest session 策略问题。最彻底的方案需要 DSH Desktop 为可信远端工作区租约提供显式能力，插件侧桥接是当前无法修改主进程时的真实兼容实现（不伪造成功状态，所有成功只在文件实际写入磁盘后提示）。

## 2. 当前实现（仅插件仓库可发布的兼容桥）

相关文件：

- `src/shared/guestBridge.ts`：注入远端页面的 guest 脚本（按来源校验注入）。
- `src/client/remoteBridge.ts`：宿主渲染器与 guest、插件宿主进程之间的桥接协议与状态机。
- `src/client/RemoteWindow.tsx`：webview `dom-ready` 时注入，按 `tab.url` 的 origin 校验是否可信；Windows 上启用上传桥。
- `src/host/local-pick.ts`：插件宿主进程侧的原生文件/文件夹选择与分块读取。
- `src/host/local-download.ts`：插件宿主进程侧的保存对话框、临时文件流式写入、原子落盘/清理。
- `src/host/local-dialog.ts`：跨平台系统对话框进程调用（PowerShell/ WinForms、osascript、zenity/kdialog）。
- `src/host/routes.ts`：`/api/dsh-remote-workspace/remote-bridge/{pick,chunk,download/begin,download/append,download/finish,download/abort}` 路由（沿用 DSH 插件路由的 owner 鉴权）。

### 2.1 上传（Windows 浮层 guest）

1. 插件在宿主页面探测 Windows（`data-platform=win32` / `data-windows-titlebar` / `navigator.platform`），注入 guest 脚本时启用 file input 拦截；macOS 保持原生选择器不拦截。
2. guest 捕获 `input[type=file]` 的 `click`（以及 `showPicker()`），不打开 guest 内的选择器，改为向宿主发送 `pick` 请求（含 `multiple`、`webkitdirectory`）。
3. 插件宿主进程弹出系统原生选择框：
   - Windows：PowerShell + WinForms 的 `OpenFileDialog`（支持多选）或 `FolderBrowserDialog`（目录上传），`-STA -EncodedCommand`，置顶 owner 窗口，路径以 base64 回传，避免中文/空格/编码问题。
   - 目录上传递归收集文件并携带相对路径。
4. 宿主按 256 KiB 分块经 `remote-bridge/chunk` 读取本地文件字节，调用 `window.__drwBridge.pickBegin/pickChunk/pickDone` 在 guest 中构造真实 `File` 对象与 `DataTransfer`，设置 `input.files` 后派发 `change` 事件（目录上传通过 `webkitRelativePath` 保留目录树）。
5. 之后完全走 better-sidebar 原有逻辑：`uploadItemsFromFiles()` → `/sidebar/upload` POST → 远端写入工作区，进度/成功/失败提示由 better-sidebar 的 UI 展示。取消选择只清理挂起请求，不报错、不产生文件。

注意：插件桥必须把选中的文件内容组装成页面内的 `File`（这是 `<input type=file>` 的浏览器模型），因此**超大文件上传**仍会占用 guest 渲染进程内存，受 Chromium/远端上传限制；这是相对 DSH Desktop 原生文件选择器（File 直接来自磁盘）的限制。

### 2.2 下载（流式落盘）

1. guest 捕获以下下载触发（仅限可信远端同源或带 `download` 属性的链接）：
   - better-sidebar 文件树 `downloadFile()` 的无 `download` 属性 `<a href="/sidebar/file?...&download=1">`；
   - 二进制/媒体/PDF/大文件预览的 `<a href="/sidebar/file?...&download=1" download>`；
   - `Zip and download` 的 `<a href="/sidebar/archive?...">`（带 `download=文件名`）；
   - 其他 `blob:`/`data:` 下载链接（如 DSH 文件操作的下载）。
   普通导航链接不拦截。
2. guest 不直接让 Chromium 触发下载（否则会被 `will-download` 取消），而是发送 `download-request`（先根据 `download` 属性、路由 `?path=` 查询参数或 URL 末段猜测文件名）。宿主调用插件宿主进程 `download/begin`：弹出系统原生**保存对话框**（Windows `SaveFileDialog`；macOS `choose file name`；Linux zenity/kdialog；系统对话框命令缺失时回落到 `~/Downloads` 唯一文件名）。用户取消时直接取消 guest 请求，**不会发起远端 GET**（因此取消保存也不会消耗 `/sidebar/archive` 的一次性任务），也不报成功。
3. 选中保存位置后，插件宿主进程创建同目录临时文件 `.name.drw-part-<uuid>`（0600）并返回会话 ID。guest 用带隧道 Cookie 的 `fetch` 打开远端路由，按 `ReadableStream` 流式读取。
4. 宿主渲染器通过 `executeJavaScript` 向 guest 每次拉取 ≤512 KiB 的块，立即以 base64 通过宿主插件路由 `download/append` 追加到本地 `WriteStream`；渲染进程只保留当前小块，**不构造整包 Blob/ArrayBuffer，不把整文件读入内存**。
5. 完成后 `download/finish` 关闭流、`fs.rm` 目标（保存框已确认覆盖）并 `rename` 临时文件为最终路径，宿主 toast 显示「已保存到 `<路径>`」；失败或中断时 `download/abort` 删除临时文件并提示「下载失败…」。下载期间有进度 toast（有 Content-Length 时显示百分比，否则显示已下载字节数）。会话 30 分钟无活动自动清理。

文件名处理：优先使用 `<a download>` 的名称（压缩包等），否则取 better-sidebar `?path=` 的 basename（兼容 Windows 反斜杠），否则 URL 末段；保留中文与空格，过滤 Windows 非法字符与保留设备名（`CON`、`NUL` 等）。

### 2.3 安全边界与隔离

- 注入前在宿主侧校验 webview 当前 URL 的 origin 与通过认证隧道打开的 `tab.url` origin 一致；仅该来源的页面能获得桥接脚本，外部网页导航不注入、不接收其消息。
- 不修改 DSH 主进程、不修改 Sidebar Browser 的 webview 租约、不改 session 权限；普通 `dsh-sidebar-browser` 访问的外部页面仍然不能下载（`will-download` 仍取消）、不能打开文件选择器、媒体/通知权限仍拒绝。
- 本地插件路由沿用 DSH 插件精确路由的 owner 鉴权；本地文件选择/读取只针对用户在原生对话框中亲自选中的文件；下载只能写用户在保存对话框中选定的路径；临时文件 0600，失败/取消/超时清理，写入成功后原子 rename。
- 不依赖未公开的 better-sidebar DOM 类名/CSS，只依赖标准下载链接行为（`download` 属性/`download=1` 同源路由/`blob:`/`data:`）与标准 `<input type=file>` 事件。

## 3. 需要 DSH Desktop 提供的配套 bridge 能力（完整原生方案）

以下是建议的 DSH Desktop 主进程接口，用于替代插件侧的兼容桥；插件可探测能力版本并在可用时切换到原生路径：

```ts
// 仅主窗口 `dsh-app://app` 主 frame 可调用；返回能力版本供插件探测。
const lease = await window.dshDesktop.browser.acquire(
  `dsh-remote-workspace:${machineId}`,
  {
    trustedRemoteWorkspace: {
      origins: ['http://127.0.0.1:<本地隧道端口>'], // 必须仅允许受信任的隧道来源
      allowFileDialogs: true, // 允许 <input type=file>（含 webkitdirectory）或提供 select-file IPC 代理
      allowDownloads: true,   // 原生 DownloadItem 保存；不 blanket preventDefault
    },
  },
)
// lease.capabilities = { trustedRemoteWorkspace: 1, nativeDownloads: true, nativeFileDialogs: true }
```

DSH Desktop 侧要求：

1. **默认策略不变**：普通 `acquire(owner, workspace)` 的 Sidebar Browser 仍保留 `will-download` 取消、`disableDialogs: true`、无 preload、权限全拒绝；可信策略必须由主窗口显式请求，不能继承给任意外部网站。
2. **可信租约绑定来源**：绑定传入的 `origins`（仅本地隧道 loopback 地址），`will-frame-navigate`/`will-redirect`/`setWindowOpenHandler` 仍拒绝白名单外导航与弹窗；外部页面不能获得可信能力。
3. **原生下载**：可信租约的 `will-download` 不 blanket 取消，使用 Electron `DownloadItem` 原生流式落盘（Save As 或 Downloads + 唯一文件名；`done` 事件回报保存路径/取消/失败，暴露进度/取消/暂停/恢复/重试，删除未完成临时文件）。这样不需要 fetch/Blob/base64 中继，也不受渲染进程内存限制；大文件由 Chromium 直接流到磁盘。
4. **原生文件选择**：可信租约内允许 `RunFileChooser`（`disableDialogs` 可按需仅对受信任 guest 设为 false，或提供明确的 `select-file` IPC 代理），支持 `openFile`、多选、`webkitdirectory` 目录选择、`accept` 过滤，并把结果交回 guest 的 `<input type=file>`；同时继续拒绝摄像头、麦克风、通知、地理位置等无关权限。
5. **能力协商**：`acquire` 返回值增加 `capabilities`/协议版本；旧版 DSH Desktop 无该字段时插件继续使用第 2 节的兼容桥，不影响到已发布版本。

在 DSH Desktop 尚未提供上述能力前，当前插件兼容桥已经是可实际落盘/上传的实现，但不是 Chromium 原生下载管理器：

- 无 OS 下载栏、暂停/恢复/断点续传；保存在保存对话框中逐个确认，进度/结果通过 DSH toast 展示；
- 原生对话框依赖本机系统命令（Windows PowerShell/WinForms、macOS osascript、Linux zenity/kdialog）；命令不可用时下载回落到 `~/Downloads` 唯一文件名，上传则报错提示；
- 不覆盖不经过链接点击的下载（如 `window.open` 直接附件、`fetch` 后自行处理、`showSaveFilePicker`），这类路径仍需 DSH Desktop 可信租约；
- 上传的 File 仍在 guest 页面内存中组装（见 2.1），下载为流式落盘（见 2.2）。

## 4. Windows Desktop 手动验收清单

### 4.1 准备

1. 构建并检查（开发机）：
   ```powershell
   npm install --registry=https://registry.npmjs.org/
   npm run typecheck
   npm test
   npm run build
   ```
   将包含本次改动的插件安装到 Windows 本地 DSH desktop profile（开发期可用 `npm pack` 产物或 `dsh plugin --profile desktop add link:<仓库绝对路径>`）。
2. **完全退出并重启 DSH Desktop**（本次新增了宿主进程路由 `/remote-bridge/*`，宿主改动必须重启才生效）。
3. 启动远端（WSL 或 SSH）连接，确保远端 profile 安装了 `dsh-better-sidebar`，打开远端工作区的浮层标签页。

### 4.2 上传验收

1. 在本机准备包含中文、空格与二进制内容的文件（例：`测试 文件.bin`）：
   ```powershell
   $root = Join-Path $env:USERPROFILE 'Desktop\drw-test'
   New-Item -ItemType Directory -Force $root | Out-Null
   [IO.File]::WriteAllBytes((Join-Path $root '测试 文件.bin'), (1..(2MB) | ForEach-Object { [byte]($_ % 251) }))
   ```
2. 在远端页面 better-sidebar 文件树工具栏点「上传文件」：
   - 预期弹出 Windows 原生文件选择框；取消选择：不报错、不出现上传进度、远端无文件。
   - 重新点击并选中 `测试 文件.bin`：出现 better-sidebar 上传进度/成功提示；在远端工作区对应目录出现该文件；对比哈希一致：
     - WSL：`wsl -d <distro> -- sha256sum '<远端工作区路径>/测试 文件.bin'`
     - SSH：`ssh <user>@<host> "sha256sum '<远端工作区路径>/测试 文件.bin'"`
     - 本机：`Get-FileHash -Algorithm SHA256 (Join-Path $root '测试 文件.bin')`
   - 远端文件大小、字节与 `/sidebar/upload` 实际写入一致（better-sidebar 进度完成且工作区文件存在可证明 POST 成功）。
3. 目录上传：准备嵌套目录 `upload-dir/sub/嵌套 文件.txt`，点「上传文件夹」：
   - 弹出原生文件夹选择框；取消不报错。
   - 选中后远端工作区出现 `upload-dir/sub/嵌套 文件.txt`（目录树与相对路径保持），内容哈希一致。
4. 文件树右键「上传到此处」同样验证一次。

### 4.3 下载验收

1. 单文件右键下载 `测试 文件.bin`：
   - 弹出系统保存对话框，默认文件名应为 `测试 文件.bin`；选一个本机目录保存。
   - 完成后 DSH 出现「已保存到 `<路径>`」提示；本机文件存在，大小/哈希与远端一致。
   - 再次下载并在保存框点「取消」：出现「已取消下载」提示且不出现「已保存」成功提示，本机无文件/无 `.drw-part-*` 临时文件残留在目标目录。
2. 二进制/大文件预览下载：打开一个二进制文件预览（非文本），点击「下载」入口，重复保存/取消检查。
3. Zip and download：选择多个文件或一个目录，右键「Zip and download」：
   - 保存对话框默认名为生成的 `.zip` 名；保存后本机得到 `*.zip`，可正常解压且解压内容/哈希与远端一致；
   - 取消保存框后远端任务未被消耗且没有本机文件/成功提示。
4. 大文件/内存：
   - 在远端工作区生成 200–300MB 文件（WSL：`dd if=/dev/urandom of=<workspace>/large.bin bs=1M count=256 status=progress`；SSH 同理）。
   - 下载并在保存框选择本机路径；下载期间观察任务管理器：DSH 进程内存应随块大小小幅波动而非增加约等于文件大小的数百 MB；完成后对比大小/SHA256 一致。
5. 文件名覆盖：测试含中文、空格、括号、`#` 等字符的文件名，保存框建议名与最终落盘文件名正确。

### 4.4 隔离与回归

1. 用 DSH 自带的 Sidebar Browser（非 Remote Workspace）打开外部网页，点击普通 `<a download>`/附件链接：仍不能下载、不弹保存框；页面 `<input type=file>` 仍不可用（无文件选择器）；摄像头/麦克风/通知仍被拒绝。说明本次改动没有放宽普通外部 guest 的隔离。
2. 本地 DSH 的 better-sidebar 上传/下载正常；Remote Workspace 本地标签切换、外链新标签打开、窗口拖动/双击最大化、Windows 原生侧边栏收起/展开按钮均正常。

### 4.5 自动化测试说明

- `npm test` 包含：
  - `test/local-pick.test.mjs`：MIME 映射、分块读取与过期会话、目录相对路径（文件夹上传）。
  - `test/local-download.test.mjs`：保存对话框取消/选中、分块流式写盘与覆盖、abort 清理、多 MB 分块写入、路由 begin/append/finish 全链路。
  - `test/guest-bridge.test.mjs`：在 `vm` 中模拟 guest DOM/fetch 流，验证下载请求先请求保存槽、取消后不启动 fetch、分块 reconstruct 字节一致、普通链接不拦截、Windows 上传桥 `File`/`webkitRelativePath`/`change` 行为。
- 这些测试使用注入的假对话框，不能证明 Windows 原生对话框和真实 Electron 下载/上传 UI；真实文件对话框、远端落盘、/sidebar/upload 与 DSH 侧边栏隔离仍需按 4.2–4.4 在 Windows Desktop 手动验收。
