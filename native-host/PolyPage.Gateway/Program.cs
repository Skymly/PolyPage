using PolyPage.Gateway;
using PolyPage.Gateway.Backends;

// ---------------------------------------------------------------------------
// PolyPage Gateway — Native Messaging host (spec 2.0 pillar A).
//
// Subcommands:
//   (none)                 run as Native Messaging host on stdio
//   --install [--allow O]  install registry keys + manifest; --allow replaces stored origins
//   --uninstall            remove them
//   --status               show installation status
//   --host-name NAME       override the default host name for the above
//   --protect-config       encrypt plaintext secrets in an existing config
// ---------------------------------------------------------------------------

var argsList = new List<string>(args);
string hostName = Installer.DefaultHostName;
var hostNameIndex = argsList.IndexOf("--host-name");
if (hostNameIndex >= 0)
{
    var legacyAllowed = !argsList.Contains("--install") &&
        (argsList.Contains("--uninstall") || argsList.Contains("--status"));
    if (hostNameIndex + 1 >= argsList.Count || !(legacyAllowed
        ? Installer.ValidExistingHostName(argsList[hostNameIndex + 1])
        : Installer.ValidHostName(argsList[hostNameIndex + 1])))
    {
        Console.Error.WriteLine("--host-name 需要有效的主机名，请使用小写字母、数字、下划线和分隔点。");
        return 1;
    }
    hostName = argsList[hostNameIndex + 1];
    argsList.RemoveRange(hostNameIndex, 2);
}
Installer.HostName = hostName;

if (argsList.Contains("--install"))
{
    var origins = new List<string>();
    var geckoIds = new List<string>();
    for (var i = 0; i < argsList.Count; i++)
    {
        if (argsList[i] == "--allow" && i + 1 < argsList.Count)
        {
            origins.Add(argsList[i + 1]);
            i++;
        }
        else if (argsList[i] == "--allow-id" && i + 1 < argsList.Count)
        {
            geckoIds.Add(argsList[i + 1]);
            i++;
        }
    }
    return Installer.Install(origins.ToArray(), geckoIds.ToArray());
}
if (argsList.Contains("--uninstall")) return Installer.Uninstall();
if (argsList.Contains("--status")) return Installer.Status();
if (argsList.Contains("--protect-config"))
{
    try
    {
        var changed = await GatewayConfig.ProtectSecretsAsync();
        Console.Error.WriteLine(changed
            ? "gateway.json secrets protected"
            : "gateway.json already protected");
        return 0;
    }
    catch (Exception e)
    {
        Console.Error.WriteLine($"gateway.json was not changed: {e.Message}");
        return 1;
    }
}

using var log = new GatewayLog();
try
{
    var config = await GatewayConfig.LoadAsync();
    var backends = new List<IGatewayBackend>();
    foreach (var ollama in config.Ollama) backends.Add(new OllamaBackend(ollama));
    foreach (var http in config.Http) backends.Add(new HttpBackend(http));
    foreach (var whisper in config.Whisper) backends.Add(new WhisperBackend(whisper));
    if (backends.Count == 0)
    {
        log.Error("no backends configured in gateway.json");
        return 1;
    }
    var defaultBackend = !string.IsNullOrWhiteSpace(config.DefaultBackend) &&
                         backends.Any(b => b.Id == config.DefaultBackend)
        ? config.DefaultBackend
        : backends[0].Id;

    var server = new GatewayServer(backends, defaultBackend, log);
    using var cts = new CancellationTokenSource();
    Console.CancelKeyPress += (_, e) =>
    {
        e.Cancel = true;
        cts.Cancel();
    };

    var stdin = Console.OpenStandardInput();
    var stdout = Console.OpenStandardOutput();
    await server.RunAsync(stdin, stdout, cts.Token);
    return 0;
}
catch (Exception e)
{
    log.Error($"fatal: {e.GetType().Name}");
    return 1;
}
