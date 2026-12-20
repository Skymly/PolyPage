# PolyPage Gateway（本地 Native Messaging Host）

2.0 支柱 A 的本地网关：C#/.NET 10 控制台程序，作为浏览器 Native Messaging
Host 运行，把扩展的翻译请求路由到本地或远程后端（Ollama、企业内网 HTTP 服务
等）。**网关是可选依赖**——未安装网关时，扩展功能与 1.0 完全等价。

## 架构

```text
扩展 Background (MV3 SW)  ──Native Messaging(stdio, 长度前缀 JSON)──▶  PolyPage Gateway
     native-host Provider        JSON-RPC 2.0                          后端路由
                                                                          ├─ OllamaBackend (localhost:11434/v1)
                                                                          ├─ HttpBackend   (通用 JSON 转发)
                                                                          └─ WhisperBackend (HTTP 或 whisper.cpp CLI)
```

- 传输层：Native Messaging 标准帧（32 位小端长度前缀 + UTF-8 JSON，单条 ≤ 1MB）。
- 应用层：JSON-RPC 2.0，方法见下表。
- 凭据只存在网关本机（`gateway.json`，敏感字段 Windows DPAPI 加密），浏览器侧零接触。

## JSON-RPC 方法

| 方法 | 说明 |
|---|---|
| `ping` | 探活，返回 `{ protocol, name, version }` |
| `capabilities` | 后端列表，以及所选 `backend` 的文本/流式/视觉/ASR 标志和批量上限、`maxBinaryBytes` |
| `translate` | 批量翻译 `{ texts[], source, target, backend? }` → `{ translations[], backend }` |
| `translate.stream` | 单条流式 `{ text, source, target, backend? }`；逐块 `translate.delta` 通知 + 最终 `{ translation }` |
| `binary.chunk` | 分块上传二进制 `{ transferId, index, total, mime, data(base64), sha256? }`；齐块后可选校验 sha256 |
| `binary.release` | 放弃上传时发送 `{ transferId }` 通知；旧版网关可忽略。成功或取消后释放，失败的上传在 2 分钟内可用原 ID 重试；满 16 个传输时优先回收最早失败的空闲上传。 |
| `translate.image` | 视觉翻译：小图可内联 `dataUrl`，大图先 `binary.chunk` 再传 `transferId` → `{ segments[], backend }` |
| `transcribe` | 转写，**必须**先 `binary.chunk` 再传 `{ transferId, languageHint?, source?, target?, backend? }`；拒绝内联音频 |
| `cancel` | 按请求 id 取消 |
| `backends.list` | 后端元数据 |
| `health` | Ollama 探测 `/api/tags`，可达时 `ok:true`；HTTP 与 Whisper 仅检查配置，`ok:false` 并在 `detail` 中区分地址无效和未探测。 |

协议 v2 每帧为一条 JSON-RPC 2.0 消息，UTF-8 载荷最多 1,048,576 字节，另加 4 字节长度前缀。批量翻译用 `translate` 的 `texts` 参数；不支持 JSON-RPC 批请求数组。扩展使用正整数 ID 关联响应和取消；省略 `id` 的通知无应答，显式 `id:null` 有应答。JSON 解析错误为 `-32700`，请求结构或版本错误为 `-32600`。

错误码沿用扩展 ErrorKind 语义：`-32001` network / `-32002` timeout /
`-32003` auth / `-32004` rate_limit / `-32005` server / `-32006`
invalid_response / `-32007` config / `-32008` aborted。

自定义 `--host-name` 保留普通主机的既有清单路径。名称为 `gateway` 或以 `.firefox` 结尾时，Chromium 清单改用 `chromium@<名称>.json`，避免与配置或其他主机的 Firefox 清单重名。重装时只继承归属匹配的旧来源；路径已被其他主机占用时会停止安装并提示检查。旧注册项在重装前继续指向原文件。

## 构建与发布

用 .NET 10 SDK 构建并运行测试。根据 [微软支持周期](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core)
（2026-12-20 核对），.NET 10 LTS 支持至 2028-11-14。自包含发布固定使用
`10.0.16`；发布前按最新服务补丁同步更新项目中的 `RuntimeFrameworkVersion`
和 `ProtectedData` 并重跑 `npm run test:contract`。系统共享运行时升级不会替换已发布文件。

```powershell
dotnet build native-host/PolyPage.slnx            # 开发构建
dotnet test  native-host/PolyPage.slnx            # 协议契约测试（帧编解码/路由/后端）
dotnet publish native-host/PolyPage.Gateway -c Release -r win-x64
# 产物：native-host/PolyPage.Gateway/bin/Release/net10.0/win-x64/publish/PolyPage.Gateway.exe
#（PublishSingleFile + SelfContained，单文件 x64）
```

