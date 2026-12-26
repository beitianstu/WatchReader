# WatchReader 传书助手（Windows）

1. 电脑和手机连到同一个局域网。解压整个 ZIP，再打开 `WatchReaderSender.exe`，确认选中的网卡与手机在同一网络。
2. 点「选择 TXT…」。读取成功后程序会自动生成地址，再点「复制地址」。每次换书或重新生成后，需在手机上粘贴新地址。
3. 在手机 **Zepp App → 设备 → WatchReader → 设置 → 粘贴传书地址** 填入整条地址。旧版设置可能写着「从 Reader Next 传书」，用的也是同一个输入框。电脑和手机的剪贴板不共享，可用自己的跨设备剪贴板、聊天收藏或手工输入把地址带到手机。
4. 保持电脑端开着，手表打开 **WatchReader → 书库 → 接收**。电脑版显示「手表确认已保存」后即可关闭。

支持普通 TXT（UTF-8、带 BOM 的 UTF-16、GBK/GB18030），单本以转换后的 UTF-8 正文计最多 4 MiB。首选带默认网关的无线网卡；手机也可以用 Wi-Fi 访问通过网线接在同一路由器上的电脑。如果手机连不上，先核对网卡和 Wi-Fi，留意访客 Wi-Fi 的设备隔离和 Windows 防火墙。需要时仅在可信的专用网络允许程序入站。传书服务只在选择文件后打开；空闲 10 分钟、停止传书或关闭窗口会关闭地址，成功后地址也会失效。传输只走局域网，程序不保存书籍副本。

便携版内置 .NET 运行时，面向 Windows x64，保留解压后的所有文件即可运行。开发构建与兼容性回归（需要 .NET 8 SDK、Node.js 和相邻的 `zepp` 源码）：

```powershell
dotnet publish .\WatchReaderSender.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:EnableCompressionInSingleFile=true
dotnet build .\test\Probe.csproj -c Release
node --test .\test\transfer.test.mjs
```

可设 `ZEPP_DESKTOP_TEST_BIND` 为电脑实际的局域网 IPv4 来运行同一组测试。测试调用 Zepp 原有转发与导入代码，经本机发起真实 HTTP 请求，文件存储由测试模拟；不覆盖实体手机 Zepp 的网络权限、蓝牙或手表文件系统。
