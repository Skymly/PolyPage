using Microsoft.AspNetCore.Http;
using PolyPage.Gateway.Backends;
using Xunit;

namespace PolyPage.Gateway.Tests;

/// <summary>M-48: Whisper HTTP verbose_json path (CLI covered by M-15).</summary>
public class WhisperHttpTests
{
    private static async Task<TranscriptResult?> TranscribeAsync(string responseJson)
    {
        var received = new TaskCompletionSource<(string Method, string? Path)>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var sendResponse = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var server = await LoopbackHttp.StartAsync(async context =>
        {
            await context.Request.Body.CopyToAsync(Stream.Null, context.RequestAborted);
            received.SetResult((context.Request.Method, context.Request.Path.Value));
            // The client must not finish before the test has observed and checked the POST.
            await sendResponse.Task.WaitAsync(context.RequestAborted);
            context.Response.ContentType = "application/json";
            await context.Response.WriteAsync(responseJson);
        });
        var backend = new WhisperBackend(new WhisperBackendConfig
        {
            Id = "whisper-http",
            Url = server.Origin,
            Model = "whisper-1",
            TimeoutMs = 5000,
        });

        var request = received.Task;
        var transcription = backend.TranscribeAsync(
            new byte[] { 1, 2, 3 }, "audio/webm", new TranslateContext("en", "zh"), CancellationToken.None);
        try
        {
            // A client-side failure before the POST must not count as a rejected response.
            if (await Task.WhenAny(request, transcription) == transcription)
                throw new InvalidOperationException("Whisper completed before reaching the HTTP fixture.", transcription.Exception);

            var (method, path) = await request;
            Assert.Equal("POST", method);
            Assert.Equal("/v1/audio/transcriptions", path);
        }
        finally
        {
            sendResponse.TrySetResult();
        }
        return await transcription;
    }

    [Fact]
    public async Task HttpTranscribeParsesVerboseJson()
    {
        var result = await TranscribeAsync(
            """{"text":"hello world","segments":[{"start":0,"end":1.5,"text":"hello world"}]}""");
        Assert.Equal("hello world", result?.Text);
        Assert.NotNull(result?.Segments);
        Assert.Single(result!.Segments!);
        Assert.Equal(0, result.Segments![0].Start);
        Assert.Equal(1.5, result.Segments[0].End);
    }

    [Theory]
    [InlineData("{}")]
    [InlineData("{\"text\":\"\"}")]
    [InlineData("{\"error\":{\"message\":\"decode failed\"}}")]
    [InlineData("{\"segments\":[]}")]
    [InlineData("{\"error\":{\"message\":\"truncated\"")]
    [InlineData("{\"segments\":[{\"text\":\"missing timestamp\"}]}")]
    [InlineData("{\"segments\":[{\"start\":2,\"end\":1,\"text\":\"invalid range\"}]}")]
    [InlineData("not valid JSON")]
    public Task HttpTranscribeRejectsStructuredResponsesWithoutContent(string responseJson)
        => AssertInvalidResponseAsync(responseJson);

    private static async Task AssertInvalidResponseAsync(string responseJson)
    {
        var error = await Assert.ThrowsAsync<GatewayBackendException>(() => TranscribeAsync(responseJson));
        Assert.Equal(RpcCodes.InvalidResponse, error.RpcCode);
    }

    [Fact]
    public async Task ConcurrentWhisperListenersRejectEmptyText()
    {
        // Each request needs an independent listener, just as separate test classes do.
        await Parallel.ForEachAsync(Enumerable.Range(0, 128),
            new ParallelOptions { MaxDegreeOfParallelism = 8 },
            (_, _) => new ValueTask(AssertInvalidResponseAsync("""{"text":""}""")));
    }
}
