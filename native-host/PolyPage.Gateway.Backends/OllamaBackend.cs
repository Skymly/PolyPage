using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;

namespace PolyPage.Gateway.Backends;

/// <summary>Configuration for the Ollama (OpenAI-compatible) backend.</summary>
public sealed class OllamaBackendConfig
{
    public string Id { get; set; } = "ollama";
    public string Name { get; set; } = "Ollama (local)";
    public string BaseUrl { get; set; } = "http://localhost:11434";
    /// <summary>Model name; empty means "first model reported by /api/tags".</summary>
    public string Model { get; set; } = "";
    public string ApiKey { get; set; } = "";
    public int TimeoutMs { get; set; } = 180000;
    /// <summary>4.0: model can accept image_url content (spec 4.0 §6.3).</summary>
    public bool SupportsVision { get; set; }
}

/// <summary>
/// Ollama backend (spec 2.0 §5.4 item 4): calls the OpenAI-compatible
/// /v1/chat/completions endpoint of a locally running Ollama server.
/// Supports SSE streaming.
/// </summary>
public sealed class OllamaBackend : IGatewayBackend
{
    private static readonly HttpClient Http = new() { Timeout = System.Threading.Timeout.InfiniteTimeSpan };

    private readonly OllamaBackendConfig _config;
    private string? _discoveredModel;

    public OllamaBackend(OllamaBackendConfig config) => _config = config;

    public string Id => _config.Id;
    public string Name => _config.Name;
    public string Kind => "ollama";
    public BackendCapabilities Capabilities =>
        new(SupportsStreaming: true, MaxBatchItems: 10, MaxBatchChars: 6000, SupportsVision: _config.SupportsVision);

