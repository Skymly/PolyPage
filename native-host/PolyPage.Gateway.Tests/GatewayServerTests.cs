using System.Text.Json;
using PolyPage.Gateway;
using PolyPage.Gateway.Backends;
using Xunit;

namespace PolyPage.Gateway.Tests;

/// <summary>In-memory backend used by the protocol contract tests.</summary>
internal sealed class FakeBackend : IGatewayBackend
{
    public string Id { get; init; } = "fake";
    public string Name { get; init; } = "Fake backend";
    public string Kind => "fake";
    public BackendCapabilities Capabilities { get; init; } = new(true, 10, 6000);
    public bool FailWithNetwork { get; set; }
    public string? FixedOutput { get; init; }

    public Task<string[]> TranslateAsync(IReadOnlyList<string> texts, TranslateContext ctx, CancellationToken ct)
    {
        if (FailWithNetwork) throw new GatewayBackendException(RpcCodes.Network, "模拟网络错误");
        return Task.FromResult(texts.Select(x => FixedOutput ?? "[fake] " + x).ToArray());
    }

    private static async IAsyncEnumerable<string> Words(string text)
    {
        foreach (var word in text.Split(' '))
        {
            await Task.Yield();
            yield return word + " ";
        }
    }

    public IAsyncEnumerable<string>? StreamAsync(string text, TranslateContext ctx, CancellationToken ct)
        => Words(FixedOutput ?? text);

    public Task<BackendHealth> ProbeAsync(CancellationToken ct)
        => Task.FromResult(new BackendHealth(true, "fake ok"));
}

/// <summary>Backend that blocks until cancelled (for cancel-semantics tests).</summary>
internal sealed class BlockingBackend : IGatewayBackend
{
    public readonly TaskCompletionSource Started = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public readonly TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public CancellationToken Token { get; private set; }
    public string Id { get; init; } = "blocking";
    public string Name => "Blocking backend";
    public string Kind => "blocking";
    public BackendCapabilities Capabilities => new(false, 10, 6000);
    public bool WasCancelled { get; private set; }

    public async Task<string[]> TranslateAsync(IReadOnlyList<string> texts, TranslateContext ctx, CancellationToken ct)
    {
        try
        {
            Token = ct;
            Started.TrySetResult();
            await Release.Task.WaitAsync(ct);
            return texts.ToArray();
        }
        catch (OperationCanceledException)
        {
            WasCancelled = true;
            throw;
        }
    }

    public IAsyncEnumerable<string>? StreamAsync(string text, TranslateContext ctx, CancellationToken ct) => null;

    public Task<BackendHealth> ProbeAsync(CancellationToken ct) => Task.FromResult(new BackendHealth(true, "ok"));
}

internal sealed class LogFixture : IDisposable
{
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("polypage-log-");
    public string Root => _dir.FullName;
    public GatewayLog Create() => new(Path.Combine(Root, "logs"));
    public void Dispose() => _dir.Delete(true);
}

internal static class Pipe
{
    public static byte[] Frame(object message)
    {
        var payload = JsonSerializer.SerializeToUtf8Bytes(message);
        var frame = new byte[4 + payload.Length];
        BitConverter.GetBytes(payload.Length).CopyTo(frame, 0);
        payload.CopyTo(frame, 4);
        return frame;
    }

    public static async Task<List<JsonElement>> RunAsync(IEnumerable<object> requests, params IGatewayBackend[] backends)
    {
        using var fixture = new LogFixture();
        using var log = fixture.Create();
        var server = new GatewayServer(backends, backends[0].Id, log);
        var input = new MemoryStream();
        foreach (var request in requests) input.Write(Frame(request));
        input.Position = 0;
        var output = new MemoryStream();
        await server.RunAsync(input, output, CancellationToken.None);
        output.Position = 0;
        var responses = new List<JsonElement>();
        for (; ; )
        {
            var frame = await NativeMessaging.ReadFrameAsync(output, CancellationToken.None);
            if (frame is null) break;
            responses.Add(JsonSerializer.Deserialize<JsonElement>(frame));
        }
        return responses;
    }

    public static object Request(int id, string method, object? @params = null) =>
        @params is null ? new { jsonrpc = "2.0", id, method } : new { jsonrpc = "2.0", id, method, @params };
}

