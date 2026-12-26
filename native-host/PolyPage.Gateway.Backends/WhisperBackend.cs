using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Globalization;

namespace PolyPage.Gateway.Backends;

/// <summary>User-installed Whisper HTTP or whisper.cpp CLI (spec 4.0 §6.3 P1).</summary>
public sealed class WhisperBackendConfig
{
    public string Id { get; set; } = "whisper";
    public string Name { get; set; } = "Whisper";
    public string Url { get; set; } = "";
    public string Model { get; set; } = "whisper-1";
    public string ApiKey { get; set; } = "";
    public string? Command { get; set; }
    /// <summary>Declared audio container extensions, e.g. ["wav", "webm", "mp4"]. CLI only.</summary>
    public string[]? CommandInputFormats { get; set; }
    public int TimeoutMs { get; set; } = 180000;
}

/// <summary>
/// Orchestrates a user-installed faster-whisper HTTP endpoint or whisper.cpp
/// CLI. Does not ship model weights (spec 4.0 §0 item 5).
/// </summary>
public sealed class WhisperBackend : IGatewayBackend
{
    private static readonly HttpClient Http = new() { Timeout = Timeout.InfiniteTimeSpan };
    private readonly WhisperBackendConfig _config;
    private readonly string[]? _inputFormats;

    public WhisperBackend(WhisperBackendConfig config)
    {
        _config = config;
        if (string.IsNullOrWhiteSpace(config.Command)) return;
        if (config.CommandInputFormats is { } formats)
        {
            _inputFormats = formats.Select(s => s?.Trim().TrimStart('.').ToLowerInvariant() ?? "")
                .Where(s => s is "flac" or "mp3" or "ogg" or "wav" or "webm" or "mp4")
                .Distinct().ToArray();
            return;
        }
        // Recognize the stock executable, leaving custom decoders compatible.
        string file;
        try { (file, _) = WhisperCli.SplitCommandLine(config.Command); }
        catch (GatewayBackendException)
        {
            // An unusable command must not prevent other backends from starting.
            _inputFormats = [];
            return;
        }
        var executable = Path.GetFileName(file).ToLowerInvariant();
        if (executable is "whisper-cli" or "whisper-cli.exe" or "main" or "main.exe")
            _inputFormats = ["flac", "mp3", "ogg", "wav"];
    }

    public string Id => _config.Id;
    public string Name => _config.Name;
    public string Kind => "whisper";
    public BackendCapabilities Capabilities =>
        new(false, 1, 1, SupportsVision: false, SupportsAsr: true, SupportsText: false,
            AsrInputFormats: _inputFormats);

    public Task<string[]> TranslateAsync(IReadOnlyList<string> texts, TranslateContext ctx, CancellationToken ct)
        => throw new GatewayBackendException(RpcCodes.Config, "Whisper 后端只支持 transcribe，不支持文本翻译");

    public IAsyncEnumerable<string>? StreamAsync(string text, TranslateContext ctx, CancellationToken ct) => null;

