# ChatBox 配置 / 安装 / 更新机制设计(安装版单形态)

> 参照"配置跟随用户"的设计理念落地。ChatBox 只做**安装版**,不做便携模式——形态唯一,安装/更新/数据链路都因此更简单。
> 核心差异点:ChatBox 最重的"本机资产"不是应用标识,而是**各站点的登录态**(Cookie / localStorage,存于 Electron 分区目录)。它天然与操作系统加密绑定(Windows DPAPI / macOS Keychain),**不可漫游、不应漫游**——这让"逻辑同步、环境隔离"的边界比一般软件更清晰。

## 一、配置文件机制与远程同步

### 1. 数据存放:唯一形态,永不丢失

- 数据固定在系统标准用户目录:`%APPDATA%\ChatBox`(Win)/ `~/Library/Application Support/ChatBox`(macOS)/ `~/.config/ChatBox`(Linux)。现状即如此,保留。
- 程序目录与数据目录彻底分离:升级、换安装路径、卸载重装都不触碰 userData。安装器只动程序目录(Windows 为 Inno Setup 用户级安装,见二)。
- 已有 ChatAI→ChatBox 目录迁移逻辑保留,作为历史包袱的一次性处理。
- "设置→关于"明示数据目录路径,一键打开——杜绝"配置存哪了"的困惑。
- 浏览器导入用的 Native Messaging host 注册写本机 HKCU(Windows)或浏览器 `NativeMessagingHosts` 目录(macOS/Linux),属于程序与浏览器的本机接线,与"配置漫游"无关。

### 2. 通用规则 vs 本机差异:三层数据模型

把现在混在一起的 config.json / sites.json 拆成三层:

| 层 | 文件 | 内容 | 是否漫游 |
|---|---|---|---|
| 通用偏好 | `profile.json` | 快捷键(切换面板/唤起/各站点 `siteHotkeys`)、主题(`theme`/`webTheme`)、标题栏模式(`titlebarMode`)、指示条颜色(`accentColor`)、透明触控区(`webDragStrip`/`webDragStripHeight`)、自启开关(`autoLaunch`)、代理模式(`proxyMode`: `system`/`direct`/`custom` 及 `proxyType`/`proxyHost`/`proxyPort`/`proxyUser`/`proxyPassEnc`/`proxyRules`)、`revision`/`updatedAt` | ✅ WebDAV 同步 |
| 站点名册 | `sites.json` | `id`/`name`/`url`/`domains`/`color`/`letter`/`icon`/`enabled`/`inSidebar`/`openInApp` | ✅ 同步(图标支持 URL/dataURL,随名册走) |
| 本机环境 | `local.json` + `Partitions/` | `defaultAppId`(默认 APP,无"主页"概念)、启动模式(`startupMode`/`startupSiteId`)、`lastActive`、`windowBounds`、侧边栏状态与快捷键(`sidebarHidden`/`sidebarHotkey`/`sidebarWidth`/`sidebarResizable`/`sidebarEdgeWidth`)、`cornerButton`、`logoDoubleClick`、`siteZoom`、`userAgent`、WebDAV 凭据与同步状态(`sync`)、**全部登录态分区** | ❌ 永不上传 |

- 站点名册同步的是"定义",不是"会话":另一台机器拉到名册后,图标/快捷键/排序立即一致,登录态各自本地解决(导入或登录一次)。
- 冲突策略:文件级 `revision`(单调递增)+ `updatedAt`。拉取时若远端 revision 更新→整体覆盖通用层;若本地也改过(脏标记)→"后写优先 + 冲突副本 `profile.conflict-<时间>.json` 落盘",不弹窗打断。
- 快捷键注册失败(被占用)只影响本机生效,不改写名册——环境差异不回污染通用配置。
- 窗口尺寸/位置、lastActive 这类"这台机器的肌肉记忆"留在 local.json,不同分辨率的多机互不干扰。

### 3. WebDAV 云同步(坚果云 / NAS / 任意标准 WebDAV)

- 设置页新增「云同步」区块:服务器地址 + 账号 + 应用密码 + 远端目录(默认 `/ChatBox/`)。凭据用 `safeStorage`(OS 加密)存 `local.json`,**绝不上云**。
- 传输物仅 `profile.json` + `sites.json`,合计通常 <200KB;PUT 前本地做 schema 校验,坏文件不上传。
- 触发:当「启用同步」与「自动同步」(`autoSync`)均开启时,启动后约 3s 拉取一次、每 30 分钟轮询拉取一次,修改通用层或站点名册后防抖 30s 推送;拉取直接对 `profile.json` / `sites.json` 发起 `GET`(未启用 `HEAD`/`ETag` 预检),按 `revision` 与 `updatedAt` 决定覆盖或落盘冲突副本。未开启自动同步时,通过设置页「从云端拉取」/「上传到云端」按钮手动触发。
- **防"洗凭据"死锁**:ChatBox 的登录态本来就不在同步范围内,天然免疫;额外保护是拉取永不触碰 `local.json` 与 `Partitions/`,即使远端被塞了同名文件也直接忽略。WebDAV 自身凭据同样只读本机。
- 失败降级:网络不通/401 时静默转离线,状态显示"同步暂停",绝不影响主功能。

## 二、安装机制:免打扰、零提权、干净生命周期

### 1. 全程无 UAC