/// <summary>
/// JSON-RPC protocol contract tests: run the real GatewayServer over
/// in-memory streams and assert wire-level behavior (spec 2.0 §12.1).
/// </summary>
public class GatewayServerTests
{
    [Fact]
    public void ProtocolTwoCodesRemainStable()
    {
        Assert.Equal(new[] {-32001,-32002,-32003,-32004,-32005,-32006,-32007,-32008},
            new[] {RpcCodes.Network, RpcCodes.Timeout, RpcCodes.Auth, RpcCodes.RateLimit, RpcCodes.Server,
                RpcCodes.InvalidResponse, RpcCodes.Config, RpcCodes.Aborted});
    }

    [Fact]
    public async Task DistinguishesNullIdNotificationAndMalformedRequest()
    {
        var responses = await Pipe.RunAsync(new object[] {
            new { jsonrpc="2.0",method="ping" },
            new { jsonrpc="2.0",id=(int?)null,method="ping" },
            new { jsonrpc="1.0",id=3,method="ping" },
            new { id=4,method="ping" },
            new { jsonrpc="2.0",id=5,method="ping" },
            new[] { Pipe.Request(6,"ping") },
        },new FakeBackend());
        Assert.Equal(5,responses.Count);
        Assert.Single(responses,r=>r.GetProperty("id").ValueKind==JsonValueKind.Null && r.TryGetProperty("result",out _));
        Assert.Single(responses,r=>r.TryGetProperty("result",out _) && r.GetProperty("id").ToString()=="5");
        Assert.Equal(3,responses.Count(r=>r.TryGetProperty("error",out var e) && e.GetProperty("code").GetInt32()==-32600));
    }
    [Fact]
    public async Task ParamsMustBeStructuredIfPresent()
    {
        var invalid = new object?[] { null, true, 1, "bad" };
        var requests = invalid.Select((value, i) => (object)new { jsonrpc = "2.0", id = 10 + i, method = "ping", @params = value });
        var replies = await Pipe.RunAsync(requests.Concat(new[]
        {
            Pipe.Request(1, "ping"), Pipe.Request(2, "ping", new {}), Pipe.Request(3, "ping", Array.Empty<object>())
        }), new FakeBackend());
        Assert.Equal(7, replies.Count);
        Assert.Equal(new[] { 1, 2, 3 }, replies.Where(r => r.TryGetProperty("result", out _))
            .Select(r => r.GetProperty("id").GetInt32()).Order());
        Assert.Equal(4, replies.Count(r => r.GetProperty("id").ValueKind == JsonValueKind.Null &&
            r.GetProperty("error").GetProperty("code").GetInt32() == JsonRpc.InvalidRequest));
    }

    [Theory]
    [InlineData("translate", 1, false)]
    [InlineData("translate", 2, true)]
    [InlineData("translate.stream", 1, false)]
    public async Task OversizedResultsProduceOneActionableError(string method, int count, bool canSplit)
    {
        // Short input, oversized UTF-8 JSON (even the character count is below 1 MiB).
        var fake = new FakeBackend { FixedOutput = new string('译', 360000) };
        await using var session = await RpcSession.Open(fake);
        var texts = Enumerable.Repeat("small", count).ToArray();
        var reply = await session.Call(1, method, new { texts, text = "small" });
        Assert.False(reply.TryGetProperty("result", out _));
        var error = reply.GetProperty("error");
        Assert.Equal(RpcCodes.Config, error.GetProperty("code").GetInt32());
        var data = error.GetProperty("data");
        Assert.Equal("response_too_large", data.GetProperty("kind").GetString());
        Assert.Equal(1048576, data.GetProperty("maxBytes").GetInt32());
        Assert.True(data.GetProperty("actualBytes").GetInt32() > 1048576);
        Assert.Equal(canSplit, data.GetProperty("canSplit").GetBoolean());
        Assert.Contains(canSplit ? "拆分批次" : "无法拆分", error.GetProperty("message").GetString());
        Assert.Equal(2, (await session.Call(2, "ping")).GetProperty("result").GetProperty("protocol").GetInt32());
        await session.AssertNoMoreReplies();
    }

