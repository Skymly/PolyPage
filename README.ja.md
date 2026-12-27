# PolyPage — Web Translator Extension

[English](README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | **日本語**

[![CI](https://github.com/Skymly/PolyPage/actions/workflows/ci.yml/badge.svg)](https://github.com/Skymly/PolyPage/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/Skymly/PolyPage?label=Release)](https://github.com/Skymly/PolyPage/releases)

Chrome・Edge・Firefox 向けの Manifest V3 バイリンガル翻訳ブラウザ拡張機能（TypeScript + 任意の C#/.NET ローカルゲートウェイ）。

ご自身の **LLM / 翻訳 API / ローカルモデル** を接続し、Web ページ、PDF、画像、動画字幕、字幕なし動画／音声を翻訳できます：

- 原文 / 訳文 / 二言語対訳 / **段落内インライン対訳** など 6 種類の Web 表示モード；
- **対訳 PDF リーダー**。ローカルの PDF.js がページごとにテキストをまとめ、表示範囲に応じて翻訳します。キャッシュと出力のクリーニングが有効で、すべての段落がキャッシュに一致すると、再び開いたときに新しい翻訳リクエストは発生しません。クリーニングを無効にするとキャッシュと文単位の翻訳メモリを使いません。スキャンページでは選択した OCR エンジンを使えます。
  リーダーと PDF ワーカー用の CMap、標準フォント、`Promise.withResolvers` の互換実装を同梱しています。`chrome116` はビルドターゲットです。Chromium のマニフェストには最小バージョンの指定がありません。Firefox は 121 以降が必要です。
- **画像内テキスト翻訳（OCR）**：右クリックメニュー / ホバーボタンから起動；マルチモーダル視覚モデルによる一段階翻訳、または **`tesseract-wasm` ローカル認識後のテキストパイプライン実行**；Shadow DOM 結果パネル；
- **動画字幕翻訳**：`<track>` 字幕を引き継ぎ、独自の二言語字幕レイヤーを描画；`subtitleSelectors` サイトルールによりカスタム描画字幕サイト（YouTube など）に対応；
- **字幕なし動画 / 音声 ASR**：ユーザーがクリックした後、現在の再生位置から有限ウィンドウを取り込んでインメモリ cue に文字起こしし、同じ字幕レイヤーで翻訳と復元を実行（既定では全体の自動文字起こしを行いません）；
- **選択テキスト翻訳 + 読み上げ**、`Alt+Q` による直前選択の再翻訳、**不良訳文マーク用フィードバックログ**（CSV/JSON エクスポート）；
- **ページ言語の自動検出**（ローカル・依存ゼロ・12 言語対応）：`auto` ソース言語補完 + 同一言語の自動翻訳ガード；
- **翻訳再開**。バックグラウンドの再起動後、タブとフレームごとに処理中のページや PDF の翻訳を IndexedDB から復元し、受信確認が届いた記録を削除します。
- **Shadow DOM / iframe（同一オリジン＋クロスオリジン）/ サイトルール / 仮想リストビューポート翻訳** に対応；
- **DeepL / Azure Translator / Google Translate / Ollama / Whisper ゲートウェイ** のプリセットとフェイルオーバーチェーン；
- **ローカル .NET ゲートウェイ（Native Messaging Host）**：任意依存、プロトコル v2 で画像 / 文字起こし / チャンク転送に対応；
- 用語集、バイリンガルエクスポート、翻訳キャッシュ、バッチ統合、タイムアウト/リトライ、エラー分類、ログ機能。

> 現在の仕様は `PolyPage-4.2.md` と `docs/VALIDATION-4.2.md` に準拠します。完了済みの 1.0–4.1 の計画と検証記録は `docs/history/`、Firefox の差異は `docs/FIREFOX-MV3.md`、ストア申請資料は `docs/store/` を参照してください。

<details>
<summary>リリースハイライト（4.0 – 4.2）</summary>

- **4.2**（`PolyPage-4.2.md`）：`<think>` / qwen3 断片の統一除去（空結果は失敗扱いとしてキャッシュ/TM 非書き込み）、隔離プロファイル + Marionette による Firefox `host-status`・native-host 翻訳検証、実装有無に応じたストリーミング cue 制御、スクロール時のオーバーレイ再計算、PDF テーブルフィクスチャ。設定 `schemaVersion: 6`、プロトコル `v: 6`、ゲートウェイ `4.2.1`（`ProtocolVersion = 2`）。
- **4.1**（`docs/history/PolyPage-4.1.md`）：既定オフの独立 IndexedDB 文単位 TM（5000 件リングバッファ）、Options からの `tessdata_fast` OCR 言語パック（`jpn`/`kor`/`fra`/`deu`）ダウンロード、Firefox `connectNative` ping・翻訳プローブ、PDF 単段組み/二段組み/テーブルプリセット（`schemaVersion: 5`）。
- **4.0**（`docs/history/PolyPage-4.0.md`）：ユーザー起動の字幕なし動画/音声キャプチャ（既定 90 秒ウィンドウ）およびゲートウェイ Whisper 連携、マルチモーダル `translate.image` / `transcribe` / `binary.chunk` プロトコル v2、ローカル同梱 `tesseract-wasm`（`eng` + `chi_sim`）、`dist-firefox/` MVP（`schemaVersion: 4`）。

</details>

## ディレクトリ構成

```text
├── public/
│   ├── icons/                  # ビルドスクリプトが生成するアイコン
│   └── manifest.json           # MV3 マニフェスト 4.2.1（任意の webNavigation、マイクなし）
├── src/
│   ├── background/             # service-worker + nativePort（キュー/フェイルオーバー/OCR/ASR/再開）
│   ├── content/                # Web 翻訳 + 字幕レイヤー + 選択翻訳 + 画像ボタン + ASR 収集
│   ├── asr/                    # ★ 文字起こしセグメント分割（segments 指定 / プレーンテキスト均等分割）
│   ├── viewer/                 # バイリンガル PDF リーダー（スキャンページ OCR 対応）
│   ├── ocr/                    # OcrEngine + llm-vision + tesseract-wasm + 結果パネル
│   ├── popup/                  # 6 モード、PDF/字幕/ASR エントリポイント
│   ├── options/                # 一般/サービス/用語集/サイトルール/PDF/画像/字幕/ASR/ゲートウェイ/フィードバック…
│   ├── providers/              # 任意の translateStream / translateImage / transcribe
│   ├── storage/                # settings schema v6 + マイグレーション + cache + feedback + taskTable
│   ├── messaging/messages.ts   # プロトコル v6（完全型付け、旧メッセージ互換）
│   ├── shared/                 # types/constants/binaryChunk/languageDetect/…
│   └── styles/
├── vendor/                     # pdf.js + tesseract.js + tessdata（ビルド時 SHA-256 検証）
├── native-host/                # C#/.NET ゲートウェイ 4.2.1 / プロトコル v2（Ollama / HTTP / Whisper）
├── scripts/
│   ├── build.mjs               # Chrome/Edge dist/ + Firefox dist-firefox/
│   ├── manifest-firefox.mjs    # gecko.id + background.scripts イベントページ
│   ├── smoke-test.mjs          # ヘッドレス Edge/Chrome E2E スモーク（`npm run smoke` の出力を参照）
│   ├── gateway-contract-test.mjs
│   ├── gateway-ollama-check.mjs
│   └── load-edge-ollama.mjs    # headed Edge + ローカル Ollama 手動結合テスト
├── tests/                      # vitest 単体テスト（`npm run test` の出力を参照）
└── docs/                       # VALIDATION-4.2、history/、FIREFOX-MV3、store/
```

## 開発

Node.js 24 を推奨します（対応範囲は `package.json` の `engines` を参照）。ゲートウェイの検証には Windows x64、.NET 10 SDK とランタイム（`net10.0`）が必要です。契約テストは Git、Windows PowerShell と win-x64 向けパッケージを使ってゲートウェイを発行し、ソースのコミットを確認します。

```bash
npm ci
npm run build        # dist/ と dist-firefox/ を出力
npm run typecheck    # tsc --noEmit（strict）
npm run test         # vitest（コマンド出力を参照）
npm run test:gateway # ゲートウェイ xUnit
npm run smoke        # ヘッドレス Edge E2E スモーク（要ビルド；ゲートウェイの登録・解除を含む）
npm run smoke -- --isolated  # 一時 Edge プロファイルを使用、ホスト登録なし
npm run smoke -- --chrome  # 使い捨ての Windows 環境で Google Chrome の完全版を実行
npm run smoke -- --chrome --isolated  # 一時 Chrome プロファイルを使用、ホスト登録なし
npm run verify       # typecheck + test + build + ゲートウェイ xUnit
npm run test:contract # 現コミットのゲートウェイ stdio 契約テスト
npm run verify:all   # verify + stdio 契約 + Edge smoke（Firefox は除く）

# ゲートウェイ
dotnet build native-host/PolyPage.slnx
dotnet test  native-host/PolyPage.slnx                     # コマンド出力を参照
```

完全版の `smoke` と `verify:all` は、テスト用ホストの登録が許可された使い捨ての Windows 環境でのみ実行してください。どちらのテストにも Edge または Google Chrome と、libvpx・libopus 対応の FFmpeg が必要です。`EDGE_PATH`、`CHROME_PATH`、`FFMPEG_PATH` でパスを指定できます。

- `npm run firefox:gateway -- --missing --offline-pdf --offline-ocr --storage-probe` でオフラインのリソース、ストレージへのアクセス、フォールバックを確認します。期待値は終了コード 3、`fallbackVerified=true` です。
- `npm run firefox:gateway -- --fixture-host` では Windows 上の一時 Firefox プロセス内でレジストリ参照を模擬します。Firefox が発行済みのゲートウェイを起動し、ループバック先へリクエストを送ります。期待値は終了コード 0、`fixtureVerified=true` です。
- `node scripts/check-settings-41.mjs <4.1のソースディレクトリ>` は、別に用意した出所確認済みの 4.1 のコードで移行後の設定を読み取ります。単体テストでは v5 のサンプルと破損例を使います。

### 拡張機能の読み込み

- Chrome / Edge：`chrome://extensions`（Edge は `edge://extensions`）→ デベロッパーモード → **「パッケージ化されていない拡張機能を読み込む」** から `dist/` を選択。
- Firefox：`about:debugging` → この Firefox → **「一時的なアドオンを読み込む」** → `dist-firefox/manifest.json` を選択。機能の制限は `docs/FIREFOX-MV3.md` を参照。

> スモークテストは既定で Edge を使用します。起動できない場合は `EDGE_PATH` を確認し、拡張機能なしでの起動とも比較してください。
> ローカルの Ollama へ直接接続する場合は `OLLAMA_ORIGINS=*`（または `chrome-extension://*` / `moz-extension://*`）を設定したうえでトレイから終了して Ollama を再起動してください。設定しない場合、拡張機能 Origin からのリクエストは HTTP 403 になります。

## 翻訳サービスの設定

設定画面 → **「翻訳サービス」** → **「サービスを追加」** でプリセットを選ぶとエンドポイントが自動入力されます。モデル一覧の取得に対応したサービスでは API Key を入力して **「モデル一覧を取得」** を押し、モデルを選択して保存します。モデル ID の手入力やカスタム OpenAI 互換エンドポイントの追加も可能です。複数の Provider を併用し、使用中のサービス選択や**フェイルオーバーチェーン**を設定できます。

OpenCode Go と OpenAI 互換サービスではモデルに応じた推論レベルを選ぶか、既定値のままにできます。接続テストと翻訳に保存済みのモデル設定が適用されます。

- **openai-compatible**：`POST {baseUrl}/chat/completions`。SSE ストリーミング、MiniMax Token Plan（`api.minimax.chat` / MiniMax-M3 視覚）、**画像翻訳（`image_url`）**、**`/audio/transcriptions` 文字起こし**に対応；ローカルエンドポイントでは API Key 不要。
  チャット用と文字起こし用のモデルは別々に指定します。OpenAI のプリセットでは `gpt-4o-mini` と `whisper-1` を使います。
- **DeepSeek** の既定値は `deepseek-flash` です。保存済みの `deepseek-chat` については移行の案内が表示され、手動で変更するまで元の値を維持します。**Kimi** の既定値は `kimi-k3.1-pro` です。
- **DeepL Free / Pro** のキーの送信先はそれぞれ `api-free.deepl.com` と `api.deepl.com` です。プリセットを選ぶ前にホストを確認してください。
- **OpenCode Go**：契約済みワークスペースの個人 API Key を使用します。クォータには 5 時間・週間・月間の残量パーセンテージとリセット時刻が表示され、即時照会やブラウザ稼働中 15 分ごとの自動更新に対応しています。OpenCode Go は公式には主にコーディングクライアント向けであり、翻訳リクエストの可否は接続テストで確認してください。[OpenCode Go 公式説明](https://opencode.ai/docs/console/go/#where-can-i-use-it)
- **deepl / azure-translator / google-translate**：各公式エンドポイントと認証方式を使用。
- **custom-http**：Body テンプレート + レスポンスパスを指定。
- **native-host**：ローカル .NET ゲートウェイ経由で Ollama / HTTP / Whisper へルーティング。プロトコル 1 の旧ゲートウェイでは視覚・ASR 入口が無効化され、例外は投げません。 `backend=whisper` で文字起こしの結果を翻訳するには、テキスト翻訳サービスをフォールバック先に設定してください。

任意のオプション機能に対応していない Provider では、代替ルートを勝手に使わず、該当 UI 入口をグレーアウトして理由を表示します。

サービスやテンプレートの種類に応じて、`{{sourceLanguage}} {{targetLanguage}} {{text}} {{texts}} {{domain}} {{documentTitle}} {{section}} {{glossary}}` などの変数を利用できます。

## エントリポイント

- **文脈と用語**。使うサービスを選んで用語集に訳語を登録します。対応サービスには章の見出しと一致した用語が送られます。変更後は原文に戻して再度翻訳してください。
- **返信の下書き**。入力用の翻訳先言語を設定し、エディターで `Alt+Shift+Enter` を押して選択部分または下書き全体をプレビューします。置換後はパネルで元に戻せます。
- **PDF**。PDF ページのポップアップやリンクの右クリックメニューからリーダーを開きます。リーダーではローカルファイルも選択できます。PDF リンクを自動で開くには `webNavigation` の許可が必要です。ページ移動や段落の位置確認、スキャンページの認識に対応し、指定範囲を未完了ページの印付きで対訳 HTML に書き出せます。
- **画像**。画像にカーソルを合わせるか右クリックすると、認識の処理先を確認できます。`llm-vision` は画像を選択した視覚サービスに送ります。`tesseract-wasm` はローカルで文字を認識し、認識したテキストを翻訳サービスに送ることができます。結果パネルでコピー、再試行、オーバーレイの非表示が可能です。
- **字幕**。ポップアップで字幕翻訳を有効にして、プレーヤーで字幕トラックを切り替えます。翻訳済みの字幕は対訳 SRT として書き出せます。標準字幕はトラックの時刻を、独自描画の字幕は実際の視聴区間を使います。字幕翻訳をオフにすると元の字幕が戻ります。
- **字幕なしメディア**：Popup / 右クリック **「文字起こしして翻訳」**；既定では現在位置から有限ウィンドウのみを取り込み、全体の文字起こしには二次確認が必要です。閉じるとインメモリ cue は破棄されます。マイク権限は要求しません。
  文字起こし専用のゲートウェイでは、先に代替のテキスト翻訳サービスを設定してください。録音前に必須項目とゲートウェイが提示した対応形式を確認します。ポップアップで処理中、一部失敗、全件失敗を区別できます。失敗した字幕には原文とエラーを表示し、翻訳できた字幕は引き続き書き出せます。
- **選択翻訳**：テキスト選択時にフローティングボタンを表示；パネルは読み上げ（`Alt+クリック` で原文読み上げ）、不良訳文マーク、コピーに対応；`Alt+Q` で直前の選択を再実行します。
- **フィードバック**　対訳ブロック、字幕（音声文字起こしを含む）、PDF、選択パネルで「不良訳文をマーク」を押すと、拡張機能が直近 200 件を端末に保存します。各記録には日時、原文、訳文、サービス名と ID、マークした場所、ページ URL（クエリとフラグメントを除く）が含まれます。キャッシュと翻訳メモリを消去しても記録は残ります。設定の「フィードバックログ」で個別に削除するか、すべて消去してください。書き出した CSV、JSON、字幕 SRT は保存先で別途削除してください。

## ブラウザーの権限

4.2.1 では両パッケージで `storage`、`nativeMessaging`、`contextMenus`、`alarms` が必須です。Chrome と Edge はローカル OCR に `offscreen` も使用します。Firefox はイベントページで OCR を実行します。どちらもホスト権限は `<all_urls>` です。任意の `webNavigation` 権限は PDF を自動で開く場合に必要です。

4.2.0 のマニフェスト（`d05f66f`）と比べて、両パッケージに利用枠の定期確認用の `alarms` が、Chromium 版に `offscreen` が追加されました。[権限の詳細](docs/store/PERMISSIONS.md)も参照してください。

## アーキテクチャの要点

- **翻訳パイプライン**。Web ページ、PDF、字幕、文字認識や文字起こし後のテキストで、バッチ処理、キャッシュ、フェイルオーバー、エラー分類を共有します。テキストは指定した予備サービスにも送信される場合があります。画像と音声は選んだ視覚・文字起こしサービスだけに送られます。コンテンツスクリプトとリーダーは拡張機能を介してサービスを呼び出します。
- **ユーザー起動優先**：動画全体の自動文字起こしは禁止；画像・スキャンページはユーザー操作にのみ応答します。PDF リーダー起動後のページ単位遅延翻訳はビューポートと同時実行数で制限されます。
- **オリジナルを破壊しない**：PDF ソースファイル、動画ソース、字幕ファイルを改変せず、SRT/VTT への書き戻しも行いません。復元時に翻訳用の要素を取り除き、元のノードとイベントリスナーを維持します。サイト側の再描画でノードやバインディングが置き換わる場合があります。
- **メッセージプロトコル v6**（`src/messaging/messages.ts`）は v5 とバージョン指定のないメッセージも受け付けます。
- **翻訳再開**の対象は Web ページと PDF のタスクです。タブとフレームごとに記録し、タブを閉じると削除します。文字起こしは別に処理します。
- **機密情報**。キーはローカルの拡張機能ストレージかゲートウェイに保存されます。コンテンツスクリプト、ポップアップ、リーダーでは各機能に必要な設定の概要を使います。設定を書き出すと `apiKey` と `headers` は空になります。URL やテンプレートに認証情報を記入しないでください。モデル一覧や利用枠の取得時には、必要に応じて該当サービスにキーを送ります。[プライバシー方針案](docs/store/PRIVACY.md)も参照してください。

## 検証

- 用語、下書き、PDF、字幕、画像の操作については[翻訳手順の検証記録](docs/validation/reading-workflows.md)をご覧ください。
- 通常 CI は Windows 上で `npm ci`、`npm run verify`、`npm run test:contract` を実行します。
- リリース前に GitHub Actions 上で [Browser validation](.github/workflows/browser-validation.yml) を手動実行し、3 ジョブが同じリリース対象コミットを使うことを確認します。Edge と Google Chrome はそれぞれネイティブゲートウェイの登録、翻訳、フェイルオーバー、削除を含む完全なスモークテストを実行します。Firefox は拡張機能を一時読み込みし、ネイティブゲートウェイ経由の翻訳を検証します。各ジョブは独立した Windows ランナーとローカルのテストサービスを使い、プロバイダーのキーや Whisper の重みは不要です。
- ローカルで `npm run smoke` を実行するとテストゲートウェイが一時的に登録・解除されます；完全な Windows ブラウザ検証は上記のホストランナーを優先します。
- 過去のリリース検証と既知のギャップは [4.2 クローズ記録](docs/VALIDATION-4.2.md) を参照してください。

## 既知の制限

- PDF の二段組み / テーブルクラスタリングは依然としてヒューリスティックであり、完璧なレイアウト維持は保証しません；
- 現在 `transcribeStream` に対応する Provider はなく、文字起こしが完了すると字幕がまとめて追加されます。閉じる前に翻訳済みの字幕を対訳 SRT に書き出せます。
- DRM または `captureStream` 不可のメディアはエラーを返してファイル全体のダウンロードを拒否します；DRM によって入口を事前に無効化せず、`tabCapture` やマイク権限も要求しません；
- `subtitleSelectors` はルール駆動のためサイト改修時に追従が必要になります（組み込み YouTube ルールはリリースに合わせて更新）；
- tesseract は既定で `eng` + `chi_sim` のみ同梱します；追加言語パックは Options からダウンロード可能です；
- 「訳文のみモード」では段落全体がプレーンテキストに置換されます（対訳／インラインモードではマークアップ構造を維持）；
- closed Shadow DOM の内部へはアクセスできません（ブラウザの制限）；
- Firefox は一時読み込みに対応し、Native Host 不可時はフォールバックします。Safari、モバイル、AMO ストア公開は 4.2 の対象外です。

## 4.3 候補ロードマップ

4.2 のリリース検証後、以下の項目を 4.3 の候補として検討します。

| 順序 | 対象 | 受入条件 |
|---|---|---|
| 1 | 実 Whisper 結合テスト | 固定短尺音声、ユーザー導入済みの重み、Windows ゲートウェイを使用；バックエンド・モデルバージョン・コマンドを記録し、実文字起こしでタイムスタンプ・バイリンガル cue・終了後クリーンアップを検証。重みがない場合は未検証と明記し、スタブで代替しない。 |
| 2 | `<audio>` 単体字幕バー | 既存の cue スケジューラを再利用；再生・シーク・終了・ソース切り替えをカバーし、既存の動画字幕にリグレッションがないことを確認。 |
| 3 | PDF の複雑なレイアウト | 不規則な段組み、結合セル、複数ページにまたがる表で読み順を確認します。 |

ストリーミング ASR は実際のバックエンドが `transcribeStream` を提供してから着手し、ユーザー起動・マイク権限不要・拡張機能への Whisper 重み非同梱の制約を維持します。