- Windows 正式安装包由 Inno Setup(`installer/chatbox.iss`)构建,配置 `PrivilegesRequired=lowest` 与 `DefaultDirName={localappdata}\Programs\ChatBox`,全程无 UAC 提权(`package.json` 的 `dist:win` 中间产物亦设 `perMachine:false` / `allowElevation:false`)。
- 代价明示:用户级安装写不了 HKLM,Native host 只注册 HKCU(现状即如此),Chrome/Edge 均支持,无功能损失。

### 2. 无缝体验

- **自启**:设置页开关 → `app.setLoginItemSettings({ openAtLogin, args:['--hidden'] })`(macOS 用 login item;Linux 写 `~/.config/autostart/*.desktop`)。`--hidden` 启动只建托盘不弹窗,复用现有"关窗即隐藏"逻辑。
- **升级交接**:Windows Inno Setup 安装器在 `PrepareToInstall` 阶段执行 `taskkill /IM ChatBox.exe /F /T` 并等待 800ms 结束旧实例后覆盖文件,`WizardSilent` 静默安装完成时直接拉起新版 `ChatBox.exe`(主进程亦保留 `--quit-for-update` 单实例监听;macOS 由 `updater.js` 替换脚本等待旧进程退出、交换 `.app` 并保留 `--hidden` 参数重启)。
- **卸载透明**:Windows 交互式卸载结束时(`CurUninstallStepChanged`),若检测到 `{userappdata}\ChatBox` 目录会弹出 `MsgBox`(`MB_YESNO`)询问"是否同时删除 ChatBox 的配置与登录数据?",点「是」才删除 `userData`,点「否」或静默卸载均保留。

### 3. 生命周期卫生

- 退出时注销全局快捷键(`will-quit` 调用 `globalShortcut.unregisterAll()`);当前 Inno Setup 卸载脚本(`installer/chatbox.iss`)仅清理安装目录与快捷方式(及按确认删除 `userData`),尚未额外删除 HKCU `NativeMessagingHosts` 与开机自启注册表项。

## 三、更新机制:无感换新、安全防坏(单链路)

### 1. 安装版静默接力

1. 检查更新:GitHub Releases API(已指向 `GOTOgxy/ChatBox`,现状)。
2. 后台下载 `ChatBox-Setup-x.y.z.exe` 到临时目录,校验 SHA256(Release 附 checksums 文件)。
3. 启动 Inno Setup 安装器(`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-` 静默参数)+ 交接流程(二.2),装完自动拉起新版。全程一个"立即更新"按钮,无向导。
4. 下载/校验/安装任一步失败→保留旧版原样可用,提示重试或走兜底通道;不存在"更新到一半坏掉"——替换由安装器原子完成,应用自身不参与自我覆盖。

### 2. 网络容错

- 下载与检查统一走 Electron `net.fetch`(自动跟随系统代理 / PAC),与应用内网页同网络栈——"网页能开,更新就能连"。自定义代理模式下用 `session.resolveProxy` 结果显式挂 agent。
- 断点续传(Range),失败指数退避重试 3 次。
- **兜底通道永远在**:更新失败提示里附"在浏览器中下载"按钮 → `shell.openExternal` 直达 Releases 页(跟随系统默认浏览器,已有该机制);内网极端环境拷包手动双击安装即可。

## 实施状态总览

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 | 三层数据拆分 + 无 UAC 收紧 + 卸载保留配置询问 + 关于页(数据目录) | ✅ 已实现 |
| P1 | 自启开关 + 静默更新接力 + `net.fetch` 断点续传/重试 + checksums 校验 | ✅ 已实现 |
| P2 | WebDAV 云同步(冲突策略/凭据加密/失败降级) | ✅ 已实现 |

## 已落地模块清单

- `src/main/index.js`:已支持 `--hidden` 启动参数、`--quit-for-update` 单实例退出监听、`autoLaunch` 开机自启配置与更新/同步/设置 IPC。
- `src/main/config.js`:已拆分 `profile.json` / `local.json`,维护 `revision` / `updatedAt` 字段,并将窗口尺寸位置、默认 APP、`siteZoom` 等本机状态存入 `local.json`。
- `src/main/sites-store.js`:已独立持久化 `sites.json`(含 `enabled` / `inSidebar` / `openInApp` 等站点名册字段)。
- `src/main/sync.js`:已实现基于 `net.fetch` 的 WebDAV 客户端(`PROPFIND`/`MKCOL`/`GET`/`PUT`),`safeStorage` 加密存储凭据,并在 `autoSync` 开启时执行启动/30 分钟定时拉取与 30s 防抖推送。
- `src/main/updater.js`:已实现基于 `net.fetch` 的更新检查、Range 断点续传、SHA256 校验、Windows Inno Setup `/VERYSILENT` 静默升级与 macOS `.app` 替换脚本。
- `installer/chatbox.iss` 与 `package.json`:已配置用户级无 UAC 安装(`PrivilegesRequired=lowest` / `allowElevation:false`)、升级 `taskkill` 清理、`MsgBox` 卸载数据确认及 CI `checksums.txt` 产物(待补:卸载时清理 HKCU `NativeMessagingHosts` / 自启项,静默升级拉起保留 `--hidden`)。
- `src/renderer/panel/`:设置面板已落地「云同步」标签页、「通用」开机自启开关、「关于」数据目录打开与版本检查更新入口。
