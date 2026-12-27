using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;

namespace PolyPage.Gateway.Tests;

internal sealed class LoopbackHttp : IAsyncDisposable
{
    private readonly WebApplication _app;
    public string Origin { get; }

    private LoopbackHttp(WebApplication app)
    {
        _app = app;
        Origin = app.Urls.Single();
    }

    public static async Task<LoopbackHttp> StartAsync(RequestDelegate handler)
    {
        var builder = WebApplication.CreateEmptyBuilder(new WebApplicationOptions());
        // The serving socket must own its ephemeral port continuously. A probe
        // followed by a second bind races other processes, even under a lock.
        builder.WebHost.UseKestrel(options => options.Listen(IPAddress.Loopback, 0));
        // Each fixture serves one test. Avoid allocating a set of queues per CPU per fixture.
        builder.WebHost.UseSockets(options => options.IOQueueCount = 1);
        var app = builder.Build();
        try
        {
            app.Run(handler);
            await app.StartAsync();
            return new LoopbackHttp(app);
        }
        catch
        {
            await app.DisposeAsync();
            throw;
        }
    }

    public Task StopAsync() => _app.StopAsync();

    public ValueTask DisposeAsync() => _app.DisposeAsync();
}