    [Theory]
    [InlineData("0", "4294967297")]
    [InlineData("4294967296", "1")]
    [InlineData("0", "1.5")]
    [InlineData("-1", "1")]
    [InlineData("1", "1")]
    [InlineData("0", "0")]
    [InlineData("0", "1e40")]
    [InlineData("0", "\"1\"")]
    [InlineData("null", "1")]
    public async Task ChunkNumbersMustBeInt32AndWithinBounds(string index, string total)
    {
        var replies = await Pipe.RunAsync(new[]
        {
            Pipe.Request(1, "binary.chunk", new { transferId = "retry", index = JsonSerializer.Deserialize<JsonElement>(index),
                total = JsonSerializer.Deserialize<JsonElement>(total), data = "AQID" }),
            Pipe.Request(2, "binary.chunk", new { transferId = "retry", index = 0, total = 1, data = "AQID" }),
        }, new FakeBackend());
        Assert.Equal(JsonRpc.InvalidParams, replies[0].GetProperty("error").GetProperty("code").GetInt32());
        Assert.True(replies[1].GetProperty("result").GetProperty("complete").GetBoolean());
    }

    [Fact]
    public void OnlyFixtureLogsAreRotated()
    {
        using var fixture = new LogFixture();
        var user = Directory.CreateDirectory(Path.Combine(fixture.Root, "user", "logs")).FullName;
        var logs = Directory.CreateDirectory(Path.Combine(fixture.Root, "logs")).FullName;
        var config = Path.Combine(fixture.Root, "user", "gateway.json");
        File.WriteAllText(config, "original");
        foreach (var dir in new[] { user, logs })
        {
            var old = Path.Combine(dir, "gateway-old.log");
            File.WriteAllText(old, "old");
            File.SetLastWriteTime(old, DateTime.Now.AddDays(-8));
            File.WriteAllText(Path.Combine(dir, "gateway-new.log"), "new");
        }
        using (var log = fixture.Create()) log.Info("fixture");
        Assert.Equal("old", File.ReadAllText(Path.Combine(user, "gateway-old.log")));
        Assert.Equal("original", File.ReadAllText(config));
        Assert.False(File.Exists(Path.Combine(logs, "gateway-old.log")));
        Assert.Equal("new", File.ReadAllText(Path.Combine(logs, "gateway-new.log")));
        Assert.Contains(Directory.GetFiles(logs), f => File.ReadAllText(f).Contains("fixture"));
    }

    [Fact]
    public async Task PingReturnsProtocolAndVersion()
    {
        var responses = await Pipe.RunAsync(new[] { Pipe.Request(1, "ping") }, new FakeBackend());
        var result = responses.Single().GetProperty("result");
        Assert.Equal(2, result.GetProperty("protocol").GetInt32());
        Assert.Equal(GatewayServer.Version, result.GetProperty("version").GetString());
        Assert.Equal(GatewayServer.Name, result.GetProperty("name").GetString());
    }

    [Fact]
    public async Task CapabilitiesListsBackendsAndStreaming()
    {
        var responses = await Pipe.RunAsync(new[] { Pipe.Request(1, "capabilities") }, new FakeBackend());
        var result = responses.Single().GetProperty("result");
        Assert.Contains("fake", result.GetProperty("backends").EnumerateArray().Select(e => e.GetString()));
        Assert.True(result.GetProperty("supportsStreaming").GetBoolean());
        Assert.False(result.GetProperty("supportsVision").GetBoolean());
        Assert.False(result.GetProperty("supportsAsr").GetBoolean());
        Assert.Equal(GatewayServer.DefaultMaxBinaryBytes, result.GetProperty("maxBinaryBytes").GetInt32());
        Assert.Equal(10, result.GetProperty("maxBatchItems").GetInt32());
        Assert.Equal(6000, result.GetProperty("maxBatchChars").GetInt32());
    }

    [Fact]
    public async Task CapabilitiesBatchLimitsFollowDefaultBackendNotAHardcoded50()
    {
        var small = new FakeBackend { Id = "small", Capabilities = new(true, 10, 6000) };
        var large = new FakeBackend { Id = "large", Capabilities = new(false, 50, 20000) };
        var responses = await Pipe.RunAsync(new[] { Pipe.Request(1, "capabilities") }, small, large);
        var result = responses.Single().GetProperty("result");
        Assert.Equal(10, result.GetProperty("maxBatchItems").GetInt32());
        Assert.Equal(6000, result.GetProperty("maxBatchChars").GetInt32());
        Assert.True(result.GetProperty("supportsStreaming").GetBoolean());
    }

