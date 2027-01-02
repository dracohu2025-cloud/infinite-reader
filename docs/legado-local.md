# 本地版联动阅读 3.0 · Local Legado integration

仅桌面 Chrome / Edge 的本地版（`VITE_BACKEND=local`）可用，默认关闭。云端、分享页及 DSH 内嵌页不提供此入口。关闭联动会停止后续同步，已导入的 TXT 仍可离线阅读。

## 安装及更新

1. 在已安装依赖的 `web` 目录中启动本地版。例如使用 PowerShell 运行以下命令。

   ```powershell
   $env:VITE_BACKEND = 'local'
   npm.cmd run dev -- --host 127.0.0.1 --port 5173 --strictPort
   ```

2. 打开[本地书架](http://127.0.0.1:5173/shelf)，点击「扩展」→「联动阅读 3.0」。从[独立扩展的发布页](https://github.com/LilyBlack0321/infinite-reader-legado/releases/latest)下载 Assets 中带版本号的 `infinite-reader-legado-x.x.x.zip`，解压到固定目录。扩展由社区单独维护，安装前请核对来源和请求的权限。
3. 打开 `edge://extensions/` 或 `chrome://extensions/`，启用开发者模式，加载包含 `manifest.json` 的解压目录。更新时覆盖同一目录，点「重新加载」后刷新书架。不要卸载重装，否则可能丢失扩展配置。
4. 点击工具栏的扩展图标，在扩展内选择当前书架地址、配置服务并授权。扩展一次只允许一个地址。若使用 `http://localhost:5173/shelf`，请同时在扩展里选择 localhost。两种地址的本地书库彼此隔离。不要在授权端口运行不可信的本地网页。
5. 从扩展内复制 ID，在阅读器点「已安装，连接扩展」，粘贴并检查连接。只有验证协议成功才保存 ID。连接状态表示扩展已经配置，实际读取时才确认手机或网盘是否在线。账号和应用密码只填在扩展中。

## 导入、关联与接读

- 在同一可信局域网开启阅读 3.0 的 Web 服务，点击「读取手机书架」，选择手机上的本地 TXT。按手机的标题显示设置勾选「手机阅读时隐藏章节标题」，点击「导入并接读」。导入使用手机的分章和正文，不要求开通网盘。
- 若已手动导入 TXT，在「本机书架」选择这本书，选手机书目核对完整目录，或仅填与 WebDAV 一致的书名和作者。仅 WebDAV 时无法检查整本目录，手动 TXT 按两字符缩进换算。自定义排版、分章或版本差异可能造成偏移，建议先核对文字，差异较大时改用手机导入。
- 从「手机书架与同步」或已关联 TXT 左上角的「接读」核对两端文字。「接读远端位置」更新本地，「写回本机位置」更新远端。可在扩展里关闭写回。解除关联保留两端进度。
- 每本书的自动同步默认关闭。开启并保存后，打开书籍或切回阅读标签页时检查，阅读中每五分钟、返回书架或隐藏页面时仅同步变化。手机优先，预读无法连接时才改用已配置的 WebDAV，写入失败不会换目标重试。
- 自动同步先比章节序号，同章再比章内位置。远端领先时，阅读页会询问是否接读。选择「留在本机位置」后，本次阅读不会重复提示同一位置。本机领先或远端没有进度时，如允许写入，会自动写回。位置相同则不写入。时间戳不决定先后，需要回退时请手动核对进度。章节或位置不匹配会暂停本次操作。
- 直接结束浏览器进程可能中断请求。部分阅读分支无法写回章内位置。网盘兼容写回允许没有强 ETag 的服务，写入前后会核对位置，但无法防止两次请求间的并发覆盖，也可能重新创建已删除的进度文件。请避免多设备同时写入。

## English

Available only in the desktop local build of Infinite Reader, off by default. Use the PowerShell example above in `web` after installing dependencies. Open [the local shelf](http://127.0.0.1:5173/shelf), then **Extensions → Link Legado**.

1. Download the versioned ZIP under Assets on the [companion release page](https://github.com/LilyBlack0321/infinite-reader-legado/releases/latest). Review the third-party extension and requested permissions. Extract to a permanent folder. Enable Developer mode at `edge://extensions/` or `chrome://extensions/` and load the folder containing `manifest.json`. For updates, replace the files in place, reload the extension and refresh the shelf.
2. Set up the phone or WebDAV in the extension only. Match the shelf address. The extension permits one origin at a time, and localhost and 127.0.0.1 have separate libraries. Only serve trusted software on that port. Paste the extension ID in the reader to pair. This checks the extension, not network availability.
3. Enable the phone web service on a trusted LAN to import a local TXT using the phone’s chapters. Match heading visibility. For an existing TXT, select it in the local shelf dropdown. Select a phone book to compare chapters, or enter the exact title and author for WebDAV alone. WebDAV cannot check the full book. Different editions, chapter splits or indentation can cause offsets. Check the excerpts before writing.
4. Use **Resume** or **Phone shelf and sync** to compare positions, pull or write. Disable writes in the extension for read-only access. Unlinking preserves both positions. Disabling the integration keeps imported books.
5. Optional per-book automatic sync checks on open or return to the tab and syncs changes every five minutes, on return to shelf or when hidden. WebDAV can take over when a phone read cannot connect. Failed writes stay on the original service.
6. Sync compares chapters, then offsets within a chapter. If the remote position is ahead, the reader asks before moving. Choose **Stay here** to dismiss that position for this session. If the local position is ahead or remote progress is missing, the reader writes automatically when permitted. Equal positions need no write. Timestamps do not determine order. Use manual comparison to rewind. Incompatible chapters or offsets stop the operation.
7. Shutdown can interrupt pending work. WebDAV compatibility mode can recreate deleted files and cannot prevent concurrent writes without a strong ETag. Avoid simultaneous edits.
