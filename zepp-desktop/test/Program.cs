using System.Net;
using System.Text.Json;
using WatchReaderSender;

try
{
    var book = await BookPayload.ReadAsync(args[0]);
    await using var server = await TransferServer.StartAsync(IPAddress.Parse(args[1]), book,
        args.Length > 2 ? TimeSpan.FromMilliseconds(int.Parse(args[2])) : null);
    Console.WriteLine(server.Address);
    while (await Console.In.ReadLineAsync() is "status")
    {
        var p = server.GetProgress();
        Console.WriteLine(JsonSerializer.Serialize(new { status = p.Status.ToString(), p.Sent, p.Total, p.ReleaseListener }));
    }
}
catch (InvalidDataException error)
{
    Console.Error.WriteLine(error.Message);
    Environment.ExitCode = 2;
}
