# CSMS Workbench

一个**测试用的 OCPP 服务器（CSMS）**，带图形界面。用来连接真实充电桩，查看充电桩发来的每一条消息，并**自由决定 CSMS 回复什么、主动发送什么**，以便验证充电桩在各种情况下的行为。

- 支持 **OCPP 2.0.1**（2.1 连接按 2.0.1 处理）和 **OCPP 1.6J**（含安全扩展），按 WebSocket 子协议自动识别
- 可以同时连接多台充电桩，每条连接单独控制
- Windows / Linux 单文件运行，无需安装；界面在浏览器中打开，全中文
- 内置 OCPP 手册：消息说明、字段表、枚举含义、测试场景步骤

## 下载与运行

到 [Releases](../../releases) 下载对应系统的压缩包：

| 系统 | 文件 |
|---|---|
| Windows 64 位 | `csms-workbench_windows_amd64.zip` |
| Linux x86_64 | `csms-workbench_linux_amd64.tar.gz` |
| Linux ARM64 | `csms-workbench_linux_arm64.tar.gz` |

**Windows**：解压后双击 `csms-workbench.exe`。会打开一个命令行窗口（关闭它就退出程序），并自动在浏览器中打开管理界面。

- 第一次运行时 Windows 防火墙会询问是否允许网络访问，请勾选**专用网络**并允许，否则充电桩连不进来。
- 程序没有数字签名，SmartScreen 可能提示“已保护你的电脑”，点“更多信息 → 仍要运行”。

**Linux**：

```bash
tar xzf csms-workbench_linux_amd64.tar.gz
./csms-workbench
```

然后在浏览器中打开程序打印出的地址（默认 `http://127.0.0.1:8180/`）。

## 让充电桩连上来

1. 程序默认在 **端口 9000**、本机所有网卡上监听。界面顶部会显示可用的地址，例如 `ws://192.168.1.20:9000/ocpp/<充电桩ID>`。
2. 在充电桩的 CSMS 地址里填写这个地址（`<充电桩ID>` 换成充电桩自己的 ID）。
3. 要修改 IP、端口、TLS（wss）、Basic Auth 密码等，在界面右上角 **设置** 里修改。

地址的路径部分可以随意，程序把路径最后一段当作充电桩 ID。

## 主要功能

| 功能 | 说明 |
|---|---|
| 消息日志 | 所有收发消息按时间显示，点击查看完整 JSON；可导出 TXT / JSON；同时自动保存到 `csms-data/logs/` |
| 回复策略 | 对每种收到的消息设置：自动回复（选预设）/ 手动回复 / 延时回复 / 不回复 / 返回 CallError |
| 待回复 | 设为手动的消息会停下来，由你选择预设或修改内容后发送 CallResult 或 CallError |
| 发送指令 | CSMS 主动发送任意消息（RequestStartTransaction、Reset、GetVariables……），带预设，可延时发送 |
| 连接建立控制 | 自动接受 / 手动确认（自己选择返回的子协议，或返回 401/403/404 等）/ 全部拒绝 |
| 认证 | Basic Auth 密码检查（安全等级 1/2），TLS（自签名证书自动生成），记录客户端证书（安全等级 3） |
| 连接控制 | 发送 Close 帧（自选 code）、直接断开 TCP、发送 Ping、关闭自动 Pong、发送任意原始帧 |
| 预设与模板 | 内置常用回复/请求；可保存自己的预设；支持 `{{now}}`、`{{seq}}`、`{{lastTx}}`、`{{req.字段}}` 等占位符 |
| 手册 | 每条消息的用途、字段、枚举值、测试要点；连接过程、安全等级、CallError、常用配置变量；测试场景步骤 |

## 典型测试（详细步骤见界面中“手册 → 测试场景手册”）

- TransactionEvent `Started` 回复 `Blocked`，观察充电桩是否停止交易（取决于 `TxCtrlr.StopTxOnInvalidId`）
- CSMS 发送 `RequestStartTransaction`，观察充电桩的应答和后续消息
- 回复 `Blocked` 一段时间后，用同一 idToken 再次远程启动是否有效（与 `AuthorizeRemoteStart`、授权缓存有关）
- 开启 Basic Auth 检查，验证错误密码时充电桩的重连行为
- 不回复 / 回复 CallError / 断开连接时充电桩的重发与重连

## 命令行参数

```
csms-workbench [-ui 127.0.0.1:8180] [-data 目录] [-no-browser] [-version]
```

- `-ui`：管理界面地址。默认只允许本机访问；改成 `0.0.0.0:8180` 可以从其他电脑打开界面（注意：界面没有密码）。
- `-data`：配置、日志、证书的保存目录，默认是程序所在目录下的 `csms-data`。

## 充电桩模拟器

压缩包里还有一个 `chargesim`，是简单的充电桩模拟器，没有真实充电桩时可以用来熟悉界面：

```bash
chargesim -url ws://127.0.0.1:9000/ocpp/SIM001 -proto ocpp2.0.1
chargesim -url ws://127.0.0.1:9000/ocpp/SIM16 -proto ocpp1.6
```

它会依次发送 BootNotification、StatusNotification、Authorize、TransactionEvent（或 StartTransaction）等，并对 CSMS 发来的指令回复 Accepted。

## 从源码构建

需要 Go 1.22 以上：

```bash
go build -o csms-workbench .
GOOS=windows GOARCH=amd64 go build -o csms-workbench.exe .
```

界面文件（`web/`）和消息目录（`catalog/`）在编译时打包进程序。

## 说明

- 这是测试工具，不做 OCPP JSON Schema 校验，可以故意发送不合规的消息。
- 手册中的字段说明是为测试整理的摘要，正式依据请以 Open Charge Alliance 发布的 OCPP 规范原文为准。
