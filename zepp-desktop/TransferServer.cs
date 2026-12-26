using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace WatchReaderSender;

internal enum TransferStatus { Waiting, Sending, Complete, AlreadyOnWatch, Expired, Stopped }
internal readonly record struct TransferProgress(TransferStatus Status, int Sent, int Total, bool ReleaseListener);

internal sealed class TransferServer(BookPayload book, TimeSpan idleLimit) : IAsyncDisposable
{
    internal const int LegacyChunkBytes = 768;
    internal const int ChunkBytes = 1536;
    internal const int BatchBytes = 65536;
    private readonly string prefix = "/rn-zepp/" + BookPayload.Hex(RandomNumberGenerator.GetBytes(16)) + "/";
    private readonly object gate = new();
    private WebApplication? app;
    private long activity = Stopwatch.GetTimestamp();
    private TransferStatus status = TransferStatus.Waiting;
    private int sent;
    private int resumeBase;
    private int indexSent;

    public string Address { get; private set; } = "";

    public static bool IsPrivate(IPAddress address) => address.GetAddressBytes() is [10, _, _, _]
        or [172, >= 16 and <= 31, _, _] or [192, 168, _, _];

    public static async Task<TransferServer> StartAsync(IPAddress host, BookPayload book, TimeSpan? timeout = null)
    {
        if (!IsPrivate(host) && !host.Equals(IPAddress.Loopback))
            throw new ArgumentException("请选择私有 IPv4 地址。", nameof(host));
        var server = new TransferServer(book, timeout ?? TimeSpan.FromMinutes(10));
        var builder = WebApplication.CreateEmptyBuilder(new WebApplicationOptions());
        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrelCore().ConfigureKestrel(options =>
        {
            options.AddServerHeader = false;
            options.Limits.MaxConcurrentConnections = 16;
            options.Limits.MaxRequestHeaderCount = 32;
            options.Limits.MaxRequestHeadersTotalSize = 8 * 1024;
            options.Limits.MaxRequestBodySize = 0;
            options.Limits.RequestHeadersTimeout = TimeSpan.FromSeconds(5);
            options.Limits.KeepAliveTimeout = TimeSpan.FromSeconds(10);
            options.Listen(host, 0, listener => listener.Protocols = HttpProtocols.Http1);
        });
        var app = builder.Build();
        server.app = app;
        app.Run(server.HandleAsync);
        try
        {
            await app.StartAsync().ConfigureAwait(false);
            var endpoint = app.Services.GetRequiredService<IServer>().Features
                .Get<IServerAddressesFeature>()!.Addresses.Single();
            server.Address = endpoint + server.prefix.TrimEnd('/');
            server.activity = Stopwatch.GetTimestamp();
            return server;
        }
        catch
        {
            await app.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    public TransferProgress GetProgress()
    {
        lock (gate)
        {
            ExpireIfIdle();
            var release = status is TransferStatus.Expired or TransferStatus.Stopped ||
                (status is TransferStatus.Complete or TransferStatus.AlreadyOnWatch &&
                Stopwatch.GetElapsedTime(activity) >= TimeSpan.FromSeconds(10));
            return new(status, sent, book.Bytes.Length, release);
        }
    }

    private void ExpireIfIdle()
    {
        if (status is TransferStatus.Waiting or TransferStatus.Sending && Stopwatch.GetElapsedTime(activity) >= idleLimit)
            status = TransferStatus.Expired;
    }

    private Task HandleAsync(HttpContext context)
    {
        var result = PlanReply(context);
        context.Response.Headers.CacheControl = "no-store";
        if (result is null) context.Response.StatusCode = StatusCodes.Status404NotFound;
        return context.Response.WriteAsJsonAsync(result ?? new { error = "传书地址或分块无效，请在电脑上重新准备" },
            cancellationToken: context.RequestAborted);
    }

    private object? PlanReply(HttpContext context)
    {
        var target = context.Request.Path.Value;
        if (!HttpMethods.IsGet(context.Request.Method) || context.Request.QueryString.HasValue || target is null ||
            !target.StartsWith(prefix, StringComparison.Ordinal)) return null;
        var route = target.AsSpan(prefix.Length);
        lock (gate)
        {
            ExpireIfIdle();
            if (status is TransferStatus.Expired or TransferStatus.Stopped) return null;
            if (status is TransferStatus.Complete or TransferStatus.AlreadyOnWatch)
                return route.SequenceEqual(status == TransferStatus.Complete ? $"done/{book.Id}" : $"already/{book.Id}")
                    ? new { ok = true } : null;

            if (route.SequenceEqual("meta"))
            {
                activity = Stopwatch.GetTimestamp();
                status = TransferStatus.Sending;
                resumeBase = 0;
                return new
                {
                    id = book.Id,
                    bookId = book.BookId,
                    title = book.Title,
                    size = book.Bytes.Length,
                    hash = book.Hash,
                    chunkSize = ChunkBytes,
                    batchSize = BatchBytes,
                    indexSize = book.IndexBytes.Length,
                    indexHash = book.IndexHash
                };
            }

            var parts = target[prefix.Length..].Split('/');
            if (parts.Length < 2 || parts[1] != book.Id || status != TransferStatus.Sending) return null;
            if (parts.Length == 2 && (parts[0] == "already" || (parts[0] == "done" && sent == book.Bytes.Length)))
            {
                status = parts[0] == "done" ? TransferStatus.Complete : TransferStatus.AlreadyOnWatch;
                activity = Stopwatch.GetTimestamp();
                return new { ok = true };
            }
            if (parts.Length == 4 && parts[0] == "prefix" &&
                int.TryParse(parts[2], NumberStyles.None, CultureInfo.InvariantCulture, out var length) &&
                length > 0 && length < book.Bytes.Length &&
                uint.TryParse(parts[3], NumberStyles.None, CultureInfo.InvariantCulture, out var expectedHash))
            {
                activity = Stopwatch.GetTimestamp();
                if (BookPayload.Fnv1a(book.Bytes.AsSpan(0, length)) != expectedHash) return new { match = false };
                resumeBase = length;
                sent = Math.Max(sent, length);
                return new { match = true, offset = length };
            }
            if (parts.Length != 3 || !int.TryParse(parts[2], NumberStyles.None, CultureInfo.InvariantCulture, out var offset))
                return null;

            var (payload, currentSent, chunkSize, isIndex, isBase64) = parts[0] switch
            {
                "chunk" => (book.Bytes, sent, LegacyChunkBytes, false, false),
                "chunk2" => (book.Bytes, sent, ChunkBytes, false, false),
                "batch" => (book.Bytes, sent, BatchBytes, false, true),
                "index" => (book.IndexBytes, indexSent, LegacyChunkBytes, true, false),
                "index2" => (book.IndexBytes, indexSent, ChunkBytes, true, false),
                "indexbatch" => (book.IndexBytes, indexSent, BatchBytes, true, true),
                _ => (Array.Empty<byte>(), 0, 0, false, false)
            };
            var start = isIndex ? 0 : resumeBase;
            if (chunkSize == 0 || offset < start || offset >= payload.Length || offset > currentSent ||
                ((offset - start) % chunkSize != 0 && offset % chunkSize != 0)) return null;
            var count = Math.Min(chunkSize, payload.Length - offset);
            if (isIndex) indexSent = Math.Max(indexSent, offset + count);
            else sent = Math.Max(sent, offset + count);
            activity = Stopwatch.GetTimestamp();
            return isBase64
                ? new { offset, b64 = Convert.ToBase64String(payload, offset, count) }
                : new { offset, hex = BookPayload.Hex(payload.AsSpan(offset, count)) };
        }
    }

    public async ValueTask DisposeAsync()
    {
        lock (gate)
        {
            if (status is TransferStatus.Waiting or TransferStatus.Sending) status = TransferStatus.Stopped;
        }
        var host = Interlocked.Exchange(ref app, null);
        if (host is null) return;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(1));
        try { await host.StopAsync(timeout.Token).ConfigureAwait(false); }
        catch (OperationCanceledException) { }
        finally { await host.DisposeAsync().ConfigureAwait(false); }
    }
}