    public async Task<string[]> TranslateAsync(IReadOnlyList<string> texts, TranslateContext ctx, CancellationToken ct)
    {
        if (texts.Count == 0) return Array.Empty<string>();
        using var deadline = StartDeadline(ct);
        try
        {
            return await TranslateBatchAsync(texts, ctx, deadline.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw TimeoutError(); }
    }

    private CancellationTokenSource StartDeadline(CancellationToken ct)
    {
        var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(_config.TimeoutMs);
        return deadline;
    }

    private GatewayBackendException TimeoutError() =>
        new(RpcCodes.Timeout, $"Ollama 请求超时（{_config.TimeoutMs}ms）");

    private async Task<string[]> TranslateBatchAsync(IReadOnlyList<string> texts, TranslateContext ctx, CancellationToken ct)
    {
        var userContent = BuildBatchPrompt(texts, ctx);
        var reply = await ChatAsync(userContent, ct);
        var parsed = TemplateHelper.ParseBatchTranslation(reply, texts.Count);
        if (parsed is null)
        {
            // Retry item-by-item for robustness with smaller local models.
            if (texts.Count <= 6)
            {
                var single = new List<string>();
                foreach (var text in texts)
                {
                    var one = await ChatAsync(BuildSinglePrompt(text, ctx), ct);
                    var parsedSingle = TemplateHelper.ParseBatchTranslation(one, 1);
                    if (parsedSingle is null || parsedSingle.Length != 1 || parsedSingle[0].Trim().Length == 0)
                    {
                        throw new GatewayBackendException(
                            RpcCodes.InvalidResponse,
                            "Ollama 单条结果无法解析");
                    }
                    single.Add(parsedSingle[0].Trim());
                }
                return single.ToArray();
            }
            throw new GatewayBackendException(RpcCodes.InvalidResponse,
                $"Ollama 批量结果无法解析（期望 {texts.Count} 条）");
        }
        return parsed;
    }

    public IAsyncEnumerable<string>? StreamAsync(string text, TranslateContext ctx, CancellationToken ct)
    {
        return ChatStreamAsync(BuildSinglePrompt(text, ctx), ct);
    }

    public async Task<ImageTranslateResult?> TranslateImageAsync(byte[] image, string mime, TranslateContext ctx, CancellationToken ct)
    {
        if (!_config.SupportsVision) return null;
        var dataUrl = $"data:{mime};base64,{Convert.ToBase64String(image)}";
        var prompt =
            $"You are an OCR + translation engine. Extract ALL visible text fragments from this image, in reading order. " +
            $"Translate every fragment from {ctx.Source} to {ctx.Target}. " +
            "Respond with ONLY a JSON array: [{\"text\":\"original\",\"translation\":\"translated\"}]";
        using var deadline = StartDeadline(ct);
        string reply;
        try { reply = await ChatVisionAsync(prompt, dataUrl, deadline.Token); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw TimeoutError(); }
        var segments = ParseVisionSegments(reply);
        return new ImageTranslateResult(segments);
    }

    public async Task<BackendHealth> ProbeAsync(CancellationToken ct)
    {
        try
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(3000);
            _ = await DiscoverModelAsync(timeoutCts.Token);
            var origin = new Uri(_config.BaseUrl).GetLeftPart(UriPartial.Authority).Split('@').Last();
            return new BackendHealth(true, $"Ollama 在线 ({origin})");
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (GatewayBackendException e)
        {
            return new BackendHealth(false, e.Message);
        }
        catch (Exception)
        {
            return new BackendHealth(false, "无法连接 Ollama，请检查地址及服务状态");
        }
    }

    /* --------------------------------- helpers --------------------------------- */

    private static string ReferenceText(TranslateContext ctx)
    {
        var notes = new StringBuilder();
        if (ctx.DocumentTitle.Length > 0 || ctx.Section.Length > 0)
        {
            notes.Append("Reference labels (for word sense only): ");
            notes.AppendLine(JsonSerializer.Serialize(new { title = ctx.DocumentTitle, section = ctx.Section }));
        }
        if (ctx.Glossary.Length > 0) notes.AppendLine(ctx.Glossary);
        return notes.ToString();
    }

    private static string BuildSinglePrompt(string text, TranslateContext ctx) =>
        ReferenceText(ctx) + $"Translate the following text from {ctx.Source} to {ctx.Target}. Output ONLY the translation:\n\n{text}";

    private static string BuildBatchPrompt(IReadOnlyList<string> texts, TranslateContext ctx)
    {
        var sb = new StringBuilder(ReferenceText(ctx));
        sb.AppendLine($"Translate the following {texts.Count} texts from {ctx.Source} to {ctx.Target}.");
        sb.AppendLine($"Return ONLY a JSON array of exactly {texts.Count} translated strings, in the same order. Do not output anything else.");
        sb.AppendLine();
        for (var i = 0; i < texts.Count; i++) sb.AppendLine($"{i + 1}) {texts[i]}");
        return sb.ToString();
    }

    private async Task<string> ResolveModelAsync(CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(_config.Model)) return _config.Model;
        return _discoveredModel ??= await DiscoverModelAsync(ct);
    }

    private HttpRequestMessage CreateRequest(HttpMethod method, string path)
    {
        var request = new HttpRequestMessage(method, $"{_config.BaseUrl.TrimEnd('/')}{path}");
        if (!string.IsNullOrWhiteSpace(_config.ApiKey))
            request.Headers.Authorization = new("Bearer", _config.ApiKey);
        return request;
    }

    private async Task<string> DiscoverModelAsync(CancellationToken ct)
    {
        try
        {
            using var request = CreateRequest(HttpMethod.Get, "/api/tags");
            using var res = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            if (!res.IsSuccessStatusCode)
            {
                var code = ClassifyStatus((int)res.StatusCode);
                var detail = code == RpcCodes.Auth ? "认证失败" : "模型发现失败";
                throw new GatewayBackendException(code, $"Ollama {detail} (HTTP {(int)res.StatusCode})");
            }
            using var doc = JsonDocument.Parse(await HttpContentLimits.ReadBoundedStringAsync(res.Content, ct));
            var models = doc.RootElement.GetProperty("models");
            if (models.GetArrayLength() == 0)
                throw new GatewayBackendException(RpcCodes.Config, "Ollama 模型列表为空，请安装模型或在 gateway.json 中指定 model");
            var name = models[0].GetProperty("name").GetString();
            if (string.IsNullOrWhiteSpace(name))
                throw new GatewayBackendException(RpcCodes.InvalidResponse, "Ollama 模型列表无效");
            return name;
        }
        catch (HttpRequestException e)
        {
            throw new GatewayBackendException(RpcCodes.Network, "无法连接 Ollama，请检查地址及服务状态", e);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException)
        {
            throw new GatewayBackendException(RpcCodes.InvalidResponse, "Ollama 模型列表无效", e);
        }
    }

