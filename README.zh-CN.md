# PolyPage — Web Translator Extension

[English](README.md) | **简体中文** | [繁體中文](README.zh-TW.md) | [日本語](README.ja.md)

[![CI](https://github.com/Skymly/PolyPage/actions/workflows/ci.yml/badge.svg)](https://github.com/Skymly/PolyPage/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/Skymly/PolyPage?label=Release)](https://github.com/Skymly/PolyPage/releases)

支持 Chrome、Edge 与 Firefox 的 Manifest V3 双语网页翻译浏览器扩展（TypeScript + 可选 C#/.NET 本地网关）。

接入你自己的 **LLM / 翻译 API / 本地模型**，在网页、PDF、图片、视频字幕和无字幕音视频上获得翻译：

- 原文 / 译文 / 双语对照 / **段内 inline 对照** 等六种网页显示模式；
- **PDF 双语阅读器**：扩展内阅读器页（本地 pdf.js），逐页文本聚类、按页惰性翻译、
  文档指纹缓存，扫描页可按当前 OCR 引擎识别。启用缓存与输出清洗且所有段落都命中时，重开无需再次请求翻译。关闭输出清洗会跳过缓存和句子 TM。
  阅读器和 PDF 工作线程在本地加载 CMap、标准字体和 `Promise.withResolvers` 兼容实现。`chrome116` 是构建目标，Chromium 清单未声明最低版本。Firefox 包要求 121 或更新版本。
- **图片文字翻译（OCR）**：右键 / 悬停按钮触发；多模态视觉一步翻译，或
  **tesseract-wasm 本地识别后再走文本管线**；Shadow DOM 结果面板；
- **视频字幕翻译**：接管 `<track>` 字幕，自绘双语字幕层；`subtitleSelectors`
  站点规则适配自绘字幕站点（如 YouTube）；
- **无字幕视频 / 音频 ASR**：用户点击后从当前播放位置采集有限窗口，转写成内存 cue，
  复用同一字幕层翻译与还原（默认不自动转写整段）；
- **划词翻译 + 朗读**、Alt+Q 重复上次划词、**标记坏句反馈日志**（CSV/JSON 导出）；
- **页面语言自动检测**（本地零依赖 12 语言）：auto 源语言填充 + 同语言自动翻译守护；
- **续译**：后台任务表持久化（IndexedDB），后台重启后按标签页和帧恢复在途任务，按回执清理记录；
- **Shadow DOM / iframe（同源+跨源）/ 站点规则 / 虚拟列表视口翻译** 兼容；
- **DeepL / Azure Translator / Google Translate / Ollama / Whisper 网关** 预设与故障转移链；
- **本地 .NET 网关（Native Messaging Host）**：可选依赖，协议 v2 支持图片 / 转写 / 分块；
- 术语表、双语导出、翻译缓存、批量合并、超时/重试、错误分类与日志。

> 当前规格以 `PolyPage-4.2.md` 与 `docs/VALIDATION-4.2.md` 为准。已完成的 1.0–4.1 规划与验证记录在 `docs/history/`。Firefox 差异见 `docs/FIREFOX-MV3.md`；商店材料在 `docs/store/`。

<details>
<summary>版本演进要点（4.0 – 4.2）</summary>

- **4.2**（`PolyPage-4.2.md`）：统一剥离 `<think>` / qwen3 残片（剥空视为失败不写缓存/TM）、隔离 profile + Marionette 验证 Firefox `host-status` 与 native-host 翻译、按实际能力门控流式 cue、滚动重算覆盖层及 PDF 表格夹具。设置 `schemaVersion: 6`，协议 `v: 6`，网关 `4.2.1`（`ProtocolVersion = 2`）。
- **4.1**（`docs/history/PolyPage-4.1.md`）：默认关闭的独立 IndexedDB 句子 TM（5000 条环形缓冲）、Options 下载 `tessdata_fast` OCR 语言包（`jpn`/`kor`/`fra`/`deu`）、Firefox `connectNative` ping 与翻译探测、PDF 单栏/双栏/表格预设（`schemaVersion: 5`）。
- **4.0**（`docs/history/PolyPage-4.0.md`）：用户触发的无字幕音视频采集（默认 90 秒窗口）与网关 Whisper 编排、多模态 `translate.image` / `transcribe` / `binary.chunk` 协议 v2、内置 `tesseract-wasm`（`eng` + `chi_sim`）及 `dist-firefox/` MVP（`schemaVersion: 4`）。

</details>

## 目录结构

```text
├── public/
│   ├── icons/                  # 构建脚本生成的图标
│   └── manifest.json           # MV3 清单 4.2.1（可选 webNavigation，无麦克风）
├── src/
│   ├── background/             # service-worker + nativePort（队列/failover/OCR/ASR/续译）
│   ├── content/                # 网页翻译 + 字幕层 + 划词 + 图片按钮 + ASR 采集
│   ├── asr/                    # ★ 转写切段（有 segments / 纯文本均分）
│   ├── viewer/                 # PDF 双语阅读器（含扫描页 OCR）
│   ├── ocr/                    # OcrEngine + llm-vision + tesseract-wasm + 结果面板
│   ├── popup/                  # 六模式、PDF/字幕/ASR 入口
│   ├── options/                # 常规/服务/术语表/站点规则/PDF/图片/字幕/ASR/网关/反馈…
│   ├── providers/              # 可选 translateStream / translateImage / transcribe
│   ├── storage/                # settings schema v6 + 迁移 + cache + feedback + taskTable
│   ├── messaging/messages.ts   # 协议 v6（全量类型化，旧消息兼容）
│   ├── shared/                 # types/constants/binaryChunk/languageDetect/…
│   └── styles/
├── vendor/                     # pdf.js + tesseract.js + tessdata（构建期 SHA-256 校验）
├── native-host/                # C#/.NET 网关 4.2.1 / 协议 v2（Ollama / HTTP / Whisper）
├── scripts/
│   ├── build.mjs               # Chrome/Edge dist/ + Firefox dist-firefox/
│   ├── manifest-firefox.mjs    # gecko.id + background.scripts 事件页
│   ├── smoke-test.mjs          # 无头 Edge/Chrome 端到端冒烟（见 `npm run smoke` 输出）
│   ├── gateway-contract-test.mjs
│   ├── gateway-ollama-check.mjs
│   └── load-edge-ollama.mjs    # headed Edge + 本地 Ollama 手动联调
├── tests/                      # vitest 单元测试（见 `npm run test` 输出）
└── docs/                       # VALIDATION-4.2、history/、FIREFOX-MV3、store/
```

## 开发

推荐 Node.js 24（支持范围见 `package.json` 的 `engines`）。PR 验证在 Windows x64
上运行。`verify` 包含 xUnit，需 .NET 10 SDK 和 .NET 10 运行时（SDK 自带，目标
`net10.0`）。`test:contract` 还需 Git、Windows PowerShell 和可用的 win-x64 发布包源，
会重新发布当前检出的网关并核对提交号。首次构建需能还原 NuGet 和 npm 依赖。

```bash
npm ci
npm run build        # 产出 dist/ 与 dist-firefox/
npm run typecheck    # tsc --noEmit（strict）
npm run test         # vitest（见命令输出）
npm run test:gateway # .NET 网关 xUnit
npm run smoke        # 无头 Edge 端到端冒烟（需已构建；含网关安装/卸载）
npm run smoke -- --isolated  # 独立 Edge 配置；跳过网关安装，仍验证未安装时的备用翻译
npm run smoke -- --chrome  # 完整 Google Chrome 冒烟，仅在可丢弃的 Windows 环境运行
npm run smoke -- --chrome --isolated  # 使用独立 Chrome 配置，跳过网关安装
npm run verify       # typecheck + test + build + 网关 xUnit
npm run test:contract # 当前提交的网关 stdio 契约
npm run verify:all   # verify + stdio 契约 + Edge smoke（不含 Firefox）

# 网关
dotnet build native-host/PolyPage.slnx
dotnet test  native-host/PolyPage.slnx                     # 见命令输出
```

完整 `smoke` 与 `verify:all` 仅在获准安装测试主机、写入注册表的可丢弃 Windows
环境运行。两种模式均需 Edge 或 Google Chrome，以及支持 libvpx 和 libopus 的 FFmpeg。可用
`EDGE_PATH`、`CHROME_PATH` 和 `FFMPEG_PATH` 指定路径。Firefox 另行验证：在独立配置执行
`npm run firefox:gateway -- --missing --offline-pdf --offline-ocr --storage-probe` 检查离线 PDF、OCR、存储和降级（预期退出 3，`fallbackVerified=true`）。
Windows 下可用 `npm run firefox:gateway -- --fixture-host` 验证成功路径：临时 Firefox
进程内模拟测试主机的注册表查询，浏览器校验清单、启动本次发布的网关并调用回环端点
（预期退出 0，`fixtureVerified=true`）。实际注册与卸载由 `browser-validation.yml`
的 Firefox 作业验证。

降级读回需要独立、来源已核验的 4.1 源码目录。运行
`node scripts/check-settings-41.mjs <4.1源码目录>`，用该版本的 `normalizeSettings`
读取迁移并序列化后的配置。常规测试覆盖历史 v5 样本的字段保留和损坏对照。

### 加载扩展

- Chrome / Edge：`chrome://extensions`（Edge 为 `edge://extensions`）→ 开发者模式 →
  「加载已解压的扩展」选择 `dist/`。
- Firefox：`about:debugging` → 此 Firefox → 临时载入附加组件 → 选择
  `dist-firefox/manifest.json`。能力降级见 `docs/FIREFOX-MV3.md`。

> 冒烟测试默认使用 Edge。浏览器无法启动时，先检查 `EDGE_PATH` 及无扩展对照。
> 直连本地 Ollama 时请设置 `OLLAMA_ORIGINS=*`（或 `chrome-extension://*` /
> `moz-extension://*`）后从托盘退出并重启 Ollama；否则扩展 Origin 会得到 HTTP 403。

## 配置翻译服务

设置页 → 「翻译服务」→ 「添加服务」，选择预设会自动填入服务地址。支持模型列表的服务可填入 API Key 后点「获取模型列表」，再选模型并保存。也可手动输入模型 ID，或添加自定义 OpenAI 兼容接口。多个 Provider 可共存，可选择当前服务并配置**故障转移链**。

OpenCode Go 和 OpenAI 兼容服务的「模型」下方可设置「思考级别」。模型列表提供档位时，设置页会按模型显示选项。手动填写模型时，可按接口支持的档位选择，或保留「默认」。保存后，连接测试和翻译请求都会使用所选档位。

- **openai-compatible**：`POST {baseUrl}/chat/completions`，支持 SSE 流式、MiniMax Token Plan（`api.minimax.chat` / MiniMax-M3 视觉）、
  **视觉翻译（image_url）** 与 **`/audio/transcriptions` 转写**；聊天模型和「转写模型」分开配置，
  OpenAI 预设使用 `gpt-4o-mini` + `whisper-1`；本地端点免 API Key。
- **DeepSeek** 预设使用 `deepseek-flash`；已保存的 `deepseek-chat` 不会被静默改写，
  设置页会提示迁移。**Kimi** 预设使用 `kimi-k3.1-pro`。
- **DeepL Free / Pro** 预设分别发送到 `api-free.deepl.com` / `api.deepl.com`，
  选择预设前即可看到 API Key 的目标主机。
- **OpenCode Go** 使用已订阅工作区的个人 API Key。订阅额度显示 5 小时、每周和每月的剩余百分比及重置时间，可立即查询，也可在浏览器运行期间每 15 分钟自动刷新。OpenCode Go 官方主要面向编程客户端，翻译请求的可用性以连接测试为准。[OpenCode Go 官方说明](https://opencode.ai/docs/console/go/#where-can-i-use-it)
- **deepl / azure-translator / google-translate**：各自官方端点与鉴权。
- **custom-http**：Body 模板 + 响应路径。
- **native-host**：经本地 .NET 网关路由到所选 backend。`本地网关 Whisper 转写`
  预设选择 `backend=whisper`；Whisper 只负责转写，必须再配置一个文本翻译服务并
  将它设为回退服务，转写后的 cue 才会得到译文。协议 1 旧网关会置灰视觉与 ASR。

不支持某项可选能力的 Provider，对应入口置灰并给出原因，不另开旁路。

可用模板变量随服务和模板类型而异，包括 `{{sourceLanguage}} {{targetLanguage}} {{text}} {{texts}} {{domain}} {{documentTitle}} {{section}} {{glossary}}`。

## 使用入口

- **网页术语**。在设置的「翻译服务」选择当前服务，再到「术语表」查看该服务如何使用术语并录入译名。翻译技术文档时，段落所属章节和匹配的术语会按服务能力进入请求。编辑术语后，恢复原文并再次翻译即可使用新译名。
- **回复草稿**。在设置中选择输入目标语言。聚焦输入框或回复编辑器，选中一段中文或保留整份草稿，点击「预览翻译」或按 Alt+Shift+Enter，再选择替换。可在面板撤销。
- **PDF**。可在双语阅读器选择本地文件，也可从 PDF 页的弹窗或链接右键菜单打开阅读器。自动打开 PDF 链接需授予 `webNavigation`。可跳到指定页、从段落定位原页区域、对扫描页点击「识别本页」。双语 HTML 导出会按所选页范围记录已有结果和未完成页。
- **图片**。悬停图片或打开图片右键菜单，可先看到识别地点和服务名。使用本机 Tesseract 时，仅识别出的文字交给所配置的文本服务。面板支持复制、重试和收起原图覆盖层。
- **字幕**。打开扩展弹窗，点击「字幕翻译」，在播放器里切换原字幕语言。点击「导出已译字幕 (.srt)」保存当前媒体已有译文。标准字幕沿用轨道时间，自绘字幕记录实际观看区间。再次点击字幕开关可恢复原字幕。
- **无字幕媒体**：Popup / 右键「转写并翻译」；默认从当前播放位置起有限窗口，整段需二次确认。
  使用仅支持转写的网关时，请先配置备用文本翻译服务。录音前会检查必填配置和网关已声明的录音格式。弹窗区分处理中、部分翻译失败和全部翻译失败。失败的字幕保留原文并显示错误，其他字幕仍可翻译和导出。
  关闭即丢弃内存 cue。不申请麦克风。
- **划词**：选中文字出悬浮按钮；面板支持朗读（Alt+点击读原文）、标记坏句、复制；
  Alt+Q 重复上一次划词。
- **反馈**　点击「标记坏句」后，双语块、字幕（含语音转写）、PDF 和划词面板的反馈会单独保存在本机扩展存储中，只保留最近 200 条。每条包含时间、原文、译文、服务名称和 ID、标记位置、页面地址（去除查询串和片段）。清空缓存和句子记忆会保留反馈。请在设置页「反馈日志」逐条点「删除」或点「清空」。已导出的 CSV、JSON 及字幕 SRT 是独立副本，需要在保存位置另行删除。

## 浏览器权限

4.2.1 的两个浏览器包均需 `storage`、`nativeMessaging`、`contextMenus` 和 `alarms`。Chrome 和 Edge 还需 `offscreen` 运行本地 OCR，Firefox 由事件页运行。两者的主机权限均为 `<all_urls>`。启用自动打开 PDF 时才需授予可选的 `webNavigation`。

以 4.2.0 的 `d05f66f` 清单为基线，两个包都增加了用于定时查询额度的 `alarms`，Chromium 包另增加了 `offscreen`。详见[权限说明](docs/store/PERMISSIONS.md)。

## 架构要点

- **翻译管线**。网页、PDF、字幕 cue，以及 OCR 识别结果和 ASR 转写结果的
  **文本翻译阶段**复用同一队列 / 批量 / 缓存 / failover / 错误分类管线；
  一步视觉识别和音频转写分别只调用当前 Provider，失败不会把图片或音频交给
  备用服务；文本阶段仍可按故障转移链重试。内容脚本与视图页零 API 接触。
- **用户触发优先**：禁止自动转写整页视频；图片 / 扫描页只响应用户点击。
  PDF 阅读器打开后的按页惰性翻译受视口与并发限制。
- **不破坏原始内容**：不改 PDF 源文件、不改视频源与字幕文件、不写回 SRT/VTT。
  还原网页时会移除翻译包装，保留原始节点及其监听器。网站自行重建页面时仍可能更换节点或绑定。
- **消息协议 v6**（`src/messaging/messages.ts`）：兼容 v5 及未带版本号的消息。
- **续译**：任务表记录在途网页/PDF 任务；ASR 不入 3.0 续译表。tab 关闭即清理。
- **敏感信息**。API Key 保存在本机扩展存储或网关。内容脚本、弹窗和阅读器使用各自所需的设置摘要。设置导出会清空 `apiKey` 和 `headers`，地址与模板中请勿填写凭据。模型目录与订阅额度查询会按需向对应服务发送密钥。详见[隐私说明](docs/store/PRIVACY.md)。

## 验证

- 网页术语、回复草稿、本地 PDF、字幕和图片的试用入口、实测及复核命令见[四条翻译流程验证记录](docs/validation/reading-workflows.md)。
- 常规 CI 在 Windows 跑 `npm ci`、`npm run verify` 和 `npm run test:contract`。
- 发布前在 GitHub Actions 手动运行 [Browser validation](.github/workflows/browser-validation.yml)。
  核对三个任务都运行在待发布提交。Edge 和 Google Chrome 分别跑完整冒烟，覆盖原生网关安装、翻译、回退和清理。
  Firefox 临时加载扩展并验证原生网关翻译。三个任务各用独立的 Windows 托管运行器和本地测试服务，无需提供商密钥或 Whisper 权重。
- 本机 `npm run smoke` 会临时注册和卸载测试网关；完整 Windows 浏览器验证优先放在上述托管 runner。
- 历史发布验证与已知缺口见 [4.2 收口记录](docs/VALIDATION-4.2.md)。

## 已知限制

- PDF 双栏 / 表格聚类仍为启发式，不承诺完美版面；
- 目前没有 Provider 实现 `transcribeStream`，ASR 在转写结束后一次性注入字幕；如需保留已译字幕，可在关闭前导出双语 SRT；
- DRM / 无法 `captureStream` 时报错并拒绝下载整段文件；不按 DRM 预先置灰入口，也不申请 tabCapture 或麦克风；
- `subtitleSelectors` 为规则驱动，站点改版即失效（内置 YouTube 规则随版本更新）；
- tesseract 默认只打包 `eng` + `chi_sim`；附加语言包可在 Options 下载；
- 「译文模式」段落整体替换为纯文本（双语/段内模式保留标记结构）；
- closed Shadow DOM 无法进入（浏览器限制）；
- Firefox 可临时加载，Native Host 不可用时降级。Safari、移动端和 AMO 上架不在 4.2 范围。

## 4.3 候选路线

先通过 4.2 发布验证，再按下列顺序推进。以下均为待实施事项，不是 4.2 的交付承诺。

| 顺序 | 范围 | 验收条件 |
|---|---|---|
| 1 | 真实 Whisper 联调 | 使用固定短音频、用户自装权重和 Windows 网关；记录后端、模型版本和命令，用真实转写验证时间戳、双语 cue 与关闭后的清理。无权重时明确标记未验证，不能用桩替代。 |
| 2 | 纯 `<audio>` 字幕条 | 复用现有 cue 调度；覆盖播放、跳转、关闭和切换音源，并验证已有视频字幕不回退。 |
| 3 | PDF 复杂版面 | 继续验证不规则多栏、合并单元格和跨页表格的阅读顺序。 |

流式 ASR 等实际后端提供 `transcribeStream` 后再立项；继续保留用户触发、不申请麦克风、不随扩展分发 Whisper 权重的约束。
