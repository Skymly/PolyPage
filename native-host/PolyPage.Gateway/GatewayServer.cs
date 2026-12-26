using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using PolyPage.Gateway.Backends;

namespace PolyPage.Gateway;

/// <summary>
/// JSON-RPC 2.0 dispatcher (spec 2.0 §5.2): ping / capabilities / translate /
/// translate.stream / cancel / backends.list / health.
///
/// Reads and writes run on independent tasks over a serialized write queue so
/// stdio never deadlocks (spec 2.0 §5.4 item 2).
/// </summary>
public sealed class GatewayServer
{
    public const string Name = "PolyPage Gateway";
    public const string Version = "4.2.1";
    public const int ProtocolVersion = 2;
    public const int DefaultMaxBinaryBytes = 32 * 1024 * 1024;
    public const int MaxInflightTransfers = 16;
    public static readonly TimeSpan TransferTtl = TimeSpan.FromMinutes(2);

    private readonly IReadOnlyDictionary<string, IGatewayBackend> _backends;
    private readonly string _defaultBackendId;
    private readonly GatewayLog _log;
    private readonly Dictionary<long, CancellationTokenSource> _pending = new();
    private readonly Dictionary<string, BinaryTransfer> _transfers = new();
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly int _maxBinaryBytes;
    private readonly TimeProvider _clock;

    private sealed class BinaryTransfer
    {
        public required string Mime { get; init; }
        public required int Total { get; init; }
        public string? Sha256 { get; set; }
        public Dictionary<int, byte[]> Parts { get; } = new();
        public byte[]? Assembled { get; set; }
        public DateTimeOffset LastUtc { get; set; }
        public bool Failed { get; set; }
        public bool Busy { get; set; }
        public long ReceivedBytes { get; set; }
    }

    public GatewayServer(IEnumerable<IGatewayBackend> backends, string defaultBackendId, GatewayLog log,
        int maxBinaryBytes = DefaultMaxBinaryBytes, TimeProvider? clock = null)
    {
        _backends = backends.ToDictionary(b => b.Id, b => b);
        _defaultBackendId = defaultBackendId;
        _log = log;
        _clock = clock ?? TimeProvider.System;
        _maxBinaryBytes = maxBinaryBytes > 0 ? maxBinaryBytes : DefaultMaxBinaryBytes;
    }