    private HttpRequestMessage BuildRequest(string model, string userContent, bool stream)
    {
        var body = new Dictionary<string, object?>
        {
            ["model"] = model,
            ["stream"] = stream,
            ["temperature"] = 0.2,
            ["messages"] = new object[]
            {
                new Dictionary<string, string>
                {
                    ["role"] = "system",
                    ["content"] = "You are a professional translation engine. Output ONLY translations.",
                },
                new Dictionary<string, string> { ["role"] = "user", ["content"] = userContent },
            },
        };
        var req = CreateRequest(HttpMethod.Post, "/v1/chat/completions");
        req.Content = JsonContent.Create(body);
        return req;
    }

    private async Task<string> ChatVisionAsync(string prompt, string dataUrl, CancellationToken ct)
    {
        var model = await ResolveModelAsync(ct);
        var body = new Dictionary<string, object?>
        {
            ["model"] = model,
            ["stream"] = false,
            ["temperature"] = 0.2,
            ["messages"] = new object[]
            {
                new Dictionary<string, object?>
                {
                    ["role"] = "user",
                    ["content"] = new object[]
                    {
                        new Dictionary<string, string> { ["type"] = "text", ["text"] = prompt },
                        new Dictionary<string, object?>
                        {
                            ["type"] = "image_url",
                            ["image_url"] = new Dictionary<string, string> { ["url"] = dataUrl },
                        },
                    },
                },
            },
        };
        using var req = CreateRequest(HttpMethod.Post, "/v1/chat/completions");
        req.Content = JsonContent.Create(body);
        try
        {
            using var res = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
            if (!res.IsSuccessStatusCode)
            {
                throw new GatewayBackendException(ClassifyStatus((int)res.StatusCode),
                    $"Ollama 视觉请求失败 (HTTP {(int)res.StatusCode})");
            }
            return ParseChatContent(
                await HttpContentLimits.ReadBoundedStringAsync(res.Content, ct),
                "Ollama 视觉");
        }
        catch (HttpRequestException e)
        {
            throw new GatewayBackendException(RpcCodes.Network, "无法连接 Ollama，请检查地址及服务状态", e);
        }
    }

    private static IReadOnlyList<ImageSegment> ParseVisionSegments(string reply)
    {
        var trimmed = reply.Trim();
        if (trimmed.StartsWith("```"))
        {
            var firstNl = trimmed.IndexOf('\n');
            if (firstNl >= 0) trimmed = trimmed[(firstNl + 1)..];
            var fence = trimmed.LastIndexOf("```", StringComparison.Ordinal);
            if (fence >= 0) trimmed = trimmed[..fence];
        }
        try
        {
            using var doc = JsonDocument.Parse(trimmed);
            var list = new List<ImageSegment>();
            foreach (var item in doc.RootElement.EnumerateArray())
            {
                var text = item.GetProperty("text").GetString();
                var translation = item.TryGetProperty("translation", out var tr) ? tr.GetString() ?? "" : "";
                if (string.IsNullOrWhiteSpace(text))
                    throw new GatewayBackendException(RpcCodes.InvalidResponse, "Ollama 视觉结果缺少原文");
                list.Add(new ImageSegment(text, translation));
            }
            if (list.Count == 0)
                throw new GatewayBackendException(RpcCodes.InvalidResponse, "Ollama 视觉结果无法解析为 segments");
            return list;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException)
        {
            throw new GatewayBackendException(RpcCodes.InvalidResponse, "Ollama 视觉结果格式无效", e);
        }
    }

