using System.Net;
using System.Net.Sockets;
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

    public static Task<LoopbackHttp> StartAsync(RequestDelegate handler) =>
        StartOnPortAsync(handler, 0, () => new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp));

    internal static async Task<LoopbackHttp> StartOnPortAsync(
        RequestDelegate handler, int port, Func<Socket> createSocket)
    {
        var builder = WebApplication.CreateEmptyBuilder(new WebApplicationOptions());
        // The serving socket must own its ephemeral port continuously. A probe
        // followed by a second bind races other processes, even under a lock.
        builder.WebHost.UseKestrel(options => options.Listen(IPAddress.Loopback, port));
        Socket? listener = null;
        builder.WebHost.UseSockets(options =>
        {
            // Each fixture serves one test. Avoid allocating a set of queues per CPU per fixture.
            options.IOQueueCount = 1;
            options.CreateBoundListenSocket = endpoint =>
            {
                listener = createSocket();
                listener.Bind(endpoint);
                return listener;
            };
        });
        var app = builder.Build();
        try
        {
            app.Run(handler);
            await app.StartAsync();
            return new LoopbackHttp(app);
        }
        catch
        {
            // Kestrel only takes ownership after bind and listen succeed. A failed
            // ephemeral bind must not leave the socket open until finalization.
            listener?.Dispose();
            await app.DisposeAsync();
            throw;
        }
    }

    public Task StopAsync() => _app.StopAsync();

    public ValueTask DisposeAsync() => _app.DisposeAsync();
}
