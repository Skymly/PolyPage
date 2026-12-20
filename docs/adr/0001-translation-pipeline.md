# 翻译管线是唯一的原文→译文 module

Cue 与 stream 曾经各写一份 cache / TM / sanitize / failover，看起来像是为字幕低延迟做的分流。那会让「同一句在网页走 failover、在字幕不走」成为一种会复发的缺陷。

决定抽出 in-process **翻译管线**：网页、PDF、划词、字幕 cue、流式、OCR 二步穿过同一 interface。`immediate` 只跳过 80ms 合并窗。chrome.runtime 上的 `translate` / `translate-cue` / stream port 留作 adapter，不把消息协议收进这一刀。

每个翻译管线实例同时最多执行两个服务请求。即时、普通和混合请求共用该上限。取消只影响已提交的任务，同一页面随后提交的任务可以继续。相同帧的同一流式翻译可有多个订阅者，最后一个订阅者离开时取消请求。

探活和视觉一步单独处理。

`PipelineItem.cacheScope`（可选）只参与翻译缓存 key，不发给 Provider、不进句子 TM。PDF 段落把 `pdf|<fingerprint>|pN|iN|` 放在这里，`text` 只放正文（M-07）。续译 `textHash` 对 `cacheScope+text` 取哈希，与改前 `pdfScopedCacheText` 一致。