## 安装（Windows，无需管理员）

```powershell
# 开发态：先加载扩展拿到扩展 ID（chrome://extensions），再写入 allowed_origins
.\PolyPage.Gateway.exe --install --allow "chrome-extension://<扩展ID>/"

# 查询安装状态
.\PolyPage.Gateway.exe --status

# 卸载（移除注册表项、网关 exe、manifest；默认 host 同时删除 gateway.json，保留日志）
.\PolyPage.Gateway.exe --uninstall
```

安装器职责：

1. 复制网关到 `%LocalAppData%\PolyPage\PolyPage.Gateway.exe`；
2. 生成 host manifest（`%LocalAppData%\PolyPage\com.skymly.polypage.gateway.json`）；
3. 写入 HKCU 注册表（Chrome + Edge 的 `NativeMessagingHosts`）。

重复执行 `--install --allow ...` 会**替换**（不是追加）`allowed_origins`。origin 必须是 `chrome-extension://<id>/`。

## 配置（`%LocalAppData%\PolyPage\gateway.json`）

首次运行自动生成。示例：

```json
{
  "defaultBackend": "ollama",
  "ollama": [
    {
      "id": "ollama",
      "name": "Ollama (local)",
      "baseUrl": "http://localhost:11434",
      "model": "qwen2.5:7b",
      "apiKey": "",
      "timeoutMs": 180000
    }
  ],
  "http": [
    {
      "id": "corp-http",
      "name": "企业内网翻译服务",
      "url": "http://intranet.example.com/api/translate",
      "method": "POST",
      "bodyTemplate": "{ \"q\": {{texts}}, \"from\": \"{{sourceLanguage}}\", \"to\": \"{{targetLanguage}}\" }",
      "responsePath": "data.translations",
      "apiKey": "（保存后自动 DPAPI 加密为 $enc: 前缀）",
      "headers": {},
      "timeoutMs": 60000
    }
  ]
}
```

- `ollama[].model` 留空时自动取 `/api/tags` 的第一个模型。
- HTTP backend 的 `method=GET` 不发送 Body，会把每条原文编码为重复的 `q` 查询参数
  （单条请求额外带 `text`），并带上 `source` / `target`；保留 URL 中已有查询参数。
  认证仍放在 Header，避免把密钥放入 URL。
- Whisper 后端只负责转写。扩展必须另配置一个文本翻译 Provider 作为回退，
  才会把转写 cue 翻译后显示；扩展会在上传音频前检查这一条件。
- `apiKey` 等敏感字段在网关写回配置时自动 DPAPI 加密（CurrentUser 作用域）。
- 普通启动只读取已有配置，不会静默改写手工文件。手工填入明文凭据后，显式运行
  `.\PolyPage.Gateway.exe --protect-config` 才会原子地加密现有敏感字段；该命令保留
  未知 JSON 字段，失败时保留原文件。`POLYPAGE_GATEWAY_CONFIG` 可用于指定待保护的文件。
- 环境变量 `POLYPAGE_GATEWAY_CONFIG` 可覆盖配置文件路径（测试用）。

扩展侧 Provider 配置：类型选 `native-host`，`hostName` 默认
`com.skymly.polypage.gateway`，`backend` 填后端 id（如 `ollama` 或
`corp-http`，留空用 `defaultBackend`），并可指定网关不可用时的回退 Provider。

## 日志

`%LocalAppData%\PolyPage\logs\gateway-yyyyMMdd.log`，滚动保留 7 天。
测试进程须同时指定独立的 `POLYPAGE_GATEWAY_CONFIG` 文件和 `POLYPAGE_GATEWAY_LOG_DIR` 目录。日志启动时会清理目录内过期的 `gateway-*.log`。

## 契约测试

- `PolyPage.Gateway.Tests`：帧编解码（含 1MB 边界）、JSON-RPC 路由、批量上限、
  错误码映射、流式通知、HttpBackend 报文构造/解析（对内置 HttpListener 桩）。
- `scripts/gateway-contract-test.mjs`：启动真实发布的网关进程，经真实 stdio
  帧跑完整协议（Node 仿真扩展侧）。
- `scripts/gateway-ollama-check.mjs`：经网关调用真实本地 Ollama 模型联调。

## 已知限制

1. 安装器目前仅 Windows（注册表模型为 Windows 特有；Linux/macOS 清单路径不同，
   按 2.0 非目标延后）。
2. 网关→扩展方向单帧 1MB 上限：超大批量必须由扩展侧按 `maxBatchChars`
   预切分（网关会返回 `-32007` 提示，不做二次拆分）。
3. qwen3 等带思考模式的模型流式输出可能包含 `</think>` 片段（模型行为，
   可选用 `/no_think` 类提示或不带思考的模型规避）。
