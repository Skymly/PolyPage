# PolyPage — Web Translator Extension

[English](README.md) | [简体中文](README.zh-CN.md) | **繁體中文** | [日本語](README.ja.md)

[![CI](https://github.com/Skymly/PolyPage/actions/workflows/ci.yml/badge.svg)](https://github.com/Skymly/PolyPage/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/Skymly/PolyPage?label=Release)](https://github.com/Skymly/PolyPage/releases)

支援 Chrome、Edge 與 Firefox 的 Manifest V3 雙語網頁翻譯瀏覽器擴充功能（TypeScript + 選用 C#/.NET 本機閘道）。

串接您自己的 **LLM / 翻譯 API / 本機模型**，在網頁、PDF、圖片、影片字幕與無字幕影音內容上取得翻譯：

- 原文 / 譯文 / 雙語對照 / **段內 inline 對照** 等六種網頁顯示模式；
- **PDF 雙語閱讀器**。本機 PDF.js 逐頁將文字分群，並在頁面進入檢視區時翻譯。啟用快取與輸出清理、所有段落均命中快取時，重新開啟文件不必再次要求翻譯。關閉輸出清理會略過快取與句子記憶。掃描頁可用目前選取的 OCR 引擎辨識。
  閱讀器與 PDF Worker 隨附本機 CMap、標準字型與 `Promise.withResolvers` 相容實作。`chrome116` 是建置目標，Chromium 資訊清單未設最低版本。Firefox 套件需要 121 或更新版本。
- **圖片文字翻譯（OCR）**：右鍵選單 / 懸停按鈕觸發；多模態視覺一步翻譯，或透過 **`tesseract-wasm` 本機辨識後再走文字管線**；Shadow DOM 結果面板；
- **影片字幕翻譯**：接管 `<track>` 字幕，自繪雙語字幕層；`subtitleSelectors` 站點規則適配自繪字幕網站（如 YouTube）；
- **無字幕影片 / 音訊 ASR**：使用者點擊後自目前播放位置擷取有限視窗，轉寫為記憶體 cue，並複用同一字幕層進行翻譯與還原（預設不自動轉寫整段）；
- **選字翻譯 + 朗讀**、`Alt+Q` 重複上次選字翻譯、**標記不良譯句回饋日誌**（CSV/JSON 匯出）；
- **頁面語言自動偵測**（本機零相依性 12 種語言）：`auto` 來源語言填入 + 同語言自動翻譯防護；
- **續譯**。背景重新啟動後，依分頁及框架從 IndexedDB 復原進行中的網頁與 PDF 翻譯，收到確認後清除對應紀錄。
- 相容 **Shadow DOM / iframe（同源 + 跨源）/ 站點規則 / 虛擬清單檢視區翻譯**；
- 內建 **DeepL / Azure Translator / Google Translate / Ollama / Whisper 閘道** 預設組態與容錯移轉鏈；
- **本機 .NET 閘道（Native Messaging Host）**：選用相依性，通訊協定 v2 支援圖片 / 轉寫 / 分塊傳輸；
- 術語表、雙語匯出、翻譯快取、批次合併、逾時/重試、錯誤分類與日誌。

> 目前規格以 `PolyPage-4.2.md` 與 `docs/VALIDATION-4.2.md` 為準。已完成的 1.0–4.1 規劃與驗證紀錄位於 `docs/history/`。Firefox 差異請參閱 `docs/FIREFOX-MV3.md`；商店上架資料位於 `docs/store/`。

<details>
<summary>版本演進重點（4.0 – 4.2）</summary>

- **4.2**（`PolyPage-4.2.md`）：統一剝離 `<think>` / qwen3 殘留片段（剝空視為失敗且不寫入快取/TM）、以隔離 profile + Marionette 驗證 Firefox `host-status` 與 native-host 翻譯、依實際能力閘控串流 cue、捲動重算覆蓋層及 PDF 表格夾具。設定 `schemaVersion: 6`，通訊協定 `v: 6`，閘道 `4.2.1`（`ProtocolVersion = 2`）。
- **4.1**（`docs/history/PolyPage-4.1.md`）：預設關閉的獨立 IndexedDB 句子 TM（5000 筆環狀緩衝）、於 Options 下載 `tessdata_fast` OCR 語言包（`jpn`/`kor`/`fra`/`deu`）、Firefox `connectNative` ping 與翻譯探測、PDF 單欄/雙欄/表格預設模式（`schemaVersion: 5`）。
- **4.0**（`docs/history/PolyPage-4.0.md`）：使用者觸發的無字幕影音擷取（預設 90 秒視窗）與閘道 Whisper 編排、多模態 `translate.image` / `transcribe` / `binary.chunk` 通訊協定 v2、內建 `tesseract-wasm`（`eng` + `chi_sim`）及 `dist-firefox/` MVP（`schemaVersion: 4`）。

</details>

## 目錄結構

```text
├── public/
│   ├── icons/                  # 建置指令碼產生的圖示
│   └── manifest.json           # MV3 清單 4.2.1（選用 webNavigation，無麥克風）
├── src/
│   ├── background/             # service-worker + nativePort（佇列/容錯移轉/OCR/ASR/續譯）
│   ├── content/                # 網頁翻譯 + 字幕層 + 選字 + 圖片按鈕 + ASR 擷取
│   ├── asr/                    # ★ 轉寫切段（具 segments / 純文字均分）
│   ├── viewer/                 # PDF 雙語閱讀器（含掃描頁 OCR）
│   ├── ocr/                    # OcrEngine + llm-vision + tesseract-wasm + 結果面板
│   ├── popup/                  # 六模式、PDF/字幕/ASR 入口
│   ├── options/                # 一般/服務/術語表/站點規則/PDF/圖片/字幕/ASR/閘道/回饋…
│   ├── providers/              # 選用 translateStream / translateImage / transcribe
│   ├── storage/                # settings schema v6 + 遷移 + cache + feedback + taskTable
│   ├── messaging/messages.ts   # 通訊協定 v6（全量型別化，相容舊訊息）
│   ├── shared/                 # types/constants/binaryChunk/languageDetect/…
│   └── styles/
├── vendor/                     # pdf.js + tesseract.js + tessdata（建置期 SHA-256 校驗）
├── native-host/                # C#/.NET 閘道 4.2.1 / 通訊協定 v2（Ollama / HTTP / Whisper）
├── scripts/
│   ├── build.mjs               # Chrome/Edge dist/ + Firefox dist-firefox/
│   ├── manifest-firefox.mjs    # gecko.id + background.scripts 事件頁
│   ├── smoke-test.mjs          # 無頭 Edge/Chrome 端對端冒煙（見 `npm run smoke` 輸出）
│   ├── gateway-contract-test.mjs
│   ├── gateway-ollama-check.mjs
│   └── load-edge-ollama.mjs    # headed Edge + 本機 Ollama 手動聯調
├── tests/                      # vitest 單元測試（見 `npm run test` 輸出）
└── docs/                       # VALIDATION-4.2、history/、FIREFOX-MV3、store/
```

## 開發

建議使用 Node.js 24（支援範圍見 `package.json` 的 `engines`）。驗證閘道需要 Windows x64、.NET 10 SDK 與執行階段（`net10.0`）。契約測試另需 Git、Windows PowerShell 及 win-x64 套件來源，會重新發佈閘道並核對提交編號。

```bash
npm ci
npm run build        # 產出 dist/ 與 dist-firefox/
npm run typecheck    # tsc --noEmit（strict）
npm run test         # vitest（見指令輸出）
npm run test:gateway # 閘道 xUnit
npm run smoke        # 無頭 Edge 端對端冒煙（需已建置；含閘道安裝/解除安裝）
npm run smoke -- --isolated  # 使用獨立的 Edge 設定檔，略過註冊閘道
npm run smoke -- --chrome  # 完整 Google Chrome 冒煙，僅在拋棄式 Windows 環境執行
npm run smoke -- --chrome --isolated  # 使用獨立的 Chrome 設定檔，略過註冊閘道
npm run verify       # typecheck + test + build + 閘道 xUnit
npm run test:contract # 目前提交的閘道 stdio 契約
npm run verify:all   # verify + stdio 契約 + Edge smoke（不含 Firefox）

# 閘道
dotnet build native-host/PolyPage.slnx
dotnet test  native-host/PolyPage.slnx                     # 見指令輸出
```

完整的 `smoke` 和 `verify:all` 只適合在獲准註冊測試閘道的拋棄式 Windows 環境執行。兩種冒煙測試均需 Edge 或 Google Chrome，以及支援 libvpx、libopus 的 FFmpeg。可用 `EDGE_PATH`、`CHROME_PATH` 和 `FFMPEG_PATH` 指定路徑。

- `npm run firefox:gateway -- --missing --offline-pdf --offline-ocr --storage-probe` 檢查離線資源、儲存權限及降級，預期結束碼為 3，`fallbackVerified=true`。
- `npm run firefox:gateway -- --fixture-host` 在 Windows 臨時 Firefox 處理程序中模擬登錄查詢，由 Firefox 啟動已發佈的閘道並呼叫本機迴送端點。預期結束碼為 0，`fixtureVerified=true`。
- `node scripts/check-settings-41.mjs <4.1原始碼目錄>` 需要獨立且已核實的 4.1 原始碼，才能以舊版讀回移轉後的設定。單元測試使用 v5 樣本和損壞對照。

### 載入擴充功能

- Chrome / Edge：`chrome://extensions`（Edge 為 `edge://extensions`）→ 開發人員模式 → **載入未封裝項目**，選擇 `dist/`。
- Firefox：`about:debugging` → 本機 Firefox → **載入暫時附加元件** → 選擇 `dist-firefox/manifest.json`。能力降級請參閱 `docs/FIREFOX-MV3.md`。

> 冒煙測試預設使用 Edge。無法啟動時，先檢查 `EDGE_PATH`，再與不載入擴充功能的結果比較。
> 直連本機 Ollama 時請設定 `OLLAMA_ORIGINS=*`（或 `chrome-extension://*` / `moz-extension://*`）後自系統匣結束並重新啟動 Ollama；否則擴充功能 Origin 將收到 HTTP 403。

## 組態翻譯服務

設定頁 → **「翻譯服務」** → **「新增服務」**，選擇預設項會自動填入服務位址。支援模型清單的服務可填入 API Key 後點擊 **「取得模型清單」**，再選取模型並儲存。亦可手動輸入模型 ID，或新增自訂 OpenAI 相容介面。多個 Provider 可共存，可選擇目前使用服務並組態**容錯移轉鏈**。

OpenCode Go 和 OpenAI 相容服務可依模型支援的選項設定推理強度，或保留預設值。連線測試和翻譯使用儲存後的模型設定。

- **openai-compatible**：`POST {baseUrl}/chat/completions`，支援 SSE 串流、MiniMax Token Plan（`api.minimax.chat` / MiniMax-M3 視覺）、**視覺翻譯（`image_url`）** 與 **`/audio/transcriptions` 轉寫**；本機端點免 API Key。
  聊天與轉寫模型分開設定，OpenAI 預設使用 `gpt-4o-mini` 和 `whisper-1`。
- **DeepSeek** 預設使用 `deepseek-flash`。編輯器會提示移轉既有的 `deepseek-chat` 設定，並保留原值直到使用者變更。**Kimi** 預設使用 `kimi-k3.1-pro`。
- **DeepL Free / Pro** 分別將金鑰送至 `api-free.deepl.com` 和 `api.deepl.com`，選擇預設服務前可先核對主機。
- **OpenCode Go**：使用已訂閱工作區的個人 API Key。訂閱額度會顯示 5 小時、每週與每月的剩餘百分比及重設時間，可立即查詢，亦可在瀏覽器執行期間每 15 分鐘自動重新整理。OpenCode Go 官方主要面向程式設計用戶端，翻譯請求的可用性請以連線測試為準。[OpenCode Go 官方說明](https://opencode.ai/docs/console/go/#where-can-i-use-it)
- **deepl / azure-translator / google-translate**：各自使用官方端點與驗證機制。
- **custom-http**：Body 範本 + 回應路徑。
- **native-host**：經本機 .NET 閘道路由至 Ollama / HTTP / Whisper。通訊協定 1 舊版閘道會反灰視覺與 ASR 入口，不會拋出例外。 選擇 `backend=whisper` 時，請另設文字翻譯服務作為備援，才能翻譯轉寫內容。

若某個 Provider 不支援特定選用能力，對應入口會反灰並顯示原因，不另開旁路。

可用變數依服務和範本種類而異，包含 `{{sourceLanguage}} {{targetLanguage}} {{text}} {{texts}} {{domain}} {{documentTitle}} {{section}} {{glossary}}`。

## 使用入口

- **文件語境**。選擇使用中的服務後，在術語表輸入譯名。服務可依能力接收章節名稱和相符的術語。編輯後請先還原原文，再重新翻譯。
- **回覆草稿**。設定輸入目標語言，在編輯器按 `Alt+Shift+Enter` 預覽選取範圍或整份草稿。選擇取代後可在面板復原。
- **PDF**。從 PDF 網頁的彈出視窗或連結右鍵選單開啟閱讀器，也可在閱讀器選取本機檔案。自動開啟 PDF 連結需授與 `webNavigation` 權限。可跳頁、定位段落、辨識掃描頁，或依範圍匯出雙語 HTML 並標示尚未完成的頁面。
- **圖片**。將游標移至圖片上或開啟右鍵選單，確認辨識地點與服務。`llm-vision` 將圖片送至視覺服務。`tesseract-wasm` 在本機辨識，可將辨識出的文字交由文字服務翻譯。面板支援複製、重試及收合覆蓋層。
- **字幕**。在彈出視窗開啟字幕翻譯，於播放器切換字幕軌。可將目前已有譯文的字幕匯出為雙語 SRT。標準字幕沿用軌道時間，自繪字幕記錄實際觀看區間。再次切換即可還原原字幕。
- **無字幕媒體**：Popup / 右鍵 **「轉寫並翻譯」**；預設自目前播放位置擷取有限視窗，整段轉寫需二次確認。關閉即丟棄記憶體 cue，不會要求麥克風權限。
  使用僅支援轉寫的閘道時，請先設定備援文字翻譯服務。錄音前會檢查必填欄位與閘道已聲明的錄音格式。彈出視窗會區分處理中、部分翻譯失敗和全部翻譯失敗。失敗的字幕保留原文並顯示錯誤，其他字幕仍可翻譯和匯出。
- **選字**：選取文字後顯示浮動按鈕；面板支援朗讀（`Alt+點擊` 朗讀原文）、標記不良譯句與複製；`Alt+Q` 可重複上一次選字。
- **回饋**　點擊「標記不良譯句」後，雙語區塊、字幕（含語音轉寫）、PDF 和選字面板的回饋會保存在本機擴充功能儲存空間，僅保留最近 200 筆。每筆包含時間、原文、譯文、服務名稱和 ID、標記位置、頁面網址（移除查詢字串和片段）。清除快取和句子記憶會保留回饋。請在設定頁「回饋日誌」逐筆按「刪除」或按「清空」。已匯出的 CSV、JSON 和字幕 SRT 檔案需要在儲存位置另行刪除。

## 瀏覽器權限

4.2.1 的兩種瀏覽器套件都需要 `storage`、`nativeMessaging`、`contextMenus` 和 `alarms`。Chrome 和 Edge 還需要 `offscreen` 執行本機 OCR，Firefox 則由事件頁執行。兩者的主機權限均為 `<all_urls>`。啟用自動開啟 PDF 時才需授與選用的 `webNavigation`。

與 4.2.0 的 `d05f66f` 清單相比，兩種套件都新增了用於定時查詢額度的 `alarms`，Chromium 套件另新增 `offscreen`。詳見[權限說明](docs/store/PERMISSIONS.md)。

## 架構重點

- **翻譯管線**。網頁、PDF、字幕和辨識或轉寫後的文字共用批次處理、快取、容錯移轉和錯誤分類。文字可送至已設定的備援服務。圖片及音訊只送至所選視覺或轉寫服務。內容指令碼與閱讀器均由擴充功能代為呼叫服務。
- **使用者觸發優先**：禁止自動轉寫整頁影片；圖片與掃描頁僅回應使用者點擊。PDF 閱讀器開啟後的依頁延遲翻譯受檢視區與並行數限制。
- **不破壞原始內容**：不修改 PDF 原始檔案、不修改影片來源與字幕檔案、不寫回 SRT/VTT。還原網頁時會移除翻譯標記，保留原始節點和事件監聽器。網站自行重建頁面時仍可能更換節點或繫結。
- **訊息通訊協定 v6**（`src/messaging/messages.ts`）也接受 v5 及未附版本號的訊息。
- **續譯**依分頁和框架記錄網頁與 PDF 任務，關閉分頁後清除。轉寫另行處理。
- **敏感資料**。金鑰儲存在本機擴充功能或閘道中。內容指令碼、彈出視窗與閱讀器使用各自的設定摘要。匯出設定會清除 `apiKey` 與 `headers`，請勿將憑證填入網址和範本。查詢模型及額度時會視需要將金鑰送至對應服務。詳見[隱私說明](docs/store/PRIVACY.md)。

## 驗證

- 術語、草稿、PDF、字幕和圖片操作見[翻譯流程驗證紀錄](docs/validation/reading-workflows.md)。
- 常規 CI 在 Windows 執行 `npm ci`、`npm run verify` 與 `npm run test:contract`。
- 發布前於 GitHub Actions 手動執行 [Browser validation](.github/workflows/browser-validation.yml)。核對三個工作皆使用待發布的提交。Edge 和 Google Chrome 各自執行完整冒煙測試，涵蓋原生閘道安裝、翻譯、容錯移轉與清理。Firefox 暫時載入擴充功能並驗證原生閘道翻譯。三個工作各用獨立的 Windows 託管執行器與本機測試服務，無需供應商金鑰或 Whisper 權重。
- 本機執行 `npm run smoke` 會暫時註冊並解除安裝測試閘道；完整 Windows 瀏覽器驗證優先於上述託管 runner 上執行。
- 歷史發布驗證與已知缺口請參閱 [4.2 收斂紀錄](docs/VALIDATION-4.2.md)。

## 已知限制

- PDF 雙欄 / 表格分群仍採用啟發式演算法，不保證完美保留版面；
- 目前尚無 Provider 實作 `transcribeStream`，轉寫完成後會一次加入字幕。關閉前可將已譯字幕匯出為雙語 SRT。
- DRM 或無法使用 `captureStream` 的媒體會回報錯誤並拒絕下載整段檔案；不會預先依 DRM 反灰入口，亦不要求 `tabCapture` 或麥克風權限；
- `subtitleSelectors` 為規則驅動，網站改版即可能失效（內建 YouTube 規則隨版本更新）；
- tesseract 預設僅封裝 `eng` + `chi_sim`；附加語言包可於 Options 下載；
- 「譯文模式」會將段落整體替換為純文字（雙語/段內模式則保留標記結構）；
- 無法進入 closed Shadow DOM（瀏覽器限制）；
- Firefox 可暫時載入，Native Host 無法使用時會降級。Safari、行動端與 AMO 上架不在 4.2 範圍內。

## 4.3 候選路線圖

4.2 發布驗證後，以下項目將列為 4.3 候選工作。

| 順序 | 範圍 | 驗收條件 |
|---|---|---|
| 1 | 真實 Whisper 聯調 | 使用固定短音訊、使用者自備權重與 Windows 閘道；記錄後端、模型版本與指令，以真實轉寫驗證時間戳記、雙語 cue 與關閉後清理。無權重時明確標記為未驗證，不可用樁替代。 |
| 2 | 純 `<audio>` 字幕列 | 複用現有 cue 排程；涵蓋播放、跳轉、關閉與切換音源，並驗證既有影片字幕不發生回歸。 |
| 3 | PDF 複雜版面 | 繼續驗證不規則多欄、合併儲存格及跨頁表格的閱讀順序。 |

串流 ASR 將於實際後端提供 `transcribeStream` 後再立項；並持續保留使用者觸發、不要求麥克風、不隨擴充功能分發 Whisper 權重的約束。
