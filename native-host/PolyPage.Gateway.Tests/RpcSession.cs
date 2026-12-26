using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using PolyPage.Gateway.Backends;

namespace PolyPage.Gateway.Tests;

// Full duplex: tests can wait for a real reply while the gateway input stays open.
internal sealed class RpcSession : IAsyncDisposable
{
    private readonly LogFixture _fixture = new();
    private readonly GatewayLog _log;
    private readonly TcpClient _sender, _receiver;
    private readonly CancellationTokenSource _deadline = new(TimeSpan.FromSeconds(10));
    private readonly Task _run;

    private RpcSession(TcpClient sender, TcpClient receiver, IGatewayBackend[] backends, TimeProvider clock)
    {
        (_sender, _receiver) = (sender, receiver);
        sender.NoDelay = receiver.NoDelay = true;
        _log = _fixture.Create();
        var server = new GatewayServer(backends, backends[0].Id, _log,clock:clock);
        _run = server.RunAsync(receiver.GetStream(), receiver.GetStream(), _deadline.Token);
    }

    public static Task<RpcSession> Open(params IGatewayBackend[] backends) => Open(TimeProvider.System, backends);

    public static async Task<RpcSession> Open(TimeProvider clock, params IGatewayBackend[] backends)
    {
        using var listener = new TcpListener(IPAddress.Loopback,0);
        listener.Start();
        var sender = new TcpClient();
        await sender.ConnectAsync((IPEndPoint)listener.LocalEndpoint);
        return new RpcSession(sender, await listener.AcceptTcpClientAsync(), backends,clock);
    }

    public async Task Send(object request) =>
        await _sender.GetStream().WriteAsync(Pipe.Frame(request), _deadline.Token);

    public async Task<JsonElement> Read() => JsonSerializer.Deserialize<JsonElement>(
        await NativeMessaging.ReadFrameAsync(_sender.GetStream(),_deadline.Token) ?? throw new EndOfStreamException());

    public async Task<JsonElement> Call(int id, string method, object? args = null)
    {
        await Send(Pipe.Request(id,method,args));
        var reply = await Read();
        Assert.Equal(id,reply.GetProperty("id").GetInt32());
        return reply;
    }

    public async Task AssertNoMoreReplies()
    {
        var replies = _sender.GetStream();
        _sender.Client.Shutdown(SocketShutdown.Send);
        await _run.WaitAsync(_deadline.Token);
        _receiver.Client.Shutdown(SocketShutdown.Send);
        Assert.Null(await NativeMessaging.ReadFrameAsync(replies, _deadline.Token));
    }

    public async ValueTask DisposeAsync()
    {
        _sender.Dispose();
        try { await _run; }
        finally
        {
            _receiver.Dispose();
            _deadline.Dispose();
            _log.Dispose();
            _fixture.Dispose();
        }
    }
}