    [Fact]
    public async Task CapabilitiesFollowTheRequestedBackend()
    {
        var text = new FakeBackend
        {
            Id = "text",
            Capabilities = new(true, 10, 6000, SupportsVision: false, SupportsAsr: false),
        };
        var vision = new FakeBackend
        {
            Id = "vision",
            Capabilities = new(false, 2, 400, SupportsVision: true, SupportsAsr: false),
        };
        var responses = await Pipe.RunAsync(
            new[] { Pipe.Request(1, "capabilities", new { backend = "vision" }) },
            text,
            vision);
        var result = responses.Single().GetProperty("result");
        Assert.Equal("vision", result.GetProperty("backend").GetString());
        Assert.False(result.GetProperty("supportsStreaming").GetBoolean());
        Assert.True(result.GetProperty("supportsVision").GetBoolean());
        Assert.Equal(2, result.GetProperty("maxBatchItems").GetInt32());
        Assert.Equal(400, result.GetProperty("maxBatchChars").GetInt32());
    }

    [Fact]
    public async Task TranslateReturnsTranslationsInOrder()
    {
        var responses = await Pipe.RunAsync(new[]
        {
            Pipe.Request(7, "translate", new { texts = new[] { "hello", "world" }, source = "English", target = "Chinese" }),
        }, new FakeBackend());
        var response = responses.Single();
        Assert.Equal(7, response.GetProperty("id").GetInt32());
        var translations = response.GetProperty("result").GetProperty("translations");
        Assert.Equal(new[] { "[fake] hello", "[fake] world" },
            translations.EnumerateArray().Select(e => e.GetString()).ToArray());
        Assert.Equal("fake", response.GetProperty("result").GetProperty("backend").GetString());
    }

    [Fact]
    public async Task BackendErrorsMapToRpcCodes()
    {
        var responses = await Pipe.RunAsync(new[]
        {
            Pipe.Request(2, "translate", new { texts = new[] { "x" } }),
        }, new FakeBackend { FailWithNetwork = true });
        var error = responses.Single().GetProperty("error");
        Assert.Equal(RpcCodes.Network, error.GetProperty("code").GetInt32());
    }

    [Fact]
    public async Task BatchLimitsAreEnforced()
    {
        var responses = await Pipe.RunAsync(new[]
        {
            Pipe.Request(3, "translate", new
            {
                texts = Enumerable.Range(0, 11).Select(i => "t" + i).ToArray(),
            }),
        }, new FakeBackend());
        var error = responses.Single().GetProperty("error");
        Assert.Equal(RpcCodes.Config, error.GetProperty("code").GetInt32());
        Assert.Contains("预切分", error.GetProperty("message").GetString());
    }

    [Fact]
    public async Task UnknownBackendIsConfigError()
    {
        var responses = await Pipe.RunAsync(new[]
        {
            Pipe.Request(4, "translate", new { texts = new[] { "x" }, backend = "nope" }),
        }, new FakeBackend());
        var error = responses.Single().GetProperty("error");
        Assert.Equal(RpcCodes.Config, error.GetProperty("code").GetInt32());
    }

    [Fact]
    public async Task UnknownMethodIsMethodNotFound()
    {
        var responses = await Pipe.RunAsync(new[] { Pipe.Request(5, "no.such.method") }, new FakeBackend());
        var error = responses.Single().GetProperty("error");
        Assert.Equal(JsonRpc.MethodNotFound, error.GetProperty("code").GetInt32());
    }

    [Fact]
    public async Task StreamEmitsDeltaNotificationsThenFinalResult()
    {
        var responses = await Pipe.RunAsync(new[]
        {
            Pipe.Request(9, "translate.stream", new { text = "aa bb", source = "en", target = "zh" }),
        }, new FakeBackend());

        Assert.Equal(3, responses.Count);
        var pieces = new List<string>();
        foreach (var delta in responses.Take(2))
        {
            Assert.Equal("translate.delta",delta.GetProperty("method").GetString());
            Assert.False(delta.TryGetProperty("id",out _));
            Assert.Equal(9, delta.GetProperty("params").GetProperty("id").GetInt64());
            pieces.Add(delta.GetProperty("params").GetProperty("delta").GetString()!);
        }
        Assert.Equal(new[] {"aa ","bb "}, pieces);
        var final = responses[2];
        Assert.Equal(9,final.GetProperty("id").GetInt32());
        Assert.Equal(string.Concat(pieces), final.GetProperty("result").GetProperty("translation").GetString());
        Assert.Equal("aa bb ", final.GetProperty("result").GetProperty("translation").GetString());
    }