    public async Task RunAsync(Stream input, Stream output, CancellationToken ct)
    {
        _log.Info($"gateway started (version {Version}, backends: {string.Join(",", _backends.Keys)})");
        using var runCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var runToken = runCts.Token;
        var handlers = new List<Task>();
        while (!runToken.IsCancellationRequested)
        {
            byte[]? frame;
            try
            {
                frame = await NativeMessaging.ReadFrameAsync(input, runToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (InvalidDataException e)
            {
                // Malformed length / truncated payload: stream is desynced, so
                // emit ParseError then stop. Do not keep reading (M-74).
                _log.Error($"frame read failed: {e.Message}");
                try
                {
                    await WriteAsync(output, JsonRpc.Fail(null, JsonRpc.ParseError, $"解析失败: {e.Message}"), CancellationToken.None);
                }
                catch
                {
                    /* stdout already gone */
                }
                runCts.Cancel();
                break;
            }
            catch (Exception e)
            {
                _log.Error($"frame read failed: {e.Message}");
                runCts.Cancel();
                break;
            }
            if (frame is null)
            {
                // Browser closed stdin — cancel in-flight RPC / whisper (M-74).
                runCts.Cancel();
                break;
            }

            JsonElement root;
            try
            {
                root = JsonSerializer.Deserialize<JsonElement>(frame);
            }
            catch (JsonException)
            {
                await WriteAsync(output, JsonRpc.Fail(null, JsonRpc.ParseError, "请求 JSON 解析失败"), runToken);
                continue;
            }
            JsonRpcRequest? request;
            try { request = root.Deserialize<JsonRpcRequest>(); }
            catch (JsonException) { request = null; }
            if (request is not { Valid: true })
            {
                await WriteAsync(output, JsonRpc.Fail(null, JsonRpc.InvalidRequest, "需要单个 JSON-RPC 2.0 请求"), runToken);
                continue;
            }
            // Register the cancellation scope BEFORE dispatch so a `cancel`
            // arriving right after the request always finds it (spec §5.2).
            long requestId = request.Id.ValueKind == JsonValueKind.Number ? request.Id.GetInt64() : 0;
            CancellationTokenSource? requestCts = null;
            if (!request.IsNotification && requestId != 0)
            {
                requestCts = CancellationTokenSource.CreateLinkedTokenSource(runToken);
                lock (_pending) _pending[requestId] = requestCts;
            }

            // binary.chunk mutates in-memory transfers; run it on the reader
            // loop so a following transcribe/translate.image in the same stdin
            // burst cannot race past an incomplete assemble (M-70/M-72 CI).
            handlers.RemoveAll(t => t.IsCompleted);
            if (request.Method is "binary.chunk" or "binary.release" or "cancel")
            {
                await HandleAsync(output, request, requestId, requestCts, runToken);
            }
            else
            {
                handlers.Add(Task.Run(() => HandleAsync(output, request, requestId, requestCts, runToken), CancellationToken.None));
            }
        }
        try
        {
            await Task.WhenAll(handlers);
        }
        catch
        {
            // individual handler failures already produced JSON-RPC errors
        }
        _log.Info("gateway exiting");
    }

    private async Task HandleAsync(
        Stream output,
        JsonRpcRequest request,
        long requestId,
        CancellationTokenSource? requestCts,
        CancellationToken globalCt)
    {
        var ct = requestCts?.Token ?? globalCt;
        try
        {
            JsonRpcResponse response;
            try
            {
                response = await DispatchAsync(request, output, ct);
            }
            catch (OperationCanceledException)
            {
                response = JsonRpc.Fail(request.Id, RpcCodes.Aborted, "请求已取消");
            }
            catch (GatewayBackendException e)
            {
                _log.Warn($"{request.Method} failed: [{e.RpcCode}] {e.Message}");
                response = JsonRpc.Fail(request.Id, e.RpcCode, e.Message);
            }
            catch (Exception e) when (e is not OutboundFrameTooLargeException)
            {
                _log.Error($"{request.Method} crashed: {e.GetType().Name}");
                response = JsonRpc.Fail(request.Id, JsonRpc.InternalError, "网关处理失败，请检查后端配置");
            }
            if (!request.IsNotification) await WriteAsync(output, response, ct);
        }
        catch (OutboundFrameTooLargeException e)
        {
            // The transport rejected the entire frame before writing its prefix.
            // This also covers a single oversized translate.delta notification.
            var canSplit = request.Method == "translate" && request.Params.ValueKind == JsonValueKind.Object &&
                request.Params.TryGetProperty("texts", out var texts) && texts.ValueKind == JsonValueKind.Array &&
                texts.GetArrayLength() > 1;
            var message = e.Message + (canSplit ? "，请拆分批次后重试" : "，此请求无法拆分，请缩短输入或限制后端输出");
            var failure = JsonRpc.Fail(request.Id, RpcCodes.Config, message, new
            {
                kind = "response_too_large", maxBytes = NativeMessaging.MaxMessageBytes,
                actualBytes = e.ActualBytes, canSplit,
            });
            // An exceptionally large string ID may itself exceed the reply budget.
            if (request.Id.ValueKind == JsonValueKind.String &&
                JsonRpc.SerializeResponse(failure).Length > NativeMessaging.MaxMessageBytes)
                failure.Id = null;
            await WriteAsync(output, failure, ct);
        }
        finally
        {
            if (requestCts is not null)
            {
                lock (_pending)
                {
                    if (_pending.GetValueOrDefault(requestId) == requestCts) _pending.Remove(requestId);
                }
                requestCts.Dispose();
            }
        }
    }

    private async Task<JsonRpcResponse> DispatchAsync(
        JsonRpcRequest request, Stream output, CancellationToken ct)
    {
        switch (request.Method)
        {
            case "ping":
                return JsonRpc.Ok(request.Id, new
                {
                    protocol = ProtocolVersion,
                    name = Name,
                    version = Version,
                    runtime = Environment.Version.ToString(),
                });

            case "capabilities":
            {
                var selectedBackend = ResolveBackend(request.Params);
                var selectedCaps = selectedBackend.Capabilities;
                return JsonRpc.Ok(request.Id, new
                {
                    name = Name,
                    version = Version,
                    protocol = ProtocolVersion,
                    backend = selectedBackend.Id,
                    backends = _backends.Keys.ToArray(),
                    supportsStreaming = selectedCaps.SupportsStreaming,
                    supportsVision = selectedCaps.SupportsVision,
                    supportsAsr = selectedCaps.SupportsAsr,
                    asrInputFormats = selectedCaps.AsrInputFormats,
                    supportsText = selectedCaps.SupportsText,
                    maxBinaryBytes = _maxBinaryBytes,
                    maxBatchItems = selectedCaps.MaxBatchItems,
                    maxBatchChars = selectedCaps.MaxBatchChars,
                });
            }

            case "backends.list":
                return JsonRpc.Ok(request.Id, new
                {
                    backends = _backends.Values
                        .Select(b => new BackendInfo(b.Id, b.Name, b.Kind))
                        .ToArray(),
                });

            case "health":
            {
                var results = new List<object>();
                foreach (var backend in _backends.Values)
                {
                    var health = await backend.ProbeAsync(ct);
                    results.Add(new { id = backend.Id, kind = backend.Kind, ok = health.Ok, detail = health.Detail });
                }
                return JsonRpc.Ok(request.Id, new { backends = results });
            }

            case "translate":
                return await HandleTranslateAsync(request, ct);

            case "translate.stream":
                return await HandleTranslateStreamAsync(request, output, ct);

            case "cancel":
            {
                var targetId = GetLong(request.Params, "id");
                if (targetId is { } tid)
                {
                    lock (_pending) _pending.GetValueOrDefault(tid)?.Cancel();
                }
                return JsonRpc.Ok(request.Id, new { ok = true });
            }

            case "binary.chunk":
                return HandleBinaryChunk(request);

            case "binary.release":
                var releasedId = GetString(request.Params, "transferId")
                    ?? throw new GatewayBackendException(JsonRpc.InvalidParams, "binary.release 需要 transferId");
                lock (_transfers) _transfers.Remove(releasedId);
                return JsonRpc.Ok(request.Id, new { ok = true });

            case "translate.image":
            case "transcribe":
                return await HandleMediaAsync(request, ct);

            default:
                throw new GatewayBackendException(JsonRpc.MethodNotFound, $"未知方法: {request.Method}");
        }
    }

    private IGatewayBackend ResolveBackend(JsonElement? paramsElement)
    {
        var requested = GetString(paramsElement, "backend");
        var id = string.IsNullOrWhiteSpace(requested) ? _defaultBackendId : requested;
        if (!_backends.TryGetValue(id, out var backend))
        {
            throw new GatewayBackendException(RpcCodes.Config,
                $"未知后端 \"{id}\"（可用: {string.Join(", ", _backends.Keys)}）");
        }
        return backend;
    }

    private static TranslateContext TextContext(JsonElement? parameters)
    {
        return new TranslateContext(
            GetString(parameters, "source") ?? "auto",
            GetString(parameters, "target") ?? "zh-CN",
            GetString(parameters, "documentTitle") ?? "",
            GetString(parameters, "section") ?? "",
            GetString(parameters, "glossary") ?? "");
    }

    private async Task<JsonRpcResponse> HandleTranslateAsync(
        JsonRpcRequest request, CancellationToken ct)
    {
        var backend = ResolveBackend(request.Params);
        var texts = GetStringArray(request.Params, "texts")
            ?? throw new GatewayBackendException(JsonRpc.InvalidParams, "translate 需要 texts 数组");
        ValidateBatch(backend, texts);

        var ctx = TextContext(request.Params);
        var translated = await backend.TranslateAsync(texts, ctx, ct);
        return JsonRpc.Ok(request.Id, new { translations = translated, backend = backend.Id });
    }

    private async Task<JsonRpcResponse> HandleTranslateStreamAsync(
        JsonRpcRequest request, Stream output, CancellationToken ct)
    {
        var backend = ResolveBackend(request.Params);
        var text = GetString(request.Params, "text")
            ?? throw new GatewayBackendException(JsonRpc.InvalidParams, "translate.stream 需要 text");
        var ctx = TextContext(request.Params);
        var stream = backend.StreamAsync(text, ctx, ct);
        if (stream is null)
        {
            // Fallback: one-shot translate returned as a single delta.
            var single = await backend.TranslateAsync(new[] { text }, ctx, ct);
            var full = single.Length > 0 ? single[0] : "";
            if (!request.IsNotification)
                await WriteAsync(output, null, ct, notification: ("translate.delta", new { id = request.Id, delta = full }));
            return JsonRpc.Ok(request.Id, new { translation = full, backend = backend.Id });
        }

        var accumulated = new StringBuilder();
        await foreach (var delta in stream.WithCancellation(ct))
        {
            accumulated.Append(delta);
            if (!request.IsNotification)
                await WriteAsync(output, null, ct, notification: ("translate.delta", new { id = request.Id, delta }));
        }
        return JsonRpc.Ok(request.Id, new { translation = accumulated.ToString(), backend = backend.Id });
    }

    private JsonRpcResponse HandleBinaryChunk(JsonRpcRequest request)
    {
        var transferId = GetString(request.Params, "transferId")
            ?? throw new GatewayBackendException(JsonRpc.InvalidParams, "binary.chunk 需要 transferId");
        var index = GetInt(request.Params, "index")
            ?? throw new GatewayBackendException(JsonRpc.InvalidParams, "binary.chunk 需要 index");
        var total = GetInt(request.Params, "total")
            ?? throw new GatewayBackendException(JsonRpc.InvalidParams, "binary.chunk 需要 total");
        var mime = GetString(request.Params, "mime") ?? "application/octet-stream";
        var data = GetString(request.Params, "data") ?? "";
        var sha256 = GetString(request.Params, "sha256");
        if (total <= 0 || index < 0 || index >= total)
        {
            throw new GatewayBackendException(JsonRpc.InvalidParams, "binary.chunk 的 index/total 无效");
        }
        byte[] part;
        try
        {
            part = Convert.FromBase64String(data);
        }
        catch (FormatException)
        {
            throw new GatewayBackendException(RpcCodes.Config, "binary.chunk data 不是合法 Base64");
        }

        BinaryTransfer transfer;
        lock (_transfers)
        {
            PurgeExpiredTransfersLocked();
            if (!_transfers.TryGetValue(transferId, out transfer!))
            {
                if (_transfers.Count >= MaxInflightTransfers)
                {
                    var expired = _transfers.Where(pair => pair.Value.Failed && !pair.Value.Busy)
                        .OrderBy(pair => pair.Value.LastUtc).Select(pair => pair.Key).FirstOrDefault();
                    if (expired is null)
                        throw new GatewayBackendException(RpcCodes.Config,
                            $"同时进行的 binary.chunk 传输超过上限（{MaxInflightTransfers}）");
                    _transfers.Remove(expired);
                }
                transfer = new BinaryTransfer { Mime = mime, Total = total };
                _transfers[transferId] = transfer;
            }
            if (transfer.Total != total)
            {
                throw new GatewayBackendException(RpcCodes.Config, "binary.chunk total 与已有传输不一致");
            }
            if (transfer.Assembled is not null || transfer.Parts.ContainsKey(index))
            {
                throw new GatewayBackendException(RpcCodes.Config, "binary.chunk 重复 index");
            }
            var nextBytes = transfer.ReceivedBytes + part.Length;
            if (nextBytes > _maxBinaryBytes)
            {
                _transfers.Remove(transferId);
                throw new GatewayBackendException(RpcCodes.Config,
                    $"拼装中二进制超过上限（{nextBytes} > {_maxBinaryBytes}）");
            }
            transfer.Parts[index] = part;
            transfer.ReceivedBytes = nextBytes;
            transfer.LastUtc = _clock.GetUtcNow();
            if (!string.IsNullOrWhiteSpace(sha256)) transfer.Sha256 = sha256;
            if (transfer.Parts.Count < transfer.Total)
            {
                return JsonRpc.Ok(request.Id, new { transferId, received = transfer.Parts.Count, total = transfer.Total, complete = false });
            }
            var assembled = new byte[transfer.Parts.OrderBy(p => p.Key).Sum(p => p.Value.Length)];
            var offset = 0;
            foreach (var kv in transfer.Parts.OrderBy(p => p.Key))
            {
                Buffer.BlockCopy(kv.Value, 0, assembled, offset, kv.Value.Length);
                offset += kv.Value.Length;
            }
            if (assembled.Length > _maxBinaryBytes)
            {
                _transfers.Remove(transferId);
                throw new GatewayBackendException(RpcCodes.Config,
                    $"拼装后二进制超过上限（{assembled.Length} > {_maxBinaryBytes}）");
            }
            if (!string.IsNullOrWhiteSpace(transfer.Sha256))
            {
                var hex = Convert.ToHexString(SHA256.HashData(assembled)).ToLowerInvariant();
                if (!string.Equals(hex, transfer.Sha256, StringComparison.OrdinalIgnoreCase))
                {
                    _transfers.Remove(transferId);
                    throw new GatewayBackendException(RpcCodes.Config, "binary.chunk sha256 校验失败");
                }
            }
            transfer.Assembled = assembled;
            transfer.Parts.Clear();
            return JsonRpc.Ok(request.Id, new
            {
                transferId,
                received = total,
                total,
                complete = true,
                bytes = assembled.Length,
                sha256 = transfer.Sha256 ?? Convert.ToHexString(SHA256.HashData(assembled)).ToLowerInvariant(),
                mime = transfer.Mime,
            });
        }
    }

    private async Task<JsonRpcResponse> HandleMediaAsync(JsonRpcRequest request, CancellationToken ct)
    {
        var transferId = GetString(request.Params, "transferId");
        if (string.IsNullOrWhiteSpace(transferId))
        {
            if (request.Method == "transcribe")
                throw new GatewayBackendException(JsonRpc.InvalidParams, "transcribe 需要 transferId（音频必须分块上传）");
            var dataUrl = GetString(request.Params, "dataUrl")
                ?? throw new GatewayBackendException(JsonRpc.InvalidParams, "translate.image 需要 transferId 或 dataUrl");
            var (image, mime) = DecodeDataUrl(dataUrl);
            return await HandleTranslateImageAsync(request, image, mime, ct);
        }
        BinaryTransfer transfer;
        lock (_transfers)
        {
            PurgeExpiredTransfersLocked();
            if (!_transfers.TryGetValue(transferId, out transfer!) || transfer.Assembled is null)
                throw new GatewayBackendException(RpcCodes.Config, "未知或未完成的 transferId");
            if (transfer.Busy) throw new GatewayBackendException(RpcCodes.Config, "传输正在处理中");
            transfer.Busy = true;
        }
        var success = false;
        try
        {
            var response = request.Method == "transcribe"
                ? await HandleTranscribeAsync(request, transfer.Assembled, transfer.Mime, ct)
                : await HandleTranslateImageAsync(request, transfer.Assembled, transfer.Mime, ct);
            success = true;
            return response;
        }
        finally
        {
            lock (_transfers)
            {
                if (_transfers.GetValueOrDefault(transferId) == transfer)
                {
                    if (success || ct.IsCancellationRequested) _transfers.Remove(transferId);
                    else
                    {
                        transfer.Busy = false;
                        transfer.Failed = true;
                        transfer.LastUtc = _clock.GetUtcNow();
                    }
                }
            }
        }
    }

    private async Task<JsonRpcResponse> HandleTranslateImageAsync(JsonRpcRequest request, byte[] bytes, string mime, CancellationToken ct)
    {
        var backend = ResolveBackend(request.Params);
        var source = GetString(request.Params, "source") ?? "auto";
        var target = GetString(request.Params, "target") ?? "zh-CN";
        var result = await backend.TranslateImageAsync(bytes, mime, new TranslateContext(source, target), ct);
        if (result is null)
        {
            throw new GatewayBackendException(RpcCodes.Config, $"后端 \"{backend.Id}\" 不支持视觉翻译");
        }
        return JsonRpc.Ok(request.Id, new
        {
            segments = result.Segments.Select(s => new { text = s.Text, translation = s.Translation }).ToArray(),
            backend = backend.Id,
        });
    }

    private async Task<JsonRpcResponse> HandleTranscribeAsync(JsonRpcRequest request, byte[] bytes, string mime, CancellationToken ct)
    {
        var backend = ResolveBackend(request.Params);
        if (GetString(request.Params, "dataUrl") is not null)
        {
            throw new GatewayBackendException(JsonRpc.InvalidParams, "transcribe 不接受内联音频");
        }
        var source = GetString(request.Params, "source") ?? "auto";
        var target = GetString(request.Params, "target") ?? "zh-CN";
        var hint = GetString(request.Params, "languageHint");
        var ctx = new TranslateContext(hint ?? source, target);
        var result = await backend.TranscribeAsync(bytes, mime, ctx, ct);
        if (result is null)
        {
            throw new GatewayBackendException(RpcCodes.Config, $"后端 \"{backend.Id}\" 不支持转写");
        }
        return JsonRpc.Ok(request.Id, new
        {
            text = result.Text,
            segments = result.Segments?.Select(s => new { start = s.Start, end = s.End, text = s.Text }).ToArray(),
            backend = backend.Id,
        });
    }

    private void PurgeExpiredTransfersLocked()
    {
        var cutoff = _clock.GetUtcNow() - TransferTtl;
        var stale = _transfers.Where(kv => !kv.Value.Busy && kv.Value.LastUtc <= cutoff).Select(kv => kv.Key).ToList();
        foreach (var id in stale) _transfers.Remove(id);
    }

    private (byte[] bytes, string mime) DecodeDataUrl(string dataUrl)
    {
        var comma = dataUrl.IndexOf(',');
        var header = comma >= 0 ? dataUrl[..comma] : "";
        var payload = comma >= 0 ? dataUrl[(comma + 1)..] : dataUrl;
        var mime = "image/png";
        var start = header.IndexOf(':');
        var end = header.IndexOf(';');
        if (start >= 0 && end > start) mime = header[(start + 1)..end];
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(payload);
        }
        catch (FormatException)
        {
            throw new GatewayBackendException(RpcCodes.Config, "dataUrl 不是合法 Base64");
        }
        if (bytes.Length > _maxBinaryBytes)
        {
            throw new GatewayBackendException(RpcCodes.Config, $"内联图片超过上限（{bytes.Length} > {_maxBinaryBytes}）");
        }
        return (bytes, mime);
    }

    private static void ValidateBatch(IGatewayBackend backend, IReadOnlyList<string> texts)
    {
        var caps = backend.Capabilities;
        if (texts.Count > caps.MaxBatchItems)
        {
            throw new GatewayBackendException(RpcCodes.Config,
                $"批量超过后端上限（{texts.Count} > {caps.MaxBatchItems} 条），请在扩展侧预切分");
        }
        var chars = texts.Sum(t => t.Length);
        if (chars > caps.MaxBatchChars)
        {
            throw new GatewayBackendException(RpcCodes.Config,
                $"批量字符数超过后端上限（{chars} > {caps.MaxBatchChars}），请在扩展侧预切分");
        }
    }

    private async Task WriteAsync(
        Stream output,
        JsonRpcResponse? response,
        CancellationToken ct,
        (string method, object payload)? notification = null)
    {
        await _writeLock.WaitAsync(CancellationToken.None);
        try
        {
            byte[] payload;
            if (notification is { } n)
            {
                payload = JsonSerializer.SerializeToUtf8Bytes(new
                {
                    jsonrpc = "2.0",
                    method = n.method,
                    @params = n.payload,
                }, JsonRpc.Options);
            }
            else
            {
                payload = JsonRpc.SerializeResponse(response!);
            }
            await NativeMessaging.WriteFrameAsync(output, payload, CancellationToken.None);
        }
        finally
        {
            _writeLock.Release();
        }
    }

    /* ------------------------------- param helpers ------------------------------ */

    private static string? GetString(JsonElement? element, string name)
    {
        if (element is not { } el || el.ValueKind != JsonValueKind.Object) return null;
        return el.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString()
            : null;
    }

    private static int? GetInt(JsonElement? element, string name)
    {
        if (element is not { } el || el.ValueKind != JsonValueKind.Object) return null;
        if (!el.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Number) return null;
        return v.TryGetInt32(out var i) ? i : null;
    }

    private static long? GetLong(JsonElement? element, string name)
    {
        if (element is not { } el || el.ValueKind != JsonValueKind.Object) return null;
        if (!el.TryGetProperty(name, out var v)) return null;
        if (v.ValueKind != JsonValueKind.Number || !v.TryGetInt64(out var value))
            throw new GatewayBackendException(JsonRpc.InvalidParams, $"{name} 需要整数");
        return value;
    }

    private static List<string>? GetStringArray(JsonElement? element, string name)
    {
        if (element is not { } el || el.ValueKind != JsonValueKind.Object) return null;
        if (!el.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Array) return null;
        var list = new List<string>();
        foreach (var item in v.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) return null;
            list.Add(item.GetString() ?? "");
        }
        return list;
    }
}
