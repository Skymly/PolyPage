using System.Net;
using System.Net.Sockets;

namespace PolyPage.Gateway.Tests;

internal static class LoopbackHttp
{
    private static readonly Lock Startup = new();

    // HttpListener cannot bind port zero. Keep other fixtures from picking
    // the same port between releasing the TCP probe and registering the prefix.
    public static string Start(HttpListener listener)
    {
        lock (Startup)
        {
            using var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            var origin = "http://" + probe.LocalEndpoint;
            listener.Prefixes.Add(origin + "/");
            probe.Stop();
            listener.Start();
            return origin;
        }
    }
}
