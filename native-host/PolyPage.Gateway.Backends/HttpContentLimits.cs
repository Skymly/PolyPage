using System.Text;

namespace PolyPage.Gateway.Backends;

/// <summary>M-74: cap outbound HTTP bodies so a huge backend reply cannot pin RAM.</summary>
public static class HttpContentLimits
{
    public const int MaxResponseBytes = 8 * 1024 * 1024;

    private static GatewayBackendException TooLarge(int limit) =>
        new(RpcCodes.InvalidResponse, $"后端响应超过 {limit} 字节上限");

    // Read one byte beyond the limit at most, including chunked SSE responses.
    public static async Task<Stream> OpenAsync(HttpContent content, CancellationToken ct, int limit = MaxResponseBytes)
    {
        if (content.Headers.ContentLength > limit) throw TooLarge(limit);
        return new BoundedStream(await content.ReadAsStreamAsync(ct), limit);
    }

    private sealed class BoundedStream(Stream source, int limit) : Stream
    {
        private int _read;
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
        {
            int remaining = limit - _read;
            var n = await source.ReadAsync(buffer.Length <= remaining ? buffer : buffer[..(remaining + 1)], ct);
            if (n > remaining) throw TooLarge(limit);
            _read += n;
            return n;
        }
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct)
            => ReadAsync(buffer.AsMemory(offset, count), ct).AsTask();
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        protected override void Dispose(bool disposing)
        {
            if (disposing) source.Dispose();
            base.Dispose(disposing);
        }
    }

    public static async Task<string> ReadBoundedStringAsync(
        HttpContent content,
        CancellationToken ct,
        int maxBytes = MaxResponseBytes)
    {
        await using var stream = await OpenAsync(content, ct, maxBytes);
        using var ms = new MemoryStream();
        var buffer = new byte[8192];
        while (true)
        {
            var n = await stream.ReadAsync(buffer.AsMemory(0, buffer.Length), ct);
            if (n == 0) break;
            ms.Write(buffer, 0, n);
        }
        return Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
    }
}
