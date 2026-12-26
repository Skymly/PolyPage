using System.Net;
using System.Text;
using PolyPage.Gateway.Backends;
using Xunit;

namespace PolyPage.Gateway.Tests;

/// <summary>M-48: Ollama batch / retry / SSE / vision against a local HttpListener.</summary>
public class OllamaBackendTests : IDisposable
{
    private readonly HttpListener _listener = new();
    private readonly string _baseUrl;
    private int _chatCalls;
    private readonly List<(string Method, string? Authorization)> _requests = [];
    private (int Status, string Body) _tags = (200, """{"models":[{"name":"llama3"}]}""");
    private Func<int, (int Status, string Body, bool Sse)> _chat = _ => (200, ChatJson("[\"一\",\"二\"]"), false);
    private string _lastPath = "";
    private string _lastPrompt = "";

    public OllamaBackendTests()
    {
        var port = GetFreePort();
        _baseUrl = $"http://127.0.0.1:{port}";
        _listener.Prefixes.Add(_baseUrl + "/");
        _listener.Start();
        _ = Task.Run(ServeAsync);
    }

    private async Task ServeAsync()
    {
        while (_listener.IsListening)
        {
            HttpListenerContext ctx;
            try
            {
                ctx = await _listener.GetContextAsync();
            }
            catch
            {
                break;
            }

            try
            {
                _lastPath = ctx.Request.Url?.AbsolutePath ?? "";
                _requests.Add((ctx.Request.HttpMethod, ctx.Request.Headers["Authorization"]));
                if (ctx.Request.HttpMethod == "GET" && ctx.Request.RawUrl=="/api/tags")
                {
                    if(ctx.Request.HasEntityBody) { await Write(ctx,400,"{}","application/json"); continue; }
                    await Write(ctx, _tags.Status, _tags.Body, "application/json");
                    continue;
                }

                if (ctx.Request.HttpMethod!="POST" || ctx.Request.RawUrl!="/v1/chat/completions" ||
                    ctx.Request.ContentType?.StartsWith("application/json")!=true)
                {
                    await Write(ctx,400,"{}","application/json");
                    continue;
                }
                using var input = await System.Text.Json.JsonDocument.ParseAsync(ctx.Request.InputStream);
                var messages=input.RootElement.GetProperty("messages");
                var userMessage = messages.EnumerateArray().Last().GetProperty("content");
                var vision=userMessage.ValueKind==System.Text.Json.JsonValueKind.Array;
                if (input.RootElement.GetProperty("model").GetString()!="llama3" ||
                    messages.GetArrayLength()!=(vision?1:2) ||
                    messages.EnumerateArray().Last().GetProperty("role").GetString()!="user" ||
                    (!vision && (messages[0].GetProperty("role").GetString()!="system" ||
                        string.IsNullOrWhiteSpace(messages[0].GetProperty("content").GetString()) ||
                        string.IsNullOrWhiteSpace(userMessage.GetString()))) ||
                    (vision && (userMessage[0].GetProperty("type").GetString()!="text" ||
                        userMessage[1].GetProperty("image_url").GetProperty("url").GetString()!="data:image/png;base64,AQID")))
                {
                    await Write(ctx,400,"{}","application/json");
                    continue;
                }
                var n = Interlocked.Increment(ref _chatCalls);
                if (userMessage.ValueKind == System.Text.Json.JsonValueKind.String) _lastPrompt = userMessage.GetString() ?? "";
                var (status, body, sse) = _chat(n);
                if (input.RootElement.GetProperty("stream").GetBoolean()!=sse)
                {
                    await Write(ctx,400,"{}","application/json");
                    continue;
                }
                if (sse)
                {
                    ctx.Response.StatusCode = status;
                    ctx.Response.ContentType = "text/event-stream";
                    var bytes = Encoding.UTF8.GetBytes(body);
                    await ctx.Response.OutputStream.WriteAsync(bytes);
                    ctx.Response.Close();
                    continue;
                }

                await Write(ctx, status, body, "application/json");
            }
            catch (System.Text.Json.JsonException)
            {
                await Write(ctx,400,"{}","application/json");
            }
            catch
            {
                try { ctx.Response.Abort(); } catch { /* closed */ }
            }
        }
    }

