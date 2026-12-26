using System.Text.Json;
using System.Text.Json.Serialization;

namespace PolyPage.Gateway;

/// <summary>JSON-RPC 2.0 wire types (spec 2.0 §5.2 item 2).</summary>
public sealed class JsonRpcRequest
{
    [JsonPropertyName("jsonrpc")]
    public string JsonRpc { get; set; } = "";

    [JsonPropertyName("id")]
    public JsonElement Id { get; set; }

    [JsonPropertyName("method")]
    public string Method { get; set; } = "";

    [JsonPropertyName("params")]
    public JsonElement Params { get; set; }

    public bool IsNotification => Id.ValueKind == JsonValueKind.Undefined;

    public bool Valid => JsonRpc == "2.0" && !string.IsNullOrWhiteSpace(Method) &&
        (Params.ValueKind is JsonValueKind.Undefined or JsonValueKind.Array or JsonValueKind.Object) &&
        (Id.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null or JsonValueKind.String ||
         (Id.ValueKind == JsonValueKind.Number && Id.TryGetInt64(out _)));
}

public sealed class JsonRpcResponse
{
    [JsonPropertyName("jsonrpc")]
    public string JsonRpc { get; set; } = "2.0";

    [JsonPropertyName("id")]
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public JsonElement? Id { get; set; }

    [JsonPropertyName("result")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public object? Result { get; set; }

    [JsonPropertyName("error")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public JsonRpcError? Error { get; set; }
}

public sealed class JsonRpcError
{
    [JsonPropertyName("code")]
    public int Code { get; set; }

    [JsonPropertyName("message")]
    public string Message { get; set; } = "";

    [JsonPropertyName("data")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public object? Data { get; set; }
}

public static class JsonRpc
{
    public const int ParseError = -32700;
    public const int InvalidRequest = -32600;
    public const int MethodNotFound = -32601;
    public const int InvalidParams = -32602;
    public const int InternalError = -32603;

    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    public static byte[] SerializeResponse(JsonRpcResponse response) =>
        JsonSerializer.SerializeToUtf8Bytes(response, Options);

    public static JsonRpcResponse Ok(JsonElement? id, object result) => new() { Id = id, Result = result };

    public static JsonRpcResponse Fail(JsonElement? id, int code, string message, object? data = null) =>
        new() { Id = id, Error = new JsonRpcError { Code = code, Message = message, Data = data } };
}