    private async Task<string> ChatAsync(string userContent, CancellationToken ct)
    {
        var model = await ResolveModelAsync(ct);
        try
        {
            using var req = BuildRequest(model, userContent, false);
            using var res = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
            if (!res.IsSuccessStatusCode)
            {
                throw new GatewayBackendException(ClassifyStatus((int)res.StatusCode),
                    $"Ollama 请求失败 (HTTP {(int)res.StatusCode})");
            }
            return ParseChatContent(
                await HttpContentLimits.ReadBoundedStringAsync(res.Content, ct),
                "Ollama");
        }
        catch (HttpRequestException e)
        {
            throw new GatewayBackendException(RpcCodes.Network, "无法连接 Ollama，请检查地址及服务状态", e);
        }
    }

    private static string SafeFinishReason(string? reason) =>
        reason is "length" or "content_filter" or "tool_calls" or "function_call" ? reason : "unknown";

    private static string ParseChatContent(string raw, string label)
    {
        try
        {
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                throw new GatewayBackendException(RpcCodes.InvalidResponse, $"{label}响应结构无效");
            if (root.TryGetProperty("error", out _))
                throw new GatewayBackendException(RpcCodes.InvalidResponse, $"{label}返回错误，请检查模型与服务状态");
            if (!root.TryGetProperty("choices", out var choices) ||
                choices.ValueKind != JsonValueKind.Array ||
                choices.GetArrayLength() == 0 ||
                choices[0].ValueKind != JsonValueKind.Object)
            {
                throw new GatewayBackendException(RpcCodes.InvalidResponse, $"{label}缺少 choices");
            }
            var choice = choices[0];
            if (choice.TryGetProperty("finish_reason", out var reason) &&
                reason.ValueKind == JsonValueKind.String &&
                !string.IsNullOrWhiteSpace(reason.GetString()) &&
                !string.Equals(reason.GetString(), "stop", StringComparison.OrdinalIgnoreCase))
            {
                throw new GatewayBackendException(
                    RpcCodes.InvalidResponse,
                    $"{label}未完整结束（finish_reason={SafeFinishReason(reason.GetString())}）");
            }
            if (!choice.TryGetProperty("message", out var messageObject) ||
                messageObject.ValueKind != JsonValueKind.Object ||
                !messageObject.TryGetProperty("content", out var content) ||
                content.ValueKind != JsonValueKind.String ||
                string.IsNullOrWhiteSpace(content.GetString()))
            {
                throw new GatewayBackendException(RpcCodes.InvalidResponse, $"{label}缺少有效 content");
            }
            return content.GetString()!;
        }
        catch (GatewayBackendException)
        {
            throw;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException)
        {
            throw new GatewayBackendException(RpcCodes.InvalidResponse, $"{label}响应 JSON 无效", e);
        }
    }