    private static async Task Write(HttpListenerContext ctx, int status, string body, string contentType)
    {
        var payload = Encoding.UTF8.GetBytes(body);
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = contentType;
        ctx.Response.ContentLength64 = payload.Length;
        await ctx.Response.OutputStream.WriteAsync(payload);
        ctx.Response.Close();
    }

    private static string ChatJson(string content) =>
        "{\"choices\":[{\"message\":{\"content\":" + System.Text.Json.JsonSerializer.Serialize(content) + "}}]}";

    private OllamaBackend Make(bool vision = false) => new(new OllamaBackendConfig
    {
        Id = "ollama",
        BaseUrl = _baseUrl,
        Model = "llama3",
        TimeoutMs = 5000,
        SupportsVision = vision,
    });

    private static int GetFreePort()
    {
        var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    [Fact]
    public async Task DiscoveryAndStrictChatEndpoint()
    {
        var backend=new OllamaBackend(new OllamaBackendConfig{BaseUrl=_baseUrl,Model=""});
        Assert.Equal(new[] {"一","二"},await backend.TranslateAsync(["one","two"],new("en","zh"),default));
        using var client=new HttpClient {BaseAddress=new Uri(_baseUrl)};
        foreach(var (method,path,body) in new[] {
            ("GET","/v1/chat/completions","{}"), ("GET","/wrong/api/tags","{}"),
            ("POST","/wrong","{}"), ("POST","/v1/chat/completions","bad json")})
        {
            using var req=new HttpRequestMessage(new HttpMethod(method),path);
            if(method=="POST") req.Content=new StringContent(body,Encoding.UTF8,"application/json");
            using var reply=await client.SendAsync(req);
            Assert.Equal(HttpStatusCode.BadRequest,reply.StatusCode);
        }
        Assert.Equal(1,_chatCalls);
    }

    [Fact]
    public async Task ProbeDiscoveryAndChatUsePerBackendAuth()
    {
        var auth = new OllamaBackend(new() { BaseUrl = _baseUrl, ApiKey = "fixture" });
        Assert.True((await auth.ProbeAsync(default)).Ok);
        Assert.Equal(new[] { "一", "二" }, await auth.TranslateAsync(["one", "two"], new("en", "zh"), default));
        Assert.True((await Make().ProbeAsync(default)).Ok);
        Assert.Equal(new[] { "一", "二" }, await Make().TranslateAsync(["one", "two"], new("en", "zh"), default));
        Assert.Equal(new (string, string?)[]
        {
            ("GET", "Bearer fixture"), ("GET", "Bearer fixture"), ("POST", "Bearer fixture"),
            ("GET", null), ("POST", null),
        }, _requests);
    }

    [Theory]
    [InlineData(401, "{}", RpcCodes.Auth, "HTTP 401")]
    [InlineData(403, "{}", RpcCodes.Auth, "HTTP 403")]
    [InlineData(200, """{"models":[]}""", RpcCodes.Config, "模型列表为空")]
    [InlineData(200, """{"models":[null]}""", RpcCodes.InvalidResponse, "模型列表无效")]
    [InlineData(200, "oops", RpcCodes.InvalidResponse, "模型列表无效")]
    public async Task DiscoveryFailureIsSpecificAndDoesNotReachChat(int status, string body, int code, string detail)
    {
        _tags = (status, body);
        var backend = new OllamaBackend(new() { BaseUrl = _baseUrl, ApiKey = "fixture" });
        var health = await backend.ProbeAsync(default);
        Assert.False(health.Ok);
        Assert.Contains(detail, health.Detail);
        var ex = await Assert.ThrowsAsync<GatewayBackendException>(() =>
            backend.TranslateAsync(["hello"], new("en", "zh"), default));
        Assert.Equal(code, ex.RpcCode);
        Assert.Contains(detail, ex.Message);
        Assert.Equal(0, _chatCalls);
    }

    [Fact]
    public async Task UnreachableServiceDoesNotPassHealthCheck()
    {
        _listener.Stop();
        var health=await Make().ProbeAsync(default);
        Assert.False(health.Ok);
        Assert.Contains("无法连接",health.Detail);
    }

    [Fact]
    public async Task TranslateParsesChatJsonArray()
    {
        var result = await Make().TranslateAsync(
            new[] { "one", "two" }, new TranslateContext("en", "zh", "Guide", "Harbors", "port = 港口"), CancellationToken.None);
        Assert.Equal(new[] { "一", "二" }, result);
        Assert.Equal(1, _chatCalls);
        Assert.Contains("Harbors", _lastPrompt);
        Assert.Contains("port = 港口", _lastPrompt);
    }

    [Fact]
    public async Task TranslateSingleUnwrapsOneElementJsonArray()
    {
        _chat = _ => (200, ChatJson("[\"单条译文\"]"), false);
        var result = await Make().TranslateAsync(
            new[] { "one" }, new TranslateContext("en", "zh"), CancellationToken.None);
        Assert.Equal(new[] { "单条译文" }, result);
        Assert.Equal(1, _chatCalls);
    }

    [Fact]
    public async Task TranslateSkipsFencedDraftBeforeTheFinalArray()
    {
        _chat = _ => (200, ChatJson("<think>\n```json\n[\"draft one\",\"draft two\"]\n```\n</think>\n[\"正式一\",\"正式二\"]"), false);
        var result = await Make().TranslateAsync(["one", "two"], new("en", "zh"), default);
        Assert.Equal(new[] { "正式一", "正式二" }, result);
        Assert.Equal(1, _chatCalls);
    }

    [Theory]
    [InlineData("<think>[\"draft\"]</think>")]
    [InlineData("<think>[\"unfinished draft\"]")]
    public async Task TranslateRejectsDraftOnlyArraysEvenOnRetry(string reply)
    {
        _chat = _ => (200, ChatJson(reply), false);
        var error = await Assert.ThrowsAsync<GatewayBackendException>(
            () => Make().TranslateAsync(["one"], new("en", "zh"), default));
        Assert.Equal(RpcCodes.InvalidResponse, error.RpcCode);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TranslateKeepsInternalCodeFencesInSevenItemBatch(bool outer)
    {
        var expected = new[] { "一", "二", "保留 ```js\nexample()\n``` 代码", "四", "五", "六", "七" };
        // The default serializer escapes backticks, hiding the inner fence from the parser.
        var json = System.Text.Json.JsonSerializer.Serialize(expected).Replace("\\u0060", "`");
        Assert.Contains("```js", json);
        _chat = _ => (200, ChatJson(outer ? $"```json\n{json}\n```" : json), false);
        var result = await Make().TranslateAsync(["one", "two", "three", "four", "five", "six", "seven"], new("en", "zh"), default);
        Assert.Equal(expected, result);
        Assert.Equal(1, _chatCalls);
    }

    [Fact]
    public async Task TranslateSingleKeepsPlainTextCompatibility()
    {
        _chat = _ => (200, ChatJson("plain translation"), false);
        var result = await Make().TranslateAsync(
            new[] { "one" }, new TranslateContext("en", "zh"), CancellationToken.None);
        Assert.Equal(new[] { "plain translation" }, result);
    }

    [Fact]
    public async Task TranslateSingleRejectsJsonArrayWithTheWrongItemCount()
    {
        _chat = _ => (200, ChatJson("[\"一\",\"二\"]"), false);
        var error = await Assert.ThrowsAsync<GatewayBackendException>(
            () => Make().TranslateAsync(new[] { "one" }, new TranslateContext("en", "zh"), CancellationToken.None));
        Assert.Equal(RpcCodes.InvalidResponse, error.RpcCode);
        Assert.Equal(2, _chatCalls);
    }

    [Theory]
    [InlineData("{}")]
    [InlineData("{\"choices\":[]}")]
    [InlineData("{\"choices\":[{\"message\":{\"content\":123}}]}")]
    public async Task TranslateMapsMissingOrInvalidChatFieldsToInvalidResponse(string body)
    {
        _chat = _ => (200, body, false);
        var error = await Assert.ThrowsAsync<GatewayBackendException>(
            () => Make().TranslateAsync(new[] { "one" }, new TranslateContext("en", "zh"), CancellationToken.None));
        Assert.Equal(RpcCodes.InvalidResponse, error.RpcCode);
    }

    [Fact]
    public async Task UnparseableBatchRetriesItemByItemWhenCountAtMostSix()
    {
        var prompts = new List<string>();
        _chat = _ =>
        {
            var prompt = _lastPrompt.ReplaceLineEndings("\n");
            prompts.Add(prompt);
            return prompt.Split("\n\n").Last().TrimEnd() switch
            {
                "1) one\n2) two" => (200, ChatJson("not a batch"), false),
                "one" => (200, ChatJson("一"), false),
                "two" => (200, ChatJson("二"), false),
                _ => (400, "{}", false),
            };
        };
        var result = await Make().TranslateAsync(
            new[] { "one", "two" }, new TranslateContext("en", "zh"), CancellationToken.None);
        Assert.Equal(new[] { "一", "二" }, result);
        Assert.Equal(3, _chatCalls);
        Assert.StartsWith("Translate the following 2 texts from en to zh.\n", prompts[0]);
        Assert.EndsWith("\n\n1) one\n2) two\n", prompts[0]);
        const string prefix = "Translate the following text from en to zh. Output ONLY the translation:\n\n";
        Assert.Equal(new[] { prefix + "one", prefix + "two" }, prompts.Skip(1));
    }

    [Fact]
    public async Task StreamYieldsSseDeltas()
    {
        _chat = _ => (200, "data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\ndata: [DONE]\n\n", true);
        var chunks = new List<string>();
        await foreach (var delta in Make().StreamAsync("hi", new TranslateContext("en", "zh"), CancellationToken.None)!)
            chunks.Add(delta);
        Assert.Equal(new[] { "你", "好" }, chunks);
    }

    [Fact]
    public async Task StreamRejectsPartialEofWithoutTerminalMarker()
    {
        _chat = _ => (200, "data: {\"choices\":[{\"delta\":{\"content\":\"残\"}}]}\n\n", true);
        var error = await Assert.ThrowsAsync<GatewayBackendException>(async () =>
        {
            await foreach (var _ in Make().StreamAsync("hi", new TranslateContext("en", "zh"), CancellationToken.None)!)
            {
            }
        });
        Assert.Equal(RpcCodes.InvalidResponse, error.RpcCode);
        Assert.Contains("[DONE]", error.Message);
    }

    [Theory]
    [InlineData("data: [DONE]")]
    [InlineData("data: [DONE]\r\n")]
    [InlineData("data: {\"choices\":[{\"finish_reason\":\"stop\"}]}\n")]
    public async Task StreamRejectsUnterminatedFinalEvent(string tail)
    {
        _chat = _ => (200, "data: {\"choices\":[{\"delta\":{\"content\":\"残\"}}]}\n\n" + tail, true);
        await using var stream = Make().StreamAsync("hi", new TranslateContext("en", "zh"), CancellationToken.None)!
            .GetAsyncEnumerator();
        Assert.True(await stream.MoveNextAsync());
        Assert.Equal("残", stream.Current);
        var error = await Assert.ThrowsAsync<GatewayBackendException>(() => stream.MoveNextAsync().AsTask());
        Assert.Equal(RpcCodes.InvalidResponse, error.RpcCode);
        Assert.Equal(1, _chatCalls);
    }

    [Theory]
    [InlineData("\n")]
    [InlineData("\r\n")]
    [InlineData("\r")]
    public async Task StreamJoinsDataLinesWithinOneEvent(string newline)
    {
        _chat = _ => (200, string.Join(newline, "data: {\"choices\":[", ": comment",
            "data: {\"delta\":{\"content\":\"好\"},\"finish_reason\":\"stop\"}]}", "", ""), true);
        var chunks = new List<string>();
        await foreach (var delta in Make().StreamAsync("hi", new TranslateContext("en", "zh"), CancellationToken.None)!)
            chunks.Add(delta);
        Assert.Equal(new[] { "好" }, chunks);
    }

    [Fact]
    public async Task StreamRejectsProviderErrorEventAfterPartialOutput()
    {
        _chat = _ => (
            200,
            "data: {\"choices\":[{\"delta\":{\"content\":\"残\"}}]}\n\n" +
            "data: {\"error\":{\"message\":\"upstream failed: Bearer synthetic-secret\"}}\n\n" +
            "data: [DONE]\n\n",
            true);
        var error = await Assert.ThrowsAsync<GatewayBackendException>(async () =>
        {
            await foreach (var _ in Make().StreamAsync("hi", new TranslateContext("en", "zh"), CancellationToken.None)!)
            {
            }
        });
        Assert.Equal(RpcCodes.InvalidResponse, error.RpcCode);
        Assert.Contains("流式响应返回错误", error.Message);
        Assert.DoesNotContain("synthetic", error.Message);
    }

    [Fact]
    public async Task VisionParsesFencedJsonArray()
    {
        _chat = _ => (200, ChatJson("```json\n[{\"text\":\"HELLO\",\"translation\":\"你好\"}]\n```"), false);
        var result = await Make(vision: true).TranslateImageAsync(
            new byte[] { 1, 2, 3 }, "image/png", new TranslateContext("en", "zh"), CancellationToken.None);
        Assert.NotNull(result);
        Assert.Single(result!.Segments);
        Assert.Equal("HELLO", result.Segments[0].Text);
        Assert.Equal("你好", result.Segments[0].Translation);
    }

    [Theory]
    [InlineData("oops")]
    [InlineData("[1,]")]
    [InlineData("{}")]
    [InlineData("[null]")]
    [InlineData("""[{"text":1}]""")]
    [InlineData("""[{"text":"HELLO","translation":1}]""")]
    [InlineData("""[{"text":"HELLO"},{}]""")]
    public async Task VisionRejectsMalformedContentAsInvalidResponse(string content)
    {
        _chat = _ => (200, ChatJson(content), false);
        var error = await Assert.ThrowsAsync<GatewayBackendException>(() =>
            Make(vision: true).TranslateImageAsync([1, 2, 3], "image/png", new("en", "zh"), default));
        Assert.Equal(RpcCodes.InvalidResponse, error.RpcCode);
        Assert.Equal(1, _chatCalls);
    }

    [Fact]
    public async Task ProbeHitsApiTags()
    {
        var health = await Make().ProbeAsync(CancellationToken.None);
        Assert.True(health.Ok);
        Assert.Contains(_baseUrl, health.Detail);
        Assert.EndsWith("/api/tags", _lastPath);
    }

    [Fact]
    public async Task Http500MapsToServer()
    {
        _chat = _ => (500, "{}", false);
        var ex = await Assert.ThrowsAsync<GatewayBackendException>(
            () => Make().TranslateAsync(new[] { "x" }, new TranslateContext("en", "zh"), CancellationToken.None));
        Assert.Equal(RpcCodes.Server, ex.RpcCode);
    }

    public void Dispose()
    {
        try { _listener.Stop(); _listener.Close(); } catch { /* ignore */ }
    }
}
