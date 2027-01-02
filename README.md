# WatchReader for Zepp OS

本分支提供华米手表的离线 TXT 阅读器。手机扫码配对并传书后，可以在手表上翻页、按目录跳章、续读和归档。

**[安装与传书教程](downloads/Zepp-Install-0.1.31.txt)**　[预览源码包](https://raw.githubusercontent.com/beitianstu/WatchReader/zepp-os/downloads/WatchReader-Zepp-0.1.31-Source.zip)　[通用 ZAB](https://raw.githubusercontent.com/beitianstu/WatchReader/zepp-os/downloads/WatchReader-0.1.31.zab)　[校验文件](downloads/SHA256SUMS)

0.1.31 包含 77 个设备编号，覆盖 9 种分辨率，新增 Zeus 设备库中标为 Zepp OS 6.0 的机型。请先看[机型列表](zepp/README.md)。自装请用预览源码包生成二维码，再用手机 Zepp App 的开发者模式扫码。ZAB 供开发者使用，不能直接点开安装。

传书由手机 Zepp App 转发到手表。可以从以下两处发送 TXT。

- 手机端使用 [Reader Next](https://github.com/beitianstu/ReaderNext/releases/latest) 主程序，无需番茄插件。
- 电脑端使用 [Windows 传书助手](zepp-desktop/README.md)。电脑和手机连到同一局域网后，把助手生成的地址填入手机 Zepp App 的 WatchReader 设置。

使用 Android 手表的读者请查看 [main 分支的安装与构建说明](https://github.com/beitianstu/WatchReader/tree/main)。