    private async IAsyncEnumerable<string> ChatStreamAsync(string userContent, [EnumeratorCancellation] CancellationToken ct)
    {
        using var deadline = StartDeadline(ct);
        await using var stream = ReadDeltasAsync(userContent, deadline.Token).GetAsyncEnumerator();
        while (true)
        {
            bool next;
            try { next = await stream.MoveNextAsync(); }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw TimeoutError(); }
            catch (Exception e) when (e is IOException or HttpRequestException)
            {
                ct.ThrowIfCancellationRequested();
                if (deadline.IsCancellationRequested) throw TimeoutError();
                throw new GatewayBackendException(RpcCodes.Network, "读取 Ollama 流式响应时连接中断", e);
            }
            if (!next) yield break;
            yield return stream.Current;
        }
    }

    private static async IAsyncEnumerable<string> ReadEventsAsync(
        StreamReader reader, [EnumeratorCancellation] CancellationToken ct)
    {
        // ReadLineAsync handles CR, LF and CRLF across network reads. Only a
        // blank line dispatches an event, including the terminal [DONE] event.
        var data = new StringBuilder();
        while (await reader.ReadLineAsync(ct) is { } line)
        {
            ct.ThrowIfCancellationRequested();
            if (line.StartsWith("data:", StringComparison.Ordinal))
                data.Append(line.AsSpan(5).TrimStart()).Append('\n');
            if (line.Length != 0 || data.Length == 0) continue;
            yield return data.ToString().Trim();
            data.Clear();
        }
        if (data.Length > 0)
            throw new GatewayBackendException(RpcCodes.InvalidResponse, "Ollama 流式响应在空行终止前结束");
    }

    private async IAsyncEnumerable<string> ReadDeltasAsync(string userContent, [EnumeratorCancellation] CancellationToken ct)
    {
        var model = await ResolveModelAsync(ct);
        HttpResponseMessage res;
        try
        {
            using var req = BuildRequest(model, userContent, stream: true);
            res = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
        }
        catch (HttpRequestException e)
        {
            throw new GatewayBackendException(RpcCodes.Network, "无法连接 Ollama，请检查地址及服务状态", e);
        }
        using (res)
        {
            if (!res.IsSuccessStatusCode)
            {
                throw new GatewayBackendException(ClassifyStatus((int)res.StatusCode),
                    $"Ollama 请求失败 (HTTP {(int)res.StatusCode})");
            }
            using var reader = new StreamReader(await HttpContentLimits.OpenAsync(res.Content, ct), Encoding.UTF8);
            var sawDone = false;
            var sawContent = false;
            string? finishReason = null;
            await foreach (var data in ReadEventsAsync(reader, ct))
            {
                if (data == "[DONE]")
                {
                    sawDone = true;
                    break;
                }
                string? outputDelta = null;
                try
                {
                    using var doc = JsonDocument.Parse(data);
                    var root = doc.RootElement;
                    if (root.ValueKind != JsonValueKind.Object)
                        throw new GatewayBackendException(RpcCodes.InvalidResponse, "Ollama 流式响应结构无效");
                    if (root.TryGetProperty("error", out _))
                        throw new GatewayBackendException(RpcCodes.InvalidResponse, "Ollama 流式响应返回错误，请检查模型与服务状态");
                    if (!root.TryGetProperty("choices", out var choices) ||
                        choices.ValueKind != JsonValueKind.Array ||
                        choices.GetArrayLength() == 0 ||
                        choices[0].ValueKind != JsonValueKind.Object)
                    {
                        throw new GatewayBackendException(
                            RpcCodes.InvalidResponse,
                            "Ollama 流式响应缺少 choices");
                    }
                    var choice = choices[0];
                    if (choice.TryGetProperty("finish_reason", out var reason) &&
                        reason.ValueKind == JsonValueKind.String &&
                        !string.IsNullOrWhiteSpace(reason.GetString()))
                    {
                        finishReason = reason.GetString();
                        if (!string.Equals(finishReason, "stop", StringComparison.OrdinalIgnoreCase))
                        {
                            throw new GatewayBackendException(
                                RpcCodes.InvalidResponse,
                                $"Ollama 流式响应未完整结束（finish_reason={SafeFinishReason(finishReason)}）");
                        }
                    }
                    if (!choice.TryGetProperty("delta", out var deltaObject) ||
                        deltaObject.ValueKind != JsonValueKind.Object)
                    {
                        continue;
                    }
                    if (deltaObject.TryGetProperty("content", out var content) &&
                        content.ValueKind == JsonValueKind.String &&
                        !string.IsNullOrEmpty(content.GetString()))
                    {
                        outputDelta = content.GetString();
                    }
                }
                catch (JsonException e)
                {
                    throw new GatewayBackendException(
                        RpcCodes.InvalidResponse,
                        "Ollama 流式响应 JSON 损坏",
                        e);
                }
                if (!string.IsNullOrEmpty(outputDelta))
                {
                    sawContent = true;
                    yield return outputDelta;
                }
            }
            if (!sawDone && !string.Equals(finishReason, "stop", StringComparison.OrdinalIgnoreCase))
            {
                throw new GatewayBackendException(
                    RpcCodes.InvalidResponse,
                    "Ollama 流式响应在 [DONE] 之前结束");
            }
            if (!sawContent)
            {
                throw new GatewayBackendException(RpcCodes.InvalidResponse, "Ollama 流式响应为空");
            }
        }
    }

    private static int ClassifyStatus(int status) => status switch
    {
        401 or 403 => RpcCodes.Auth,
        429 => RpcCodes.RateLimit,
        >= 500 => RpcCodes.Server,
        _ => RpcCodes.Config,
    };
}