    [Fact]
    public async Task CancelAbortsAnInProgressTranslate()
    {
        var blocking = new BlockingBackend();
        var control = new BlockingBackend { Id = "control" };
        await using var session = await RpcSession.Open(blocking, control);
        await session.Send(Pipe.Request(21, "translate", new { texts = new[] { "x" } }));
        await session.Send(Pipe.Request(22, "translate", new { backend = "control", texts = new[] { "y" } }));
        await Task.WhenAll(blocking.Started.Task, control.Started.Task).WaitAsync(TimeSpan.FromSeconds(3));
        Assert.False(blocking.Token.IsCancellationRequested);
        Assert.False(control.Token.IsCancellationRequested);
        await session.Send(new { jsonrpc = "2.0", method = "cancel", @params = new { id = 21 } });
        var cancelled = await session.Read();
        Assert.Equal(21, cancelled.GetProperty("id").GetInt32());
        Assert.False(cancelled.TryGetProperty("result", out _));
        Assert.Equal(RpcCodes.Aborted, cancelled.GetProperty("error").GetProperty("code").GetInt32());
        Assert.True(blocking.Token.IsCancellationRequested);
        Assert.True(blocking.WasCancelled);
        Assert.False(control.Token.IsCancellationRequested);

        control.Release.SetResult();
        var success = await session.Read();
        Assert.Equal(22, success.GetProperty("id").GetInt32());
        Assert.False(success.TryGetProperty("error", out _));
        Assert.Equal("y", success.GetProperty("result").GetProperty("translations")[0].GetString());
        Assert.False(control.WasCancelled);
        Assert.False(control.Token.IsCancellationRequested);
        Assert.Equal(2, (await session.Call(23, "ping")).GetProperty("result").GetProperty("protocol").GetInt32());
        await session.AssertNoMoreReplies();
    }

    [Fact]
    public async Task BackendsListAndHealth()
    {
        var responses = await Pipe.RunAsync(new[]
        {
            Pipe.Request(10, "backends.list"),
            Pipe.Request(11, "health"),
        }, new FakeBackend());
        var list = responses.First(r => r.GetProperty("id").GetInt32() == 10);
        Assert.Equal("fake", list.GetProperty("result").GetProperty("backends")[0].GetProperty("id").GetString());
        var health = responses.First(r => r.GetProperty("id").GetInt32() == 11);
        Assert.True(health.GetProperty("result").GetProperty("backends")[0].GetProperty("ok").GetBoolean());
    }

