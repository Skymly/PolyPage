using System.Diagnostics;
using PolyPage.Gateway.Backends;
using Xunit;

namespace PolyPage.Gateway.Tests;

/// <summary>M-15: Whisper CLI ArgumentList, concurrent stdio, timeout, Kill.</summary>
[Collection("gateway-timing")]
public class WhisperBackendTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "whisper test " + Guid.NewGuid().ToString("N"));

    public WhisperBackendTests() => Directory.CreateDirectory(_dir);

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { /* temp */ }
    }

    private static string NodeExe()
    {
        var pf = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
        if (File.Exists(pf)) return pf;
        throw new InvalidOperationException("node.exe with a space in the path is required for M-15");
    }

    private WhisperBackend Cli(string scriptName, string scriptBody, int timeoutMs = 15_000, string extraQuotedArg = "")
    {
        var script = Path.Combine(_dir, scriptName);
        File.WriteAllText(script, scriptBody);
        var command = $"\"{NodeExe()}\" \"{script}\"";
        if (!string.IsNullOrEmpty(extraQuotedArg))
            command += $" \"{extraQuotedArg}\"";
        return new WhisperBackend(new WhisperBackendConfig
        {
            Id = "whisper-cli",
            Command = command,
            TimeoutMs = timeoutMs,
        });
    }

    [Theory]
    [InlineData("whisper-cli.exe", "audio/webm;codecs=opus", "webm")]
    [InlineData("whisper-cli", "audio/mp4", "mp4")]
    [InlineData("main.exe", "audio/webm", "webm")]
    public async Task StandardCliRejectsUnsupportedContainersBeforeLaunch(string file, string mime, string format)
    {
        var backend = new WhisperBackend(new()
        {
            Command = $"\"{Path.Combine(_dir, file)}\" -m \"{{model}}\" -f \"{{input}}\"",
        });
        var health = await backend.ProbeAsync(default);
        Assert.False(health.Ok);
        Assert.Contains("FFmpeg", health.Detail);
        var error = await Assert.ThrowsAsync<GatewayBackendException>(() =>
            backend.TranscribeAsync([1, 2, 3], mime, new("en", "zh"), default));
        Assert.Equal(RpcCodes.Config, error.RpcCode);
        Assert.Contains(format, error.Message);
        Assert.Contains("commandInputFormats", error.Message);
        Assert.DoesNotContain(_dir, error.Message);
    }

    [Theory]
    [InlineData("audio/webm;codecs=opus", "webm")]
    [InlineData("audio/mp4", "mp4")]
    [InlineData("audio/x-wav", "wav")]
    public async Task DeclaredFormatsReachWrapperUnchangedAndTemporaryInputIsDeleted(string mime, string extension)
    {
        var script = Path.Combine(_dir, "decode.mjs");
        File.WriteAllText(script, """
            import fs from 'node:fs';
            const p = process.argv[2];
            console.log(JSON.stringify({text: fs.readFileSync(p).toString('hex') + ' ' + p}));
            """);
        var backend = new WhisperBackend(new()
        {
            Command = $"\"{NodeExe()}\" \"{script}\" \"{{input}}\"",
            CommandInputFormats = ["WAV", ".webm", "mp4", "mp4"],
        });
        Assert.Equal(new[] { "wav", "webm", "mp4" }, backend.Capabilities.AsrInputFormats);
        var result = await backend.TranscribeAsync([1, 2, 3], mime, new("en", "zh"), default);
        Assert.NotNull(result);
        Assert.StartsWith("010203 ", result.Text);
        Assert.EndsWith("." + extension, result.Text);
        Assert.False(File.Exists(result.Text[7..]));
    }

    [Fact]
    public async Task MalformedCommandDoesNotPreventOtherBackendsFromLoading()
    {
        var backend = new WhisperBackend(new() { Command = "\"\"" });
        Assert.Empty(backend.Capabilities.AsrInputFormats!);
        Assert.False((await backend.ProbeAsync(default)).Ok);
        var error = await Assert.ThrowsAsync<GatewayBackendException>(() =>
            backend.TranscribeAsync([1, 2, 3], "audio/webm", new("en", "zh"), default));
        Assert.Equal(RpcCodes.Config, error.RpcCode);
    }

    [Fact]
    public void ExplicitDecoderDeclarationOverridesStandardCliDefaultsAndHttpIgnoresIt()
    {
        const string command = "whisper-cli -f {input}";
        Assert.Equal(new[] { "flac", "mp3", "ogg", "wav" },
            new WhisperBackend(new() { Command = command }).Capabilities.AsrInputFormats);
        Assert.Equal(new[] { "webm" }, new WhisperBackend(new()
            { Command = command, CommandInputFormats = ["webm"] }).Capabilities.AsrInputFormats);
        Assert.Null(new WhisperBackend(new() { Url = "http://127.0.0.1", CommandInputFormats = ["wav"] })
            .Capabilities.AsrInputFormats);
    }

    [Fact]
    public async Task QuotedPathWithSpacesStartsNodeAndParsesJson()
    {
        var backend = Cli("echo.mjs", "process.stdout.write(JSON.stringify({text:'hello from cli'}));");
        var result = await backend.TranscribeAsync(new byte[] { 1, 2, 3 }, "audio/webm", new TranslateContext("en", "zh"), CancellationToken.None);
        Assert.Equal("hello from cli", result?.Text);
    }

    [Fact]
    public async Task AcceptsPlainWhisperTranscriptOnStdout()
    {
        var backend = Cli("transcribe.mjs", "process.stdout.write('  Ask not what your country can do for you.\\n');");
        var result = await backend.TranscribeAsync(new byte[] { 1 }, "audio/webm", new TranslateContext("en", "zh"), CancellationToken.None);
        Assert.Equal("Ask not what your country can do for you.", result?.Text);
        Assert.Null(result?.Segments);
    }

    [Fact]
    public async Task EmptyStdoutIsAnInvalidResponse()
    {
        var backend = Cli("empty.mjs", "process.stdout.write('  \\n');");
        var error = await Assert.ThrowsAsync<GatewayBackendException>(
            () => backend.TranscribeAsync(new byte[] { 1 }, "audio/webm", new TranslateContext("en", "zh"), CancellationToken.None));
        Assert.Equal(RpcCodes.InvalidResponse, error.RpcCode);
    }

    [Fact]
    public async Task ConcurrentStderrFloodDoesNotDeadlock()
    {
        var backend = Cli(
            "flood.mjs",
            "process.stderr.write('x'.repeat(2_000_000)); process.stdout.write(JSON.stringify({text:'ok'}));",
            timeoutMs: 10_000);
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var result = await backend.TranscribeAsync(new byte[] { 1 }, "audio/webm", new TranslateContext("en", "zh"), cts.Token);
        Assert.Equal("ok", result?.Text);
    }

    [Fact]
    public async Task TimeoutKillsTheChildProcess()
    {
        var pidFile = Path.Combine(_dir, "hang.pid");
        var backend = Cli(
            "hang.cjs",
            "const fs=require('fs'); fs.writeFileSync(process.argv[2], String(process.pid)); setInterval(()=>{}, 1000);\n",
            timeoutMs: 1500,
            extraQuotedArg: pidFile);
        var err = await Assert.ThrowsAsync<GatewayBackendException>(
            () => backend.TranscribeAsync(new byte[] { 1 }, "audio/webm", new TranslateContext("en", "zh"), CancellationToken.None));
        Assert.Equal(RpcCodes.Timeout, err.RpcCode);
        await Task.Delay(200);
        Assert.True(File.Exists(pidFile));
        var pid = int.Parse(File.ReadAllText(pidFile));
        Assert.True(ProcessGone(pid));
    }

    [Fact]
    public async Task CancelKillsTheChildProcess()
    {
        var pidFile = Path.Combine(_dir, "cancel.pid");
        var backend = Cli(
            "cancel.cjs",
            "const fs=require('fs'); fs.writeFileSync(process.argv[2], String(process.pid)); setInterval(()=>{}, 1000);\n",
            timeoutMs: 30_000,
            extraQuotedArg: pidFile);
        using var cts = new CancellationTokenSource();
        var task = backend.TranscribeAsync(new byte[] { 1 }, "audio/webm", new TranslateContext("en", "zh"), cts.Token);
        await WaitForFile(pidFile, TimeSpan.FromSeconds(5));
        var pid = int.Parse(File.ReadAllText(pidFile));
        cts.Cancel();
        var err = await Assert.ThrowsAsync<GatewayBackendException>(() => task);
        Assert.Equal(RpcCodes.Aborted, err.RpcCode);
        await Task.Delay(200);
        Assert.True(ProcessGone(pid));
    }

    [Fact]
    public void SplitCommandLineKeepsQuotedExecutableWithSpaces()
    {
        var (file, args) = WhisperCli.SplitCommandLine("\"C:\\Program Files\\whisper\\main.exe\" -m model -f input.wav");
        Assert.Equal(@"C:\Program Files\whisper\main.exe", file);
        Assert.Equal(new[] { "-m", "model", "-f", "input.wav" }, args);
    }

    private static async Task WaitForFile(string path, TimeSpan timeout)
    {
        var until = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < until)
        {
            if (File.Exists(path) && new FileInfo(path).Length > 0) return;
            await Task.Delay(20);
        }
        throw new TimeoutException("pid file was not written");
    }

    private static bool ProcessGone(int pid)
    {
        try
        {
            var proc = Process.GetProcessById(pid);
            return proc.HasExited;
        }
        catch (ArgumentException)
        {
            return true;
        }
    }
}
