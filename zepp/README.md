# WatchReader for Zepp OS

离线 TXT 阅读器。启动进入书库，点书名打开正文。阅读页顶部可以返回「书库」或打开「目录」，左滑也可打开目录。使用屏幕底部的箭头或上下滑动翻页，带旋转表冠的机型还可转动表冠翻页。每本书单独保存阅读进度。

0.1.31（版本代码 32）沿用 Zepp OS 1.0 的 JS 接口。原有 37 个设备编号与 Zeus 设备库中标为 Zepp OS 6.0 的 40 个编号合并打包。部分机型在[官方设备表](https://docs.zepp.com/docs/reference/related-resources/device-list/)中的系统版本标注与本机 Zeus 不同，具体编号见 [app.json](app.json)。下表是打包范围，尚未逐台真机验证。系统版本相同的其他机型不一定能安装。

| 屏幕 | Amazfit 机型 |
| --- | --- |
| 圆屏 480 × 480 | GTR 3 Pro、Cheetah Pro、Balance、Balance 2、Balance 2 XT、Balance Ultra、Balance 3、Balance 3 Ti、Cheetah 2 Ultra、T-Rex 3、T-Rex 3 Pro 48 mm、T-Rex Ultra 2 |
| 圆屏 466 × 466 | GTR 4（含限量版）、T-Rex 3 Pro 44 mm、Active 3 Premium、Cheetah 2 Pro、T-Rex Dual Solar |
| 圆屏 454 × 454 | GTR 3、T-Rex 2、T-Rex Ultra、Cheetah 圆屏版 |
| 圆屏 416 × 416 | GTR Mini（仅 251）、Falcon |
| 圆屏 360 × 360 | Active Edge |
| 方屏 432 × 514 | Bip Max |
| 方屏 390 × 450 | GTS 3、GTS 4、Cheetah 方屏版、Active |
| 方屏 336 × 384 | GTS 4 Mini |
| 方屏 320 × 380 | Bip 5 Unity 系列（8782081、8782088、8782089） |

圆屏按每行到屏幕边缘的距离排版，每页 7 行正文，书库和目录每页 4 项。方屏使用等宽正文区，每页 9 行，书库和目录每页 5 项。GTR Mini 的 250 编号在本次 Zeus 构建中没有生成对应条目。普通 Bip 5 也未纳入本包。

## 下载与预览

[通用开发包 0.1.31](https://raw.githubusercontent.com/beitianstu/WatchReader/zepp-os/downloads/WatchReader-0.1.31.zab) 包含手表端、手机伴生服务和设置页。自装请下载[预览源码包](https://raw.githubusercontent.com/beitianstu/WatchReader/zepp-os/downloads/WatchReader-Zepp-0.1.31-Source.zip)，参考[扫码安装说明](https://github.com/beitianstu/WatchReader/blob/zepp-os/downloads/Zepp-Install-0.1.31.txt)。ZAB 不能像 Android APK 一样点开安装。

如需用手机 Zepp App 的开发者模式扫码预览，请检出本仓库的 `zepp-os` 分支，安装 Node.js 24 和 [Zeus CLI](https://docs.zepp.com/docs/guides/quick-start/cli/)，在 `zepp/` 目录运行以下命令。

```powershell
npm test
npm run build
zeus login
npm run preview
```

构建产物在 `dist/`。用绑定手表的手机扫描预览码。模拟器中打开对应机型后可运行 `npm run dev`。若开发平台要求验证应用归属，请在 `app.json` 填入自己的应用 ID 后重新构建。

## 从 Reader Next 传书

1. 保持手机 Zepp App 和手表的蓝牙连接。手表打开「书库 → 接收 → 扫码配对」。
2. 在手机 Reader Next 打开「导入 → 传书到 Zepp」，扫描手表上的配对码，也可以手动输入。首次配对后，可直接选书。
3. 在手机上选择本地 TXT 并保持传书页打开。手表返回接收页，点「开始接收」。传完后从书库打开书籍即可离线阅读。

手表最多保存 8 本接收的书，单本正文按 UTF-8 计算最多 4 MiB。归档的书仍占用书位。在书库点选已导入的书可阅读、归档或删除。要恢复归档书，进入「归档」选书并点「移回书库」。

表冠同向累计旋转 180° 翻页，每次事件最多翻一页。返回书库或正常退出时保存已导入书的阅读进度。手表突然重启可能丢失尚未保存的进度。

## 打包时加入书籍

替换 `assets/raw/book.txt` 可以换掉默认书。要加入其他书，在工程下创建 `books/`，把 TXT 放进去，再运行 `npm run build`。新增书籍以文件名为书名，每本最多 128 KiB，支持 UTF-8 BOM 和 CRLF 换行。构建脚本将正文编译进页面。独占一行的「第一章」「Chapter 1」「序章」等标题会加入目录。