    [Fact]
    public async Task BinaryChunkAssemblesAndOptionalSha256()
    {
        var payload = Enumerable.Range(0, 100).Select(i => (byte)i).ToArray();
        var sha = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(payload)).ToLowerInvariant();
        var mid = payload.Length / 2;
        var chunks = new object[]
        {
            Pipe.Request(30, "binary.chunk", new
            {
                transferId = "t-sha",
                index = 0,
                total = 2,
                mime = "application/octet-stream",
                sha256 = sha,
                data = Convert.ToBase64String(payload[..mid]),
            }),
            Pipe.Request(31, "binary.chunk", new
            {
                transferId = "t-sha",
                index = 1,
                total = 2,
                mime = "application/octet-stream",
                sha256 = sha,
                data = Convert.ToBase64String(payload[mid..]),
            }),
        };
        var responses = await Pipe.RunAsync(chunks, new MultimodalFakeBackend());
        var last = responses.Single(r => r.GetProperty("result").GetProperty("complete").GetBoolean()).GetProperty("result");
        Assert.Equal(payload.Length, last.GetProperty("bytes").GetInt32());
        Assert.Equal(sha, last.GetProperty("sha256").GetString());
    }

    [Fact]
    public async Task TranslateImageViaSmallDataUrl()
    {
        var dataUrl = "data:image/png;base64," + Convert.ToBase64String(new byte[] { 1, 2, 3 });
        var responses = await Pipe.RunAsync(new[]
        {
            Pipe.Request(40, "translate.image", new { dataUrl, source = "en", target = "zh" }),
        }, new MultimodalFakeBackend());
        var segs = responses.Single().GetProperty("result").GetProperty("segments");
        Assert.Equal("hello", segs[0].GetProperty("text").GetString());
        Assert.Equal("[img] hello", segs[0].GetProperty("translation").GetString());
    }

    [Fact]
    public async Task TranscribeRequiresTransferId()
    {
        var inline = await Pipe.RunAsync(new[]
        {
            Pipe.Request(41, "transcribe", new { dataUrl = "data:audio/webm;base64,AA==" }),
        }, new MultimodalFakeBackend());
        Assert.Equal(-32602, inline.Single().GetProperty("error").GetProperty("code").GetInt32());

        var audio = new byte[] { 9, 8, 7, 6 };
        var sha = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(audio)).ToLowerInvariant();
        var ok = await Pipe.RunAsync(new[]
        {
            Pipe.Request(42, "binary.chunk", new
            {
                transferId = "aud1",
                index = 0,
                total = 1,
                mime = "audio/webm",
                sha256 = sha,
                data = Convert.ToBase64String(audio),
            }),
            Pipe.Request(43, "transcribe", new { transferId = "aud1", source = "en" }),
        }, new MultimodalFakeBackend());
        var result = ok.Single(r => r.GetProperty("id").GetInt32() == 43).GetProperty("result");
        Assert.Equal("hello from audio", result.GetProperty("text").GetString());
    }

    [Fact]
    public async Task TranslateStillWorksOnMultimodalGateway()
    {
        var responses = await Pipe.RunAsync(new[]
        {
            Pipe.Request(7, "translate", new { texts = new[] { "hello" }, source = "en", target = "zh" }),
        }, new MultimodalFakeBackend());
        Assert.Equal("[fake] hello", responses.Single().GetProperty("result").GetProperty("translations")[0].GetString());
    }

    [Fact]
    public async Task BinaryChunkRejectsDuplicateIndex()
    {
        var data = Convert.ToBase64String(new byte[] { 1, 2, 3 });
        var responses = await Pipe.RunAsync(new[]
        {
            Pipe.Request(50, "binary.chunk", new { transferId = "dup", index = 0, total = 2, mime = "application/octet-stream", data }),
            Pipe.Request(51, "binary.chunk", new { transferId = "dup", index = 0, total = 2, mime = "application/octet-stream", data }),
        }, new FakeBackend());
        var err = responses.Single(r => r.GetProperty("id").GetInt32() == 51).GetProperty("error");
        Assert.Equal(RpcCodes.Config, err.GetProperty("code").GetInt32());
        Assert.Contains("重复", err.GetProperty("message").GetString());
    }

    [Fact]
    public async Task BinaryChunkRejectsTooManyInflightTransfers()
    {
        await using var session = await RpcSession.Open(new FakeBackend());
        async Task<JsonElement> Start(int request, int transfer) =>
            await session.Call(request, "binary.chunk", new
            {
                transferId = $"cap-{transfer}", index = 0, total = 2,
                mime = "application/octet-stream", data = "AQ==",
            });
        for (var i = 1; i <= 16; i++)
        {
            var reply = await Start(i, i);
            Assert.False(reply.TryGetProperty("error", out _));
            var receipt = reply.GetProperty("result");
            Assert.Equal($"cap-{i}", receipt.GetProperty("transferId").GetString());
            Assert.Equal(1, receipt.GetProperty("received").GetInt32());
            Assert.False(receipt.GetProperty("complete").GetBoolean());
        }
        var rejected = await Start(17, 17);
        Assert.False(rejected.TryGetProperty("result", out _));
        var error = rejected.GetProperty("error");
        Assert.Equal(RpcCodes.Config, error.GetProperty("code").GetInt32());
        Assert.Contains("上限（16）", error.GetProperty("message").GetString());

        var release = await session.Call(18, "binary.release", new { transferId = "cap-1" });
        Assert.True(release.GetProperty("result").GetProperty("ok").GetBoolean());
        var retry = await Start(19, 17);
        Assert.Equal("cap-17", retry.GetProperty("result").GetProperty("transferId").GetString());
        Assert.False(retry.TryGetProperty("error", out _));
        await session.AssertNoMoreReplies();
    }

    [Fact]
    public async Task RetryExpiryAndActiveCancellationAreIndependent()
    {
        var clock = new TestClock();
        var backend = new MultimodalFakeBackend { Block = true };
        await using var session = await RpcSession.Open(clock, backend, new FakeBackend());
        foreach (var id in new[] { 1, 2 })
        {
            var chunk = await session.Call(id, "binary.chunk", new
                { transferId = id.ToString(), index = 0, total = 1, mime = "audio/webm", data = "AQID" });
            var receipt = chunk.GetProperty("result");
            Assert.True(receipt.GetProperty("complete").GetBoolean());
            Assert.Equal(id.ToString(), receipt.GetProperty("transferId").GetString());
        }
        var failure = await session.Call(3, "transcribe", new { transferId = "2", backend = "fake" });
        Assert.Equal(RpcCodes.Config, failure.GetProperty("error").GetProperty("code").GetInt32());
        Assert.Contains("不支持转写", failure.GetProperty("error").GetProperty("message").GetString());
        await session.Send(Pipe.Request(4,"transcribe",new {transferId="1"}));
        await backend.Started.Task.WaitAsync(TimeSpan.FromSeconds(2));
        clock.Now += TimeSpan.FromSeconds(120);
        var expired = await session.Call(5,"transcribe",new {transferId="2"});
        Assert.Equal(RpcCodes.Config, expired.GetProperty("error").GetProperty("code").GetInt32());
        Assert.Contains("未知",expired.GetProperty("error").GetProperty("message").GetString());
        var overlap = await session.Call(6,"transcribe",new {transferId="1"});
        Assert.Contains("处理中",overlap.GetProperty("error").GetProperty("message").GetString());
        await session.Send(new {jsonrpc="2.0",method="cancel",@params=new {id=4}});
        var result = await session.Read();
        Assert.Equal(4,result.GetProperty("id").GetInt32());
        Assert.Equal(-32008,result.GetProperty("error").GetProperty("code").GetInt32());
        backend.Block=false;
        var cancelled = await session.Call(7,"transcribe",new {transferId="1"});
        Assert.Contains("未知",cancelled.GetProperty("error").GetProperty("message").GetString());
    }

    private sealed class TestClock : TimeProvider
    {
        public DateTimeOffset Now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    [Fact]
    public async Task AbandonedFailedTransfersDoNotBlockNewUploads()
    {
        await using var session=await RpcSession.Open(new FakeBackend(),new MultimodalFakeBackend());
        for(var i=0;i<=16;i++)
        {
            var transferId=$"abandoned-{i}";
            var chunk=await session.Call(2*i+1,"binary.chunk",new {transferId,index=0,total=1,mime="audio/webm",data="AQID"});
            Assert.True(chunk.GetProperty("result").GetProperty("complete").GetBoolean());
            var failure=await session.Call(2*i+2,i%2==0?"transcribe":"translate.image",new {transferId});
            Assert.Contains("不支持",failure.GetProperty("error").GetProperty("message").GetString());
        }
        var retry=await session.Call(41,"transcribe",new {transferId="abandoned-16",backend="multi"});
        Assert.True(retry.TryGetProperty("result",out _));
        await session.Send(new {jsonrpc="2.0",method="binary.release",@params=new {transferId="abandoned-15"}});
        var released=await session.Call(42,"transcribe",new {transferId="abandoned-15",backend="multi"});
        Assert.Contains("未知",released.GetProperty("error").GetProperty("message").GetString());
    }

    [Fact]
    public async Task FailedTranscribeKeepsAssembledTransferForRetry()
    {
        var audio = new byte[] { 9, 8, 7, 6 };
        var chunk = Pipe.Request(60, "binary.chunk", new
        {
            transferId = "keep-me",
            index = 0,
            total = 1,
            mime = "audio/webm",
            data = Convert.ToBase64String(audio),
        });
        var multi = new MultimodalFakeBackend();
        var clock = new TestClock();
        await using var session = await RpcSession.Open(clock, new FakeBackend(), multi);
        await session.Send(chunk);
        Assert.True((await session.Read()).GetProperty("result").GetProperty("complete").GetBoolean());
        var first=await session.Call(61,"transcribe",new {transferId="keep-me"});
        Assert.Equal(-32007,first.GetProperty("error").GetProperty("code").GetInt32());
        Assert.Contains("不支持转写", first.GetProperty("error").GetProperty("message").GetString());
        var second=(await session.Call(62,"transcribe",new {transferId="keep-me"})).GetProperty("error");
        Assert.Equal(RpcCodes.Config, second.GetProperty("code").GetInt32());
        Assert.DoesNotContain("未知", second.GetProperty("message").GetString());
        Assert.Contains("不支持转写", second.GetProperty("message").GetString());
        clock.Now += TimeSpan.FromSeconds(119);
        var retry=await session.Call(63,"transcribe",new {transferId="keep-me",backend="multi"});
        Assert.Equal("hello from audio",retry.GetProperty("result").GetProperty("text").GetString());
        Assert.Equal(audio, multi.Audio);
        var consumed=await session.Call(64,"transcribe",new {transferId="keep-me",backend="multi"});
        Assert.Contains("未知",consumed.GetProperty("error").GetProperty("message").GetString());
    }

    [Fact]
    public async Task StdinEofCancelsInFlightTranslate()
    {
        var blocking = new BlockingBackend();
        using var fixture = new LogFixture();
        using var log = fixture.Create();
        var server = new GatewayServer(new IGatewayBackend[] { blocking }, blocking.Id, log);
        var input = new MemoryStream();
        input.Write(Pipe.Frame(new { jsonrpc = "2.0", id = 41, method = "translate", @params = new { texts = new[] { "x" } } }));
        input.Position = 0;
        var output = new MemoryStream();
        await server.RunAsync(input, output, CancellationToken.None);
        Assert.True(blocking.WasCancelled, "stdin EOF must cancel in-flight backend work");
    }

    [Fact]
    public async Task MalformedFrameWritesParseErrorThenExits()
    {
        using var fixture = new LogFixture();
        using var log = fixture.Create();
        var server = new GatewayServer(new IGatewayBackend[] { new FakeBackend() }, "fake", log);
        var input = new MemoryStream();
        input.Write(BitConverter.GetBytes(1048577));
        input.Write(new byte[1048577]);
        input.Position = 0;
        var output = new MemoryStream();
        await server.RunAsync(input, output, CancellationToken.None);
        output.Position = 0;
        var frame = await NativeMessaging.ReadFrameAsync(output, CancellationToken.None);
        Assert.NotNull(frame);
        var msg = JsonSerializer.Deserialize<JsonElement>(frame);
        Assert.Equal(JsonRpc.ParseError, msg.GetProperty("error").GetProperty("code").GetInt32());
        Assert.Equal(JsonValueKind.Null,msg.GetProperty("id").ValueKind);
        Assert.Contains("帧长度",msg.GetProperty("error").GetProperty("message").GetString());
    }
}

