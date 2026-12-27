using System.Diagnostics;
using System.Text;
using System.Threading.Channels;
using Microsoft.AspNetCore.Http;
using PolyPage.Gateway.Backends;

namespace PolyPage.Gateway.Tests;

// Keep real timers and process startup out of contention with the other gateway fixtures.
[CollectionDefinition("gateway-timing", DisableParallelization = true)]
public sealed class GatewayTimingCollection { }

[Collection("gateway-timing")]
public sealed class HttpTransportTests : IAsyncLifetime
{
    private LoopbackHttp _server = null!;
    private string _url => _server.Origin;
    private readonly CancellationTokenSource _stop = new(TimeSpan.FromSeconds(10));
    private readonly CancellationTokenSource _shutdown = new();
    private static readonly TranslateContext Context = new("en", "zh");
    private readonly Channel<PendingResponse> _requests = Channel.CreateUnbounded<PendingResponse>();

    // Hold the HTTP handler open while the test controls each write and disconnect.
    private sealed class PendingResponse(HttpContext context) : IDisposable
    {
        public HttpResponse Response => context.Response;
        private readonly TaskCompletionSource _finished = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task Finished => _finished.Task;
        public void Abort() => context.Abort();
        public void Complete() => _finished.TrySetResult();
        public void Dispose() => Complete();
    }

    public async Task InitializeAsync()
    {
        _server = await LoopbackHttp.StartAsync(async context =>
        {
            await context.Request.Body.CopyToAsync(Stream.Null, _stop.Token);
            var pending = new PendingResponse(context);
            await _requests.Writer.WriteAsync(pending, _stop.Token);
            // Cancelling the client must not race a server-side disconnect.
            await pending.Finished.WaitAsync(_shutdown.Token);
        });
    }

    private ValueTask<PendingResponse> Accept() => _requests.Reader.ReadAsync(_stop.Token);

    private static async Task Drain(OllamaBackend backend, CancellationToken ct)
    {
        await foreach (var _ in backend.StreamAsync("hello", Context, ct)!) { }
    }

    [Fact]
    public async Task InterruptedStreamBodyAfterDeltaIsANetworkFailure()
    {
        var backend = new OllamaBackend(new() { BaseUrl = _url, Model = "fixture" });
        await using var stream = backend.StreamAsync("hello", Context, _stop.Token)!.GetAsyncEnumerator();
        var first = stream.MoveNextAsync().AsTask();
        using var reply = await Accept();
        var response = reply.Response;
        var bytes = Encoding.UTF8.GetBytes("data: {\"choices\":[{\"delta\":{\"content\":\"part\"}}]}\n\n");
        response.ContentLength = bytes.Length + 100;
        await response.Body.WriteAsync(bytes, _stop.Token);
        await response.Body.FlushAsync(_stop.Token);
        Assert.True(await first);
        Assert.Equal("part", stream.Current);
        reply.Abort();
        var error = await Assert.ThrowsAsync<GatewayBackendException>(() => stream.MoveNextAsync().AsTask());
        Assert.Equal(RpcCodes.Network, error.RpcCode);
    }

    [Theory]
    [InlineData("discovery")]
    [InlineData("headers")]
    [InlineData("body")]
    [InlineData("tail")]
    [InlineData("cancel")]
    public async Task OneDeadlineIncludingDiscoveryAndStreamingTail(string stage)
    {
        // Spend half the budget on discovery. A fresh timeout for chat would
        // take at least 1.5 budgets, well beyond the 1.25 allowed below.
        const int timeoutMs = 3_000;
        const int discoveryDelayMs = timeoutMs / 2;
        var backend = new OllamaBackend(new() { BaseUrl = _url, TimeoutMs = timeoutMs });
        var sw = Stopwatch.StartNew();
        var work = Drain(backend, _stop.Token);
        using var tags = await Accept();
        if (stage != "discovery")
        {
            await Task.Delay(discoveryDelayMs);
            await tags.Response.WriteAsync("""{"models":[{"name":"fixture"}]}""");
            tags.Complete();
            using var chat = await Accept();
            if (stage != "headers")
            {
                await chat.Response.Body.WriteAsync(Encoding.UTF8.GetBytes(stage == "tail"
                    ? "data: {\"choices\":[{\"delta\":{\"content\":\"a\"},\"finish_reason\":\"stop\"}]}\n\n"
                    : "data: {"));
                await chat.Response.Body.FlushAsync();
            }
            if (stage == "cancel")
            {
                _stop.Cancel();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => work);
                return;
            }
            await CheckDeadline();
        }
        else await CheckDeadline();

