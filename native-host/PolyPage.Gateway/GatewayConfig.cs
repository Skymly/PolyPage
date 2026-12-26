using System.Text.Json;
using System.Text.Json.Nodes;
using PolyPage.Gateway.Backends;

namespace PolyPage.Gateway;

/// <summary>
/// Gateway configuration persisted at %LocalAppData%\PolyPage\gateway.json
/// (spec 2.0 §5.4 item 5). Sensitive fields are DPAPI-encrypted at rest.
/// </summary>
public sealed class GatewayConfig
{
    public string DefaultBackend { get; set; } = "";
    public List<OllamaBackendConfig> Ollama { get; set; } = new();
    public List<HttpBackendConfig> Http { get; set; } = new();
    public List<WhisperBackendConfig> Whisper { get; set; } = new();

    public static string InstallDir =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PolyPage");

    /// <summary>
    /// Config location; POLYPAGE_GATEWAY_CONFIG overrides it (used by the
    /// contract/smoke tests so the developer's real gateway.json is untouched).
    /// </summary>
    public static string ConfigPath =>
        Environment.GetEnvironmentVariable("POLYPAGE_GATEWAY_CONFIG") is { Length: > 0 } overridePath
            ? overridePath
            : Path.Combine(InstallDir, "gateway.json");

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
        PropertyNameCaseInsensitive = true,
    };

    private static readonly HashSet<string> SensitiveNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "apiKey", "secret", "token", "password",
    };

    public static GatewayConfig CreateDefault()
    {
        return new GatewayConfig
        {
            DefaultBackend = "ollama",
            Ollama = new List<OllamaBackendConfig> { new() },
        };
    }

    public static async Task<GatewayConfig> LoadAsync()
    {
        if (!File.Exists(ConfigPath))
        {
            var fresh = CreateDefault();
            await SaveAsync(fresh);
            return fresh;
        }
        var raw = await File.ReadAllTextAsync(ConfigPath);
        var node = JsonNode.Parse(raw) ?? throw new InvalidDataException("gateway.json 为空");
        DecryptSecrets(node);
        return node.Deserialize<GatewayConfig>(JsonOptions) ?? CreateDefault();
    }

    public static async Task SaveAsync(GatewayConfig config)
    {
        var node = JsonSerializer.SerializeToNode(config, JsonOptions)
            ?? throw new InvalidOperationException("serialize failed");
        if (File.Exists(ConfigPath))
        {
            var existing = JsonNode.Parse(await File.ReadAllTextAsync(ConfigPath))
                ?? throw new InvalidDataException("gateway.json 为空");
            PreserveUnknownFields(existing, node);
        }
        EncryptSecrets(node);
        await WriteAtomicallyAsync(ConfigPath, node.ToJsonString(new JsonSerializerOptions
        {
            WriteIndented = true,
        }));
    }

    /**
     * Explicitly protect secrets in a hand-edited file. Normal gateway startup
     * deliberately does not rewrite an existing file. This operation only
     * changes plaintext sensitive values and preserves unknown JSON fields.
     */
    public static async Task<bool> ProtectSecretsAsync()
    {
        if (!File.Exists(ConfigPath))
            throw new FileNotFoundException("gateway.json 不存在，未执行安全写回", ConfigPath);
        var raw = await File.ReadAllTextAsync(ConfigPath);
        var node = JsonNode.Parse(raw) ?? throw new InvalidDataException("gateway.json 为空");
        var before = node.ToJsonString();
        EncryptSecrets(node);
        var after = node.ToJsonString();
        if (before == after) return false;
        await WriteAtomicallyAsync(ConfigPath, after);
        return true;
    }

    private static async Task WriteAtomicallyAsync(string path, string content)
    {
        var fullPath = Path.GetFullPath(path);
        var directory = Path.GetDirectoryName(fullPath)
            ?? throw new InvalidOperationException("配置路径没有父目录");
        Directory.CreateDirectory(directory);
        var temp = Path.Combine(directory, $".{Path.GetFileName(fullPath)}.{Guid.NewGuid():N}.tmp");
        try
        {
            await using (var stream = new FileStream(
                temp,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                4096,
                FileOptions.SequentialScan))
            await using (var writer = new StreamWriter(stream, new System.Text.UTF8Encoding(false)))
            {
                await writer.WriteAsync(content);
                await writer.FlushAsync();
                await stream.FlushAsync();
            }
            File.Move(temp, fullPath, overwrite: true);
        }
        finally
        {
            try { if (File.Exists(temp)) File.Delete(temp); } catch { /* preserve the original */ }
        }
    }

    private static void PreserveUnknownFields(JsonNode existing, JsonNode generated)
    {
        if (existing is JsonObject oldObject && generated is JsonObject newObject)
        {
            foreach (var property in oldObject)
            {
                if (!newObject.ContainsKey(property.Key) && property.Value is not null)
                    newObject[property.Key] = property.Value.DeepClone();
            }

            foreach (var name in new[] { "ollama", "http", "whisper" })
            {
                if (oldObject[name] is not JsonArray oldItems || newObject[name] is not JsonArray newItems)
                    continue;
                foreach (var newItem in newItems)
                {
                    if (newItem is not JsonObject newBackend) continue;
                    var id = newBackend["id"]?.GetValue<string>();
                    var oldBackend = oldItems
                        .OfType<JsonObject>()
                        .FirstOrDefault(item =>
                            id is not null &&
                            string.Equals(item["id"]?.GetValue<string>(), id, StringComparison.Ordinal));
                    if (oldBackend is not null) PreserveUnknownFields(oldBackend, newBackend);
                }
            }
            return;
        }

        if (existing is JsonArray oldArray && generated is JsonArray newArray)
        {
            for (var i = 0; i < Math.Min(oldArray.Count, newArray.Count); i++)
            {
                if (oldArray[i] is not null && newArray[i] is not null)
                    PreserveUnknownFields(oldArray[i]!, newArray[i]!);
            }
        }
    }

    /* ------------------------------- DPAPI layer ------------------------------- */

    private static void EncryptSecrets(JsonNode node)
    {
        if (node is JsonObject obj)
        {
            foreach (var property in obj.ToList())
            {
                if (property.Key.Equals("headers", StringComparison.OrdinalIgnoreCase) && property.Value is JsonObject headers)
                {
                    TransformHeaderMap(headers, encrypt: true);
                    continue;
                }
                if (property.Value is JsonValue value && value.TryGetValue(out string? s) && s is not null)
                {
                    if (SensitiveNames.Contains(property.Key)) ProtectValue(obj, property.Key, s);
                }
                else if (property.Value is not null)
                {
                    EncryptSecrets(property.Value);
                }
            }
        }
        else if (node is JsonArray array)
        {
            foreach (var item in array)
            {
                if (item is not null) EncryptSecrets(item);
            }
        }
    }

    private static void DecryptSecrets(JsonNode node)
    {
        if (node is JsonObject obj)
        {
            foreach (var property in obj.ToList())
            {
                if (property.Key.Equals("headers", StringComparison.OrdinalIgnoreCase) && property.Value is JsonObject headers)
                {
                    TransformHeaderMap(headers, encrypt: false);
                    continue;
                }
                if (property.Value is JsonValue value && value.TryGetValue(out string? s) && s is not null)
                {
                    if (SensitiveNames.Contains(property.Key) && s.StartsWith("$enc:", StringComparison.Ordinal))
                    {
                        obj[property.Key] = SecretStore.Decrypt(s[5..]);
                    }
                }
                else if (property.Value is not null)
                {
                    DecryptSecrets(property.Value);
                }
            }
        }
        else if (node is JsonArray array)
        {
            foreach (var item in array)
            {
                if (item is not null) DecryptSecrets(item);
            }
        }
    }

    private static void ProtectValue(JsonObject parent, string name, string value)
    {
        if (!value.StartsWith("$enc:", StringComparison.Ordinal))
        {
            parent[name] = "$enc:" + SecretStore.Encrypt(value);
            return;
        }
        // A prefix alone is not evidence the current user can read the value.
        // Keep the original ciphertext for an idempotent, byte-preserving no-op.
        try { _ = SecretStore.Decrypt(value[5..]); }
        catch (Exception e) when (e is FormatException or System.Security.Cryptography.CryptographicException)
        {
            throw new InvalidDataException("已有受保护字段无法读取，请检查配置及 Windows 用户。", e);
        }
    }

    private static void TransformHeaderMap(JsonObject headers, bool encrypt)
    {
        foreach (var property in headers.ToList())
        {
            if (property.Value is not JsonValue value || !value.TryGetValue(out string? s) || s is null)
                continue;
            if (encrypt)
            {
                ProtectValue(headers, property.Key, s);
            }
            else if (s.StartsWith("$enc:", StringComparison.Ordinal))
            {
                headers[property.Key] = SecretStore.Decrypt(s[5..]);
            }
        }
    }
}

/// <summary>DPAPI (CurrentUser scope) secret protection, Windows only.</summary>
public static class SecretStore
{
    public static string Encrypt(string plain)
    {
        if (!OperatingSystem.IsWindows()) return plain; // non-Windows dev fallback
        var bytes = System.Text.Encoding.UTF8.GetBytes(plain);
        var ProtectedData = System.Security.Cryptography.ProtectedData.Protect(
            bytes, null, System.Security.Cryptography.DataProtectionScope.CurrentUser);
        return Convert.ToBase64String(ProtectedData);
    }

    public static string Decrypt(string encoded)
    {
        if (!OperatingSystem.IsWindows()) return encoded;
        var bytes = Convert.FromBase64String(encoded);
        var plain = System.Security.Cryptography.ProtectedData.Unprotect(
            bytes, null, System.Security.Cryptography.DataProtectionScope.CurrentUser);
        return System.Text.Encoding.UTF8.GetString(plain);
    }
}