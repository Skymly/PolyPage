# Firefox MV3 差异表（PolyPage 4.2）

对照 `docs/history/PolyPage-4.0.md` §8.2。Chrome / Edge 继续加载 `dist/`；Firefox 临时加载
`dist-firefox/`（`browser_specific_settings.gecko.id = polypage@skymly.com`）。

4.2 在 4.1 安装器键之上要求：隔离 profile + Marionette 临时加载 `dist-firefox/` 后，Options / `host-status` 显示已连接（`protocol === 2`）且至少一笔 native-host 翻译。脚本 `node scripts/firefox-gateway-check.mjs`：完整成功 exit 0；附加组件已加载但网关降级 exit 3；找不到 Firefox exit 2；附加组件没加载 exit 1。完整无头冒烟仍以 Edge 为准。

## 1. API 差异

| 主题 | Chrome / Edge（发行主线） | Firefox MV3 MVP | 4.0 策略 |
|---|---|---|---|
| 命名空间 | `chrome.*` | `browser.*` 与 `chrome.*` 别名 | 代码只写 `chrome.*`，不引入 `browser` polyfill |
| Background | `background.service_worker` + `type: module` | 使用 `background.scripts` 非持久事件页；Firefox 尚不支持扩展 `background.service_worker` | `dist/` 保持 SW；`dist-firefox/` 写成 `scripts: ["background.js"]` + `type: module` |
| Action | `action`（MV3） | 同 MV3 `action`；无 `browserAction` | 只用 `action` |
| Content scripts | `all_frames: true` | 同左 | 保持；顶层 host 黑名单对 iframe 生效 |
| Commands | `commands.suggested_key` | 支持，部分组合需用户在 about:addons 确认 | 保持 `Ctrl+Shift+L` / `Alt+Q` |
| Native Messaging | `allowed_origins` + HKCU Chrome/Edge 键 | `allowed_extensions: ["<gecko.id>"]` + `Software\Mozilla\NativeMessagingHosts` | 安装器已写 Firefox manifest 与 Mozilla 键；**4.2：隔离 profile 进程内 ping + 一笔 translate，失败则 failover** |
| `chrome.runtime.getURL` | 阅读器 / vendor WASM | 同左；worker 路径偶发差异 | PDF 入口在失败时隐藏；见 Options「浏览器兼容」 |
| `webNavigation` | optional_permissions | 权限模型不同，默认关 | 保持可选；未授权则不自动打开 PDF |
| `captureStream` / `MediaRecorder` | Chromium mime（webm/opus） | `mozCaptureStream` + mime 分裂 | 已做 mime 回退；失败返回原因并拒绝下载整段媒体，Popup 保持可见重试入口 |
| `chrome.offscreen` / `sidePanel` / `identity` | Chrome-only | 不存在 | **tesseract：Chrome SW 走 `chrome.offscreen`（`Worker` 不可用时）；Firefox 事件页有 `Worker`，直接 `createWorker`。`sidePanel` / `identity` 仍不使用** |
| `tabCapture` / 麦克风 | 可申请 | 可申请 | **不申请**；ASR 只用元素 `captureStream` |

`121.0` 是本扩展 Firefox 包声明的最低版本。按 [MDN 兼容数据](https://github.com/mdn/browser-compat-data/blob/main/webextensions/manifest/background.json)（2026-12-20 核对），Firefox 自 112 支持 `background.type`，`service_worker` 的 Firefox 支持值仍为 `false`。

## 2. 能力降级

| 能力 | 降级 |
|---|---|
| Native Host | 未注册 Mozilla 键或 `connectNative` 失败 → 视为未安装，走 failover |
| PDF 阅读器 | worker / `getURL` 失败时入口隐藏，不抛未捕获异常 |
| ASR | 无 `captureStream` / `mozCaptureStream`、无可用 MIME 或无音轨时，Popup 提示原因并允许重试，禁止整段文件下载 |
| 本地 Tesseract | 事件页有 `Worker` 时直接 `createWorker`；两者都没有则入口置灰（Chrome SW 另走 offscreen） |
| 网关视觉 / ASR | `protocol < 2` 或 capabilities 缺字段 → 入口置灰 |

## 3. 加载步骤（手动）

1. `npm run build`（同时产出 `dist/` 与 `dist-firefox/`）
2. Firefox `about:debugging` → 此 Firefox → 临时载入附加组件 → 选 `dist-firefox/manifest.json`
3. 打开任意 http(s) 页面，验证六模式与划词
4. Native Host / PDF / ASR 若置灰，对照上表，不要当作崩溃

固定扩展 ID：`polypage@skymly.com`（供日后 Native Messaging `allowed_extensions`）。

## 4. 可选主机权限

Firefox 把 `host_permissions`（本扩展是 `<all_urls>`）当可选授予，用户可在
about:addons 撤销。`content_scripts` 的 `http://*/*` / `https://*/*` 依赖该主机
访问；撤销后脚本不再注入，网页翻译和划词不可用。这是浏览器模型，不是崩溃。
PolyPage 不会自动再申请。`about:debugging` 临时加载通常在该会话授予主机访问。
`firefox-gateway-check.mjs` 不覆盖用户撤销主机权限的路径。

## 5. 隔离验证

- `npm run firefox:gateway -- --missing` 使用随机的未安装主机，要求备用端点恰好收到一次翻译、Options 显示原因，预期为 `fallbackVerified=true`、退出码 3。
- `npm run firefox:gateway -- --fixture-host`（Windows）只在新建的测试进程内模拟 Mozilla 测试主机的注册表读取。Firefox 仍校验 `allowed_extensions`，由 `connectNative` 启动发布版网关。测试同时核查独立日志、协议 2、Options 提示、目标译文和回环请求数。此模式依赖 Firefox 内部模块，版本变更可能需要同步调整。安装器与注册表写入另在可丢弃的 Windows CI 环境验证。
- 在 `--missing` 后加 `--offline-ocr --storage-probe`，验证内置 OCR 和内容脚本凭据隔离。`--check-packs` 会联网下载四个可选语言包并比对识别 Worker 内的文件；测试数据随临时配置清除。
- `node scripts/firefox-gateway-check.mjs --missing --offline-pdf` 在临时配置中停用翻译服务，打开本地合成 PDF，检查中文字符映射、纯图片页、页边过滤和四种旋转角度的读序与定位框。结果见 `SUMMARY.pdf`；后续网关降级检查仍应退出 3。Edge 端用 `node scripts/pdf-layout-check.mjs` 检查相同样本。
