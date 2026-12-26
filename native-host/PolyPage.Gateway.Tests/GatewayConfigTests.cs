using PolyPage.Gateway.Backends;
using Xunit;

namespace PolyPage.Gateway.Tests;

/// <summary>M-72: DPAPI covers HttpBackend headers values, not just named secret keys.</summary>
[CollectionDefinition("serial-gateway-config", DisableParallelization = true)]
public class SerialGatewayConfigCollection { }

[Collection("serial-gateway-config")]
public class GatewayConfigTests : IDisposable
{
    private readonly string _path = Path.Combine(Path.GetTempPath(), "polypage-gw-cfg-" + Guid.NewGuid().ToString("N") + ".json");
    private readonly string? _prev = Environment.GetEnvironmentVariable("POLYPAGE_GATEWAY_CONFIG");

    public GatewayConfigTests()
    {
        Environment.SetEnvironmentVariable("POLYPAGE_GATEWAY_CONFIG", _path);
    }

    public void Dispose()
    {
        Environment.SetEnvironmentVariable("POLYPAGE_GATEWAY_CONFIG", _prev);
        try { File.Delete(_path); } catch { /* temp */ }
    }

    [Fact]
    public async Task HeaderValuesAreEncryptedAtRestAndRestoredOnLoad()
    {
        var cfg = new GatewayConfig
        {
            DefaultBackend = "h",
            Http =
            {
                new HttpBackendConfig
                {
                    Id = "h",
                    ApiKey = "top-secret-key",
                    Headers = { ["Authorization"] = "Bearer header-secret" },
                },
            },
        };
        await GatewayConfig.SaveAsync(cfg);
        var raw = await File.ReadAllTextAsync(_path);
        Assert.Contains("$enc:", raw);
        Assert.DoesNotContain("Bearer header-secret", raw);
        Assert.DoesNotContain("top-secret-key", raw);

        var loaded = await GatewayConfig.LoadAsync();
        Assert.Equal("Bearer header-secret", loaded.Http[0].Headers["Authorization"]);
        Assert.Equal("top-secret-key", loaded.Http[0].ApiKey);
    }

    [Fact]
    public async Task ExplicitProtectionRewritesSecretsAndPreservesUnknownFields()
    {
        const string plainKey = "hand-entered-secret";
        const string plainHeader = "Bearer hand-entered-secret";
        await File.WriteAllTextAsync(_path, $$"""
        {
          "defaultBackend": "h",
          "futureSetting": { "keep": true },
          "http": [
            {
              "id": "h",
              "name": "fixture",
              "url": "http://127.0.0.1:9",
              "apiKey": "{{plainKey}}",
              "headers": { "Authorization": "{{plainHeader}}" },
              "futureBackendField": "keep-me"
            }
          ]
        }
        """);
        var before = await File.ReadAllTextAsync(_path);

        _ = await GatewayConfig.LoadAsync();
        Assert.Equal(before, await File.ReadAllTextAsync(_path));

        Assert.True(await GatewayConfig.ProtectSecretsAsync());
        var protectedText = await File.ReadAllTextAsync(_path);
        Assert.Contains("$enc:", protectedText);
        Assert.DoesNotContain(plainKey, protectedText);
        Assert.DoesNotContain(plainHeader, protectedText);
        Assert.Contains("futureSetting", protectedText);
        Assert.Contains("futureBackendField", protectedText);

        Assert.False(await GatewayConfig.ProtectSecretsAsync());
        Assert.Equal(protectedText, await File.ReadAllTextAsync(_path));
        var loaded = await GatewayConfig.LoadAsync();
        Assert.Equal(plainKey, loaded.Http[0].ApiKey);
        Assert.Equal(plainHeader, loaded.Http[0].Headers["Authorization"]);
    }

    [Theory]
    [InlineData("""{"http":[{"apiKey":"$enc:bad!"}]}""")]
    [InlineData("""{"http":[{"apiKey":"fixture","headers":{"X-Token":"$enc:AAAA"}}]}""")]
    [InlineData("""{"futureSetting":{"TOKEN":"$enc:"}}""")]
    public async Task UnreadableProtectedValuesAbortTheEntireUpdate(string raw)
    {
        await File.WriteAllTextAsync(_path, raw);
        var before = await File.ReadAllBytesAsync(_path);
        var error = await Assert.ThrowsAsync<InvalidDataException>(() => GatewayConfig.ProtectSecretsAsync());
        Assert.DoesNotContain("$enc:", error.Message);
        Assert.DoesNotContain("fixture", error.Message);
        Assert.Equal(before, await File.ReadAllBytesAsync(_path));
    }

    [Fact]
    public async Task InvalidConfigIsNotReplacedByProtectCommand()
    {
        const string invalid = "{ this is not json";
        await File.WriteAllTextAsync(_path, invalid);

        await Assert.ThrowsAnyAsync<Exception>(() => GatewayConfig.ProtectSecretsAsync());

        Assert.Equal(invalid, await File.ReadAllTextAsync(_path));
    }
}