/// <summary>Fake backend that implements vision + ASR for protocol v2 tests.</summary>
internal sealed class MultimodalFakeBackend : IGatewayBackend
{
    public bool Block { get; set; }
    public byte[]? Audio { get; private set; }
    public readonly TaskCompletionSource Started = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public string Id => "multi";
    public string Name => "Multimodal fake";
    public string Kind => "fake";
    public BackendCapabilities Capabilities => new(true, 10, 6000, SupportsVision: true, SupportsAsr: true);

    public Task<string[]> TranslateAsync(IReadOnlyList<string> texts, TranslateContext ctx, CancellationToken ct)
        => Task.FromResult(texts.Select(x => "[fake] " + x).ToArray());

    public IAsyncEnumerable<string>? StreamAsync(string text, TranslateContext ctx, CancellationToken ct) => null;

    public Task<BackendHealth> ProbeAsync(CancellationToken ct)
        => Task.FromResult(new BackendHealth(true, "ok"));

    public Task<ImageTranslateResult?> TranslateImageAsync(byte[] image, string mime, TranslateContext ctx, CancellationToken ct)
        => Task.FromResult<ImageTranslateResult?>(new ImageTranslateResult(new[] { new ImageSegment("hello", "[img] hello") }));

    public async Task<TranscriptResult?> TranscribeAsync(byte[] audio, string mime, TranslateContext ctx, CancellationToken ct)
    {
        Audio = audio;
        Started.TrySetResult();
        if (Block) await Task.Delay(Timeout.Infinite, ct);
        return new TranscriptResult("hello from audio", new[] { new TranscriptSegment(0, 1, "hello from audio") });
    }
}