        async Task CheckDeadline()
        {
            var error = await Assert.ThrowsAsync<GatewayBackendException>(
                () => work.WaitAsync(TimeSpan.FromMilliseconds(2 * timeoutMs)));
            Assert.Equal(-32002, error.RpcCode);
            Assert.InRange(sw.ElapsedMilliseconds, timeoutMs - 100, timeoutMs + discoveryDelayMs / 2);
        }
    }

    [Theory]
    [InlineData("http", """{"result":["ok"]}""")]
    [InlineData("whisper", """{"text":"ok"}""")]
    [InlineData("ollama", """{"choices":[{"message":{"content":"ok"}}]}""")]
    [InlineData("vision", """{"choices":[{"message":{"content":"[{\"text\":\"ok\"}]"}}]}""")]
    [InlineData("stream", "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")]
    public async Task ChecksLimitBeforeWaitingForTheRestOfTheBody(string backend, string sample)
    {
        const int max = 8388608;
        var ollama = new OllamaBackend(new() { BaseUrl = _url, Model = "fixture", SupportsVision = true });
        foreach (var (size, knownLength) in new[] { (sample.Length, false), (max, true), (max+1, false), (max+1, true) })
        {
            var token = _stop.Token;
            Task work = backend switch
            {
                "http" => new HttpBackend(new() { Url = _url, BodyTemplate = "{}", ResponsePath = "result" })
                    .TranslateAsync(["hello"], Context, token),
                "whisper" => new WhisperBackend(new() { Url = _url })
                    .TranscribeAsync([1,2,3], "audio/webm", Context, token),
                "vision" => ollama.TranslateImageAsync([1,2,3], "image/png", Context, token),
                "stream" => Drain(ollama, token),
                _ => ollama.TranslateAsync(["hello"], Context, token),
            };
            using var reply = await Accept();
            var response = reply.Response;
            if (knownLength) response.ContentLength = size > max ? size + max : size;
            // Never finish an oversized reply. A buffering client waits forever here.
            var bytes = Encoding.ASCII.GetBytes(sample.PadLeft(size));
            if (backend == "stream" && size > sample.Length)
            {
                for (var i = 0; i < size - sample.Length; i += 4096) bytes[i] = (byte)':';
                for (var i = 4095; i < size - sample.Length; i += 4096) bytes[i] = (byte)'\n';
                bytes[size - sample.Length - 1] = (byte)'\n';
            }
            try
            {
                await response.Body.WriteAsync(bytes,token);
                if (size <= max) reply.Complete();
            }
            catch (IOException) when (knownLength && size > max) { /* early close on Content-Length */ }
            if (size <= max) await work.WaitAsync(TimeSpan.FromSeconds(3));
            else
            {
                var error = await Assert.ThrowsAsync<GatewayBackendException>(() => work.WaitAsync(TimeSpan.FromSeconds(2)));
                Assert.Equal(-32006, error.RpcCode);
                Assert.Contains("8388608", error.Message);
                reply.Abort();
            }
        }
    }

    public async Task DisposeAsync()
    {
        _stop.Cancel();
        _shutdown.Cancel();
        await _server.DisposeAsync();
        _shutdown.Dispose();
        _stop.Dispose();
    }
}
