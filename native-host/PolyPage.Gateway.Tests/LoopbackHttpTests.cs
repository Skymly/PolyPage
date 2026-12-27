using System.Diagnostics;
using Microsoft.AspNetCore.Http;

namespace PolyPage.Gateway.Tests;

public sealed class LoopbackHttpTests
{
    private const int Rounds = 32;

    [Fact]
    public async Task IndependentProcessesKeepDistinctLiveListeners()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var token = timeout.Token;
        using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false });
        var workers = new List<Process>();
        var errors = new Dictionary<Process, Task<string>>();
        try
        {
            for (int i = 0; i < 3; i++)
            {
                var start = new ProcessStartInfo("dotnet")
                {
                    ArgumentList = { typeof(LoopbackHttpTests).Assembly.Location, "--loopback-worker" },
                    UseShellExecute = false,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                };
                var worker = Process.Start(start)!;
                workers.Add(worker);
                errors.Add(worker, worker.StandardError.ReadToEndAsync(token));
            }

            for (int round = 0; round < Rounds; round++)
            {
                // All workers must own their ports at the same time, before any is released.
                var origins = await Task.WhenAll(workers.Select(async worker =>
                    await worker.StandardOutput.ReadLineAsync(token) ??
                    throw new InvalidOperationException(await errors[worker])));
                Assert.All(origins, url => Assert.StartsWith("http://127.0.0.1:", url));
                Assert.Equal(workers.Count, origins.Distinct().Count());
                var replies = await Task.WhenAll(origins.Select(url => client.GetStringAsync(url, token)));
                Assert.Equal(workers.Select(worker => $"{worker.Id}/{round}"), replies);
                foreach (var worker in workers) await worker.StandardInput.WriteLineAsync("next");
            }

            foreach (var worker in workers)
            {
                await worker.WaitForExitAsync(token);
                Assert.Equal(0, worker.ExitCode);
            }
        }
        finally
        {
            foreach (var worker in workers)
            {
                if (!worker.HasExited)
                {
                    worker.Kill(entireProcessTree: true);
                    await worker.WaitForExitAsync();
                }
                worker.Dispose();
            }
        }
    }

    private static async Task<int> Main(string[] args)
    {
        if (args is not ["--loopback-worker"]) return 1;
        for (int round = 0; round < Rounds; round++)
        {
            var body = $"{Environment.ProcessId}/{round}";
            await using var server = await LoopbackHttp.StartAsync(ctx => ctx.Response.WriteAsync(body));
            Console.WriteLine(server.Origin);
            if (await Console.In.ReadLineAsync() != "next") return 1;
        }
        return 0;
    }
}
