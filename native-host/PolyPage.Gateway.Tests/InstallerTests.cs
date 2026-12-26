using System.Text.Json;
using PolyPage.Gateway;
using Xunit;

namespace PolyPage.Gateway.Tests;

public sealed class InstallerTests
{
    [Fact]
    public void CustomHostPathsCannotAliasManifestsOrSettings()
    {
        using var temp = new LogFixture();
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { Path.Combine(temp.Root,"gateway.json") };
        foreach (var host in new[] { Installer.DefaultHostName, "GaTeWaY", Installer.DefaultHostName+".FiReFoX",
            Installer.DefaultHostName+".firefox.firefox", "gateway.firefox", "com.example.test" })
        {
            var (chromium, firefox)=Installer.ManifestPaths(temp.Root,host);
            Assert.True(paths.Add(chromium));
            Assert.True(paths.Add(firefox));
            if (host == Installer.DefaultHostName || host=="com.example.test")
                Assert.Equal(Path.Combine(temp.Root,host+".json"),chromium);
            Assert.Equal(chromium,Installer.ManifestPaths(temp.Root,host.ToLowerInvariant()).Chromium,ignoreCase:true);
        }
        Assert.Throws<ArgumentException>(()=>Installer.ManifestPaths(temp.Root,@"..\gateway"));
        var old=Path.Combine(temp.Root,"other.firefox.json");
        File.WriteAllText(old,JsonSerializer.Serialize(Installer.ChromiumManifest("other.firefox","fixture.exe",[])));
        Assert.False(Installer.OwnsManifest(old,"other",true));
        Assert.True(Installer.OwnsManifest(old,"other.firefox",false));
    }
    [Theory]
    [InlineData("com.skymly.polypage.dev-test", false)]
    [InlineData("com.skymly.polypage.Dev", false)]
    [InlineData("com.skymly.polypage.gateway..smoke", false)]
    [InlineData("com.skymly.polypage.gateway.", false)]
    [InlineData("com.skymly.polypage.dev_test.2026", true)]
    [InlineData("com.skymly.polypage.gateway.smoke", true)]
    public void NewHostMustUseCrossBrowserCharacters(string name, bool accepted) =>
        Assert.Equal(accepted, Installer.ValidHostName(name));

    [Theory]
    [InlineData("", 0, 3)]
    [InlineData("Google", 2, 2)]
    [InlineData("Microsoft", 2, 2)]
    [InlineData("Mozilla", 2, 2)]
    [InlineData("Software", 1, 0)]
    public void FailedRegistrationHasDistinctExitAndStillAttemptsAllBrowsers(string denied, int exit, int successes)
    {
        using var output = new StringWriter();
        using var error = new StringWriter();
        var writes = new List<(string, string)>();
        var result = Installer.RegisterManifests("fixture", "chrome.json", "firefox.json", (key, path) =>
        {
            writes.Add((key, path));
            if (denied.Length > 0 && key.Contains(denied)) throw new UnauthorizedAccessException("fixture denied");
        }, output, error);
        Assert.Equal(new[]
        {
            (@"Software\Google\Chrome\NativeMessagingHosts\fixture", "chrome.json"),
            (@"Software\Microsoft\Edge\NativeMessagingHosts\fixture", "chrome.json"),
            (@"Software\Mozilla\NativeMessagingHosts\fixture", "firefox.json"),
        }, writes);
        Assert.Equal(exit, result);
        Assert.Equal(successes, output.ToString().Split("已注册:").Length - 1);
        if (exit == 0)
        {
            Assert.Empty(error.ToString());
            Assert.Contains("安装完成", output.ToString());
        }
        else
        {
            Assert.DoesNotContain("安装完成", output.ToString());
            Assert.Contains(denied, error.ToString());
            Assert.Contains($"{successes}/3", error.ToString());
        }
    }

    [Fact]
    public void DefaultHostKeepsHistoricalExeName()
    {
        Assert.Equal("PolyPage.Gateway.exe", Installer.InstalledExecutableFileName(Installer.DefaultHostName));
    }

    [Fact]
    public void AlternateHostUsesOwnExeFile()
    {
        Assert.Equal(
            "com.skymly.polypage.gateway.smoke.exe",
            Installer.InstalledExecutableFileName("com.skymly.polypage.gateway.smoke"));
    }

    [Fact]
    public void ChromeOriginMustBeExtensionUrlWithTrailingSlash()
    {
        Assert.True(Installer.IsChromeExtensionOrigin("chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef/"));
        Assert.True(Installer.IsChromeExtensionOrigin("chrome-extension://placeholder/"));
        Assert.False(Installer.IsChromeExtensionOrigin("https://evil.example/"));
        Assert.False(Installer.IsChromeExtensionOrigin("chrome-extension://placeholder"));
        Assert.False(Installer.IsChromeExtensionOrigin(""));
    }

    [Fact]
    public void AllowOriginsReplaceTheStoredList()
    {
        var stored = new[] { "chrome-extension://oldidoldidoldidoldidoldidoldido/" };
        var next = Installer.ResolveOrigins(stored, ["chrome-extension://placeholder/"]);
        Assert.Equal(["chrome-extension://placeholder/"], next);
    }

    [Fact]
    public void EmptyAllowKeepsStoredOrigins()
    {
        var stored = new[] { "chrome-extension://placeholder/" };
        Assert.Equal(stored, Installer.ResolveOrigins(stored, []));
    }

    [Fact]
    public void ExplicitAllowArgumentsKeepAllProvidedOriginsAndOnlyThoseOrigins()
    {
        var stored = new[] { "chrome-extension://oldidoldidoldidoldidoldidoldido/" };
        var next = Installer.ResolveOrigins(
            stored,
            ["chrome-extension://firstfirstfirstfirstfirstfirst/", "chrome-extension://secondsecondsecondsecondsecondsecond/"]);
        Assert.Equal(
            ["chrome-extension://firstfirstfirstfirstfirstfirst/", "chrome-extension://secondsecondsecondsecondsecondsecond/"],
            next);
        Assert.DoesNotContain(stored[0], next);
    }

    [Fact]
    public void ChromiumManifestOmitsFirefoxAllowedExtensions()
    {
        var json = JsonSerializer.Serialize(
            Installer.ChromiumManifest("com.skymly.polypage.gateway", @"C:\gw.exe", ["chrome-extension://placeholder/"]));
        Assert.Contains("allowed_origins", json);
        Assert.DoesNotContain("allowed_extensions", json);
        var fx = JsonSerializer.Serialize(
            Installer.FirefoxManifest("com.skymly.polypage.gateway", @"C:\gw.exe", [Installer.DefaultGeckoId]));
        Assert.Contains("allowed_extensions", fx);
        Assert.DoesNotContain("allowed_origins", fx);
    }

    [Fact]
    public void UninstallRemovesGatewayJsonOnlyForDefaultHost()
    {
        Assert.True(Installer.RemovesGatewayConfig(Installer.DefaultHostName));
        Assert.False(Installer.RemovesGatewayConfig("com.skymly.polypage.gateway.smoke"));
    }
}

