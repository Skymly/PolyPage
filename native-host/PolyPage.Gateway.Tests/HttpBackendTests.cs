using System.Net;
using System.Text;
using System.Text.Json;
using PolyPage.Gateway.Backends;
using Xunit;

namespace PolyPage.Gateway.Tests;

/// <summary>
/// HttpBackend contract tests against a local HttpListener stub:
/// body template rendering, auth header, response path parsing, error mapping.
/// </summary>
public class HttpBackendTests : IDisposable
{
    private readonly HttpListener _listener = new();
    private readonly string _baseUrl;
    private string _responseJson = "{}";
    private int _responseStatus = 200;
    private string _lastBody = "";
    private string _lastAuth = "";
    private string _lastMethod = "";
    private string _lastUrl = "";
    private int _calls;

    public HttpBackendTests()
    {
        var port = GetFreePort();
        _baseUrl = $"http://127.0.0.1:{port}/";
        _listener.Prefixes.Add(_baseUrl);
        _listener.Start();
        _ = Task.Run(async () =>
        {
            while (_listener.IsListening)
            {
                HttpListenerContext ctx;
                try
                {
                    ctx = await _listener.GetContextAsync();
                }
                catch
                {
                    break;
                }
                using var reader = new StreamReader(ctx.Request.InputStream, Encoding.UTF8);
                _lastBody = await reader.ReadToEndAsync();
                _lastAuth = ctx.Request.Headers["Authorization"] ?? "";
                _lastMethod = ctx.Request.HttpMethod;
                _calls++;
                _lastUrl = ctx.Request.Url?.ToString() ?? "";
                var payload = Encoding.UTF8.GetBytes(_responseJson);
                ctx.Response.StatusCode = _responseStatus;
                ctx.Response.ContentType = "application/json";
                ctx.Response.OutputStream.Write(payload);
                ctx.Response.Close();
            }
        });
    }