    public Task<BackendHealth> ProbeAsync(CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(_config.Command))
            return Task.FromResult(BackendHealth.HttpConfiguration(_config.Url));
        var formats = _inputFormats switch
        {
            null => "包装命令须自行解码浏览器音频（WebM 或 MP4）",
            [] => "commandInputFormats 未列出有效的音频格式",
            _ => $"输入格式 {string.Join(", ", _inputFormats)}",
        };
        return Task.FromResult(new BackendHealth(false,
            $"whisper.cpp 命令已配置（未探测可执行文件）。{formats}。WebM 或 MP4 需要 FFmpeg 等解码支持。"));
    }

    public async Task<TranscriptResult?> TranscribeAsync(byte[] audio, string mime, TranslateContext ctx, CancellationToken ct)
    {
        if (!MediaTypeHeaderValue.TryParse(mime, out var type) || type.MediaType is null ||
            !type.MediaType.StartsWith("audio/", StringComparison.OrdinalIgnoreCase) ||
            type.MediaType.Contains('*') || mime.Contains('\r') || mime.Contains('\n'))
            throw new GatewayBackendException(RpcCodes.Config, "转写需要有效的音频 MIME 类型，例如 audio/webm;codecs=opus");
        var extension = type.MediaType.ToLowerInvariant() switch
        {
            "audio/mp4" => ".mp4", "audio/mpeg" => ".mp3", "audio/ogg" => ".ogg",
            "audio/wav" or "audio/x-wav" => ".wav", "audio/flac" => ".flac",
            "audio/webm" => ".webm", _ => ".audio",
        };
        if (!string.IsNullOrWhiteSpace(_config.Command))
        {
            if (_inputFormats is not null && !_inputFormats.Contains(extension[1..]))
                throw new GatewayBackendException(RpcCodes.Config,
                    $"Whisper 命令不接受 {extension} 输入。请使用支持解码的构建或转码包装器，确认后配置 commandInputFormats。");
            return await TranscribeViaCommandAsync(audio, extension, ct);
        }
        if (string.IsNullOrWhiteSpace(_config.Url))
            throw new GatewayBackendException(RpcCodes.Config, "Whisper 后端未配置 url 或 command");
        return await TranscribeViaHttpAsync(audio, type, extension, ctx, ct);
    }

    private async Task<TranscriptResult> TranscribeViaHttpAsync(byte[] audio, MediaTypeHeaderValue mime, string extension, TranslateContext ctx, CancellationToken ct)
    {
        var url = TranscriptionUrl(_config.Url);
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(_config.TimeoutMs);
        using var content = new MultipartFormDataContent();
        var file = new ByteArrayContent(audio);
        file.Headers.ContentType = mime;
        // Quote form names for older multipart parsers. Set the ASCII filename
        // directly so .NET does not add filename* (RFC 7578 §4.2).
        file.Headers.ContentDisposition = new ContentDispositionHeaderValue("form-data")
        {
            Name = "\"file\"",
            FileName = $"\"audio{extension}\"",
        };
        content.Add(file);
        content.Add(new StringContent(_config.Model), "\"model\"");
        content.Add(new StringContent("verbose_json"), "\"response_format\"");
        if (!string.IsNullOrWhiteSpace(ctx.Source) && ctx.Source != "auto")
            content.Add(new StringContent(ctx.Source), "\"language\"");
        using var req = new HttpRequestMessage(HttpMethod.Post, url) { Content = content };
        if (!string.IsNullOrWhiteSpace(_config.ApiKey))
            req.Headers.TryAddWithoutValidation("Authorization", $"Bearer {_config.ApiKey}");
        try
        {
            using var res = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeoutCts.Token);
            if (!res.IsSuccessStatusCode)
            {
                throw new GatewayBackendException(ClassifyStatus((int)res.StatusCode),
                    $"Whisper 请求失败 (HTTP {(int)res.StatusCode})");
            }
            return ParseVerboseJson(await HttpContentLimits.ReadBoundedStringAsync(res.Content, timeoutCts.Token));
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new GatewayBackendException(RpcCodes.Timeout, $"Whisper 请求超时（{_config.TimeoutMs}ms）");
        }
        catch (HttpRequestException e)
        {
            throw new GatewayBackendException(RpcCodes.Network, "无法连接 Whisper，请检查服务地址和连接", e);
        }
    }

    private async Task<TranscriptResult> TranscribeViaCommandAsync(byte[] audio, string ext, CancellationToken ct)
    {
        var tmp = Path.Combine(Path.GetTempPath(), $"polypage-whisper-{Guid.NewGuid():N}{ext}");
        try
        {
            await File.WriteAllBytesAsync(tmp, audio, ct);
            var command = _config.Command!.Replace("{input}", tmp).Replace("{model}", _config.Model);
            var psi = WhisperCli.CreateStartInfo(command);
            var (exit, stdout, _) = await WhisperCli.RunAsync(psi, _config.TimeoutMs, ct);
            if (exit != 0)
                throw new GatewayBackendException(RpcCodes.Server, $"whisper.cpp 退出码 {exit}，请检查模型和输入格式");
            return ParseCommandOutput(stdout.Trim());
        }
        finally
        {
            try { File.Delete(tmp); } catch { /* best effort */ }
        }
    }

    private static TranscriptResult ParseCommandOutput(string output)
    {
        if (output.Length == 0)
            throw new GatewayBackendException(RpcCodes.InvalidResponse, "whisper.cpp 没有输出字幕");
        if (output.StartsWith('{') || output.StartsWith('"')) return ParseVerboseJson(output);
        var lines = output.Split('\n', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        var timed = output.StartsWith('[');
        var segments = new List<TranscriptSegment>();
        foreach (var line in lines)
        {
            if (Regex.IsMatch(line, @"^(?:whisper_|ggml_|main:|system_info:|error[: ]|warning:|usage:|failed to )", RegexOptions.IgnoreCase))
                throw new GatewayBackendException(RpcCodes.InvalidResponse, "whisper.cpp 标准输出包含诊断信息，请将诊断写入 stderr");
            if (!timed && !line.StartsWith('[')) continue;
            var match = Regex.Match(line, @"^\[(\d\d:[0-5]\d:[0-5]\d\.\d{3})\s*-->\s*(\d\d:[0-5]\d:[0-5]\d\.\d{3})\]\s*(.+)$");
            if (!timed || !match.Success ||
                !TimeSpan.TryParseExact(match.Groups[1].Value, @"hh\:mm\:ss\.fff", CultureInfo.InvariantCulture, out var start) ||
                !TimeSpan.TryParseExact(match.Groups[2].Value, @"hh\:mm\:ss\.fff", CultureInfo.InvariantCulture, out var end) || end <= start)
                throw new GatewayBackendException(RpcCodes.InvalidResponse, "whisper.cpp 时间戳或结构化输出无效");
            segments.Add(new TranscriptSegment(start.TotalSeconds, end.TotalSeconds, match.Groups[3].Value.Trim()));
        }
        return timed ? new TranscriptResult(string.Join(" ", segments.Select(s => s.Text)), segments)
                     : new TranscriptResult(output, null);
    }

    private static string TranscriptionUrl(string url)
    {
        var trimmed = url.TrimEnd('/');
        if (trimmed.Contains("/audio/transcriptions", StringComparison.OrdinalIgnoreCase)) return trimmed;
        if (trimmed.EndsWith("/v1", StringComparison.OrdinalIgnoreCase)) return trimmed + "/audio/transcriptions";
        return trimmed + "/v1/audio/transcriptions";
    }

    private static TranscriptResult ParseVerboseJson(string raw)
    {
        JsonElement root;
        try { root = JsonSerializer.Deserialize<JsonElement>(raw); }
        catch (JsonException) { throw new GatewayBackendException(RpcCodes.InvalidResponse, "Whisper 返回的 JSON 损坏"); }
        if (root.ValueKind != JsonValueKind.Object || root.TryGetProperty("error", out _))
            throw new GatewayBackendException(RpcCodes.InvalidResponse, "Whisper 响应格式错误");
        var text = root.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() ?? "" : "";
        List<TranscriptSegment>? segments = null;
        if (root.TryGetProperty("segments", out var arr) && arr.ValueKind == JsonValueKind.Array)
        {
            segments = new List<TranscriptSegment>();
            foreach (var item in arr.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object) continue;
                var segText = item.TryGetProperty("text", out var st) && st.ValueKind == JsonValueKind.String ? st.GetString() ?? "" : "";
                if (string.IsNullOrWhiteSpace(segText)) continue;
                if (!item.TryGetProperty("start", out var s) || s.ValueKind != JsonValueKind.Number || !s.TryGetDouble(out var start) ||
                    !item.TryGetProperty("end", out var e) || e.ValueKind != JsonValueKind.Number || !e.TryGetDouble(out var end) ||
                    start < 0 || end <= start || !double.IsFinite(end)) continue;
                segments.Add(new TranscriptSegment(start, end, segText.Trim()));
            }
        }
        if (string.IsNullOrWhiteSpace(text) && (segments is null || segments.Count == 0))
            throw new GatewayBackendException(RpcCodes.InvalidResponse, "Whisper 返回了空内容");
        return new TranscriptResult(string.IsNullOrWhiteSpace(text)
            ? string.Join(" ", segments!.Select(s => s.Text)) : text.Trim(), segments);
    }

    private static int ClassifyStatus(int status) => status switch
    {
        401 or 403 => RpcCodes.Auth,
        429 => RpcCodes.RateLimit,
        >= 500 => RpcCodes.Server,
        _ => RpcCodes.Config,
    };
}
