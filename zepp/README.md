# WatchReader for Zepp OS 1.0

面向 Amazfit GTR 3 Pro（A2039，480 × 480 圆屏）的离线阅读器。启动进入书库，点书名打开正文。阅读页顶部可以返回「书库」或打开「目录」，左滑也可打开目录。用屏幕底部的箭头、上下滑动或表冠翻页。每本书单独保存阅读进度。

## 下载与预览

[下载 GTR 3 Pro 开发包 0.1.29](https://raw.githubusercontent.com/beitianstu/WatchReader/zepp-os/downloads/WatchReader-0.1.29.zab)（版本代码 30）。此包包含手表应用及手机伴生服务。不要把 ZAB 当作 Android APK 安装。

如需用手机 Zepp App 的开发者模式扫码预览，请检出本仓库的 `zepp-os` 分支，安装 Node.js 24 和 [Zeus CLI](https://docs.zepp.com/docs/guides/quick-start/cli/)，在 `zepp/` 目录运行以下命令。

```powershell
npm test
npm run build
zeus login
npm run preview
```

构建产物在 `dist/`。用绑定手表的手机扫描预览码，手机需能访问本机的预览服务。模拟器中打开 GTR 3 Pro 后可运行 `npm run dev`。若开发平台要求验证应用归属，请在 `app.json` 填入自己的应用 ID 后重新构建。

## 从 Reader Next 传书

1. 保持手机 Zepp App 和手表的蓝牙连接。手表打开「书库 → 接收 → 扫码配对」。
2. 在手机 Reader Next 打开「导入 → 传书到 Zepp」，扫描手表上的配对码，也可以手动输入。首次配对后，可直接选书。
3. 在手机上选择本地 TXT 并保持传书页打开。手表返回接收页，点「开始接收」。传完后从书库打开书籍即可离线阅读。

手表最多保存 8 本接收的书，单本正文按 UTF-8 计算最多 4 MiB。归档的书仍占用书位。在书库点选已导入的书可阅读、归档或删除。要恢复归档书，进入「归档」选书并点「移回书库」。

表冠同向累计旋转 180° 翻页，每次事件最多翻一页。返回书库或正常退出时保存已导入书的阅读进度。手表突然重启可能丢失尚未保存的进度。

## 打包时加入书籍

替换 `assets/raw/book.txt` 可以换掉默认书。要加入其他书，在工程下创建 `books/`，把 TXT 放进去，再运行 `npm run build`。新增书籍以文件名为书名，每本最多 128 KiB，支持 UTF-8 BOM 和 CRLF 换行。构建脚本将正文编译进页面。独占一行的「第一章」「Chapter 1」「序章」等标题会加入目录。