    private static int GetFreePort()
    {
        var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    private HttpBackend MakeBackend(string responsePath) => new(new HttpBackendConfig
    {
        Id = "stub",
        Url = _baseUrl + "translate",
        ApiKey = "secret-key",
        BodyTemplate = "{ \"q\": {{texts}}, \"from\": \"{{sourceLanguage}}\", \"to\": \"{{targetLanguage}}\" }",
        ResponsePath = responsePath,
        TimeoutMs = 5000,
    });

    [Fact]
    public async Task RendersTemplateAndParsesResponsePath()
    {
        _responseJson = "{\"data\":{\"translations\":[\"一\",\"二\"]}}";
        var backend = MakeBackend("data.translations");
        var result = await backend.TranslateAsync(
            new[] { "one", "two" }, new TranslateContext("en", "zh"), CancellationToken.None);
        Assert.Equal(new[] { "一", "二" }, result);

        using var doc = JsonDocument.Parse(_lastBody);
        Assert.Equal(new[] { "one", "two" },
            doc.RootElement.GetProperty("q").EnumerateArray().Select(e => e.GetString()).ToArray());
        Assert.Equal("en", doc.RootElement.GetProperty("from").GetString());
        Assert.Equal("Bearer secret-key", _lastAuth);
    }

    [Fact]
    public async Task EscapesQuotesInLanguageAndApiKeyInsideJsonString()
    {
        _responseJson = "{\"data\":{\"translations\":[\"一\"]}}";
        var backend = new HttpBackend(new HttpBackendConfig
        {
            Id = "stub",
            Url = _baseUrl + "translate",
            ApiKey = "k\"ey",
            BodyTemplate = "{ \"q\": {{texts}}, \"from\": \"{{sourceLanguage}}\", \"to\": \"{{targetLanguage}}\", \"key\": \"{{apiKey}}\", \"title\": \"{{documentTitle}}\", \"section\": \"{{section}}\", \"terms\": \"{{glossary}}\" }",
            ResponsePath = "data.translations",
            TimeoutMs = 5000,
        });
        var source = "Pay $$ today\n\"Use {{section}} {{targetLanguage}}.\"";
        await backend.TranslateAsync(new[] { source }, new TranslateContext("en\"x", "zh", "Guide", "TCP", "port = 端口"), CancellationToken.None);
        using var doc = JsonDocument.Parse(_lastBody);
        Assert.Equal("en\"x", doc.RootElement.GetProperty("from").GetString());
        Assert.Equal("k\"ey", doc.RootElement.GetProperty("key").GetString());
        Assert.Equal(source, doc.RootElement.GetProperty("q")[0].GetString());
        Assert.Equal("Guide", doc.RootElement.GetProperty("title").GetString());
        Assert.Equal("TCP", doc.RootElement.GetProperty("section").GetString());
        Assert.Equal("port = 端口", doc.RootElement.GetProperty("terms").GetString());
    }

    [Fact]
    public async Task MapsHttp500ToServerRpcCode()
    {
        _responseStatus = 500;
        _responseJson = "{}";
        var backend = MakeBackend("data.translations");
        var ex = await Assert.ThrowsAsync<GatewayBackendException>(
            () => backend.TranslateAsync(new[] { "x" }, new TranslateContext("en", "zh"), CancellationToken.None));
        Assert.Equal(RpcCodes.Server, ex.RpcCode);
    }

    [Fact]
    public async Task MissingResponsePathIsInvalidResponse()
    {
        _responseJson = "{\"other\":1}";
        var backend = MakeBackend("data.translations");
        var ex = await Assert.ThrowsAsync<GatewayBackendException>(
            () => backend.TranslateAsync(new[] { "x" }, new TranslateContext("en", "zh"), CancellationToken.None));
        Assert.Equal(RpcCodes.InvalidResponse, ex.RpcCode);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("""{ "q": {{texts}} }""")]
    [InlineData("""{ "q": {{text}} }""")]
    public async Task GetCarriesEachTextAsEncodedQueryDataWithoutARequestBody(string? template)
    {
        _responseJson = "{\"data\":{\"translations\":[\"一\",\"二\"]}}";
        var config = new HttpBackendConfig
        {
            Id = "get-stub",
            Url = _baseUrl + "get?fixed=1",
            Method = "GET",
            ApiKey = "secret-key",
            ResponsePath = "data.translations",
            TimeoutMs = 5000,
        };
        if (template != null) config.BodyTemplate = template;
        var backend = new HttpBackend(config);

        var result = await backend.TranslateAsync(
            new[] { "one", "two & \"quoted\"" },
            new TranslateContext("en", "zh"),
            CancellationToken.None);

        Assert.Equal(new[] { "一", "二" }, result);
        Assert.Equal(1, _calls);
        Assert.Equal("GET", _lastMethod);
        Assert.Equal("", _lastBody);
        var uri = new Uri(_lastUrl);
        var query = uri.Query.TrimStart('?')
            .Split('&', StringSplitOptions.RemoveEmptyEntries)
            .Select(part => part.Split('=', 2))
            .ToLookup(parts => Uri.UnescapeDataString(parts[0]), parts =>
                parts.Length > 1 ? Uri.UnescapeDataString(parts[1]) : "");
        Assert.Equal("1", query["fixed"].Single());
        Assert.Equal(new[] { "one", "two & \"quoted\"" }, query["q"].ToArray());
        Assert.Equal("en", query["source"].Single());
        Assert.Equal("zh", query["target"].Single());
        Assert.Equal("secret-key", _lastAuth.Replace("Bearer ", ""));
    }

    [Fact]
    public async Task ExplicitSingleGetIgnoresBatchBodyTemplate()
    {
        _responseJson = """{"data":{"translations":["ok"]}}""";
        var backend = new HttpBackend(new HttpBackendConfig
        {
            Url = _baseUrl + "translate", Method = " get ", BatchGet = false,
            BodyTemplate = "{{texts}}", ResponsePath = "data.translations",
        });
        var result = await backend.TranslateAsync(["one", "two"], new("en", "zh"), default);
        Assert.Equal(new[] { "ok", "ok" }, result);
        Assert.Equal(2, _calls);
        Assert.Equal("GET", _lastMethod);
        Assert.Equal("", _lastBody);
        Assert.Equal("?text=two&q=two&source=en&target=zh", new Uri(_lastUrl).Query);
    }

    [Fact]
    public async Task CountMismatchIsInvalidResponse()
    {
        _responseJson = "{\"data\":{\"translations\":[\"only\"]}}";
        var backend = MakeBackend("data.translations");
        var ex = await Assert.ThrowsAsync<GatewayBackendException>(
            () => backend.TranslateAsync(new[] { "a", "b" }, new TranslateContext("en", "zh"), CancellationToken.None));
        Assert.Equal(RpcCodes.InvalidResponse, ex.RpcCode);
    }

    [Fact]
    public async Task ProbeDistinguishesUnverifiedConfigurationAndInvalidUrls()
    {
        var backend = MakeBackend("data.translations");
        var health = await backend.ProbeAsync(CancellationToken.None);
        Assert.False(health.Ok);
        Assert.Contains("未探测", health.Detail);
        Assert.DoesNotContain(_baseUrl, health.Detail);
        foreach(var url in new[] {"bad", "file:///bad", "http://"})
        {
            var invalid=await new HttpBackend(new HttpBackendConfig {Url=url}).ProbeAsync(default);
            Assert.False(invalid.Ok);
            Assert.Contains("无效",invalid.Detail);
            var voice=await new WhisperBackend(new WhisperBackendConfig {Url=url}).ProbeAsync(default);
            Assert.False(voice.Ok);
            Assert.Contains("无效",voice.Detail);
        }
        var cli=await new WhisperBackend(new WhisperBackendConfig {Command="fixture"}).ProbeAsync(default);
        Assert.False(cli.Ok);
        Assert.Contains("未探测",cli.Detail);
    }

    public void Dispose()
    {
        try
        {
            _listener.Stop();
            _listener.Close();
        }
        catch
        {
            // ignore
        }
    }
}
