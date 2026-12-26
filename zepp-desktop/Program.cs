using System.Net;
using System.Net.NetworkInformation;

namespace WatchReaderSender;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        Application.Run(new SenderWindow());
    }
}

internal sealed class SenderWindow : Form
{
    private sealed record NetworkChoice(string Name, IPAddress Address, int Rank)
    {
        public override string ToString() => $"{Name}  ({Address})";
    }

    private readonly ComboBox networks = new() { Dock = DockStyle.Fill, DropDownStyle = ComboBoxStyle.DropDownList, AccessibleName = "传书网卡" };
    private readonly TextBox address = new() { Dock = DockStyle.Fill, ReadOnly = true, AccessibleName = "传书地址" };
    private readonly Label bookLabel = new() { Text = "未选择 TXT", Dock = DockStyle.Fill, AutoEllipsis = true, TextAlign = ContentAlignment.MiddleLeft };
    private readonly Label status = new() { Dock = DockStyle.Fill, AutoEllipsis = true, TextAlign = ContentAlignment.MiddleLeft, ForeColor = Color.FromArgb(42, 66, 80) };
    private readonly ProgressBar progress = new() { Dock = DockStyle.Fill, AccessibleName = "传书进度", Maximum = 100 };
    private readonly Button refresh = new() { Text = "刷新", Dock = DockStyle.Fill };
    private readonly Button choose = new() { Text = "选择 TXT…", Dock = DockStyle.Fill };
    private readonly Button copy = new() { Text = "复制地址", Dock = DockStyle.Fill };
    private readonly Button create = new() { Text = "生成地址", Dock = DockStyle.Fill };
    private readonly Button stop = new() { Text = "停止传书", Dock = DockStyle.Fill };
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 250 };
    private BookPayload? book;
    private TransferServer? transfer;
    private TransferProgress? shown;
    private bool busy;
    private bool closing;
    private bool closeReady;

    public SenderWindow()
    {
        Text = "WatchReader 传书助手";
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Font;
        Font = new Font("Microsoft YaHei UI", 10F);
        BackColor = Color.FromArgb(246, 249, 250);
        ForeColor = Color.FromArgb(27, 40, 51);
        ClientSize = new Size(660, 430);
        MinimumSize = Size;
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(22, 17, 22, 17), ColumnCount = 4, RowCount = 10 };
        layout.ColumnStyles.Add(new(SizeType.Percent, 100));
        for (var i = 0; i < 3; i++) layout.ColumnStyles.Add(new(SizeType.Absolute, 113));
        foreach (var height in new[] { 45, 38, 31, 43, 43, 43, 31, 22, 9 }) layout.RowStyles.Add(new(SizeType.Absolute, height));
        layout.RowStyles.Add(new(SizeType.Percent, 100));
        void Add(Control control, int column, int row, int span = 1)
        {
            layout.Controls.Add(control, column, row);
            layout.SetColumnSpan(control, span);
        }
        Label Line(string text) => new() { Text = text, Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft };
        var title = Line("电脑传书到 Zepp 手表");
        title.Font = new Font(Font.FontFamily, 20F, FontStyle.Bold);
        Add(title, 0, 0, 4);
        Add(Line("选择一本本地 TXT，手机 Zepp 会通过局域网取书并传给手表。"), 0, 1, 4);
        Add(Line("局域网地址（手机与电脑应在同一网络）"), 0, 2, 4);
        Add(networks, 0, 3, 3);
        Add(refresh, 3, 3);
        Add(bookLabel, 0, 4, 3);
        Add(choose, 3, 4);
        Add(address, 0, 5, 3);
        address.Margin = new Padding(3, 9, 6, 3);
        Add(copy, 3, 5);
        Add(status, 0, 6, 2);
        Add(create, 2, 6);
        Add(stop, 3, 6);
        Add(progress, 0, 7, 4);
        Add(Line("① 复制地址，粘贴到手机 Zepp → WatchReader → 设置。\n② 保持电脑程序打开，在手表 WatchReader 书库点「接收」。"), 0, 9, 4);
        Controls.Add(layout);
        refresh.Click += (_, _) => RefreshNetworks();
        networks.SelectedIndexChanged += (_, _) => UpdateButtons();
        choose.Click += (_, _) => ChooseBook();
        copy.Click += (_, _) => CopyAddress();
        create.Click += async (_, _) => await RunActionAsync(StartTransferAsync);
        stop.Click += async (_, _) => await RunActionAsync(async () =>
        {
            await ReleaseAsync();
            progress.Value = 0;
            status.Text = "已停止传书。";
        });
        timer.Tick += OnTick;
        FormClosing += OnClosing;
        RefreshNetworks();
        timer.Start();
    }

    private void RefreshNetworks()
    {
        var previous = (networks.SelectedItem as NetworkChoice)?.Address;
        networks.BeginUpdate();
        try
        {
            networks.Items.Clear();
            var choices = NetworkInterface.GetAllNetworkInterfaces()
                .Where(n => n.OperationalStatus == OperationalStatus.Up &&
                    n.NetworkInterfaceType is NetworkInterfaceType.Wireless80211 or NetworkInterfaceType.Ethernet or
                    NetworkInterfaceType.GigabitEthernet or NetworkInterfaceType.FastEthernetT or NetworkInterfaceType.FastEthernetFx)
                .SelectMany(n =>
                {
                    var properties = n.GetIPProperties();
                    var gateway = properties.GatewayAddresses.Any(g => TransferServer.IsPrivate(g.Address));
                    var wifi = n.NetworkInterfaceType == NetworkInterfaceType.Wireless80211;
                    return properties.UnicastAddresses.Where(a => TransferServer.IsPrivate(a.Address))
                        .Select(a => new NetworkChoice(n.Name, a.Address, (gateway ? 2 : 0) + (wifi ? 1 : 0)));
                }).OrderByDescending(n => n.Rank).ThenBy(n => n.Name).ToArray();
            networks.Items.AddRange(choices);
            if (choices.Length > 0)
            {
                var previousIndex = Array.FindIndex(choices, n => n.Address.Equals(previous));
                networks.SelectedIndex = Math.Max(0, previousIndex);
                status.Text = book is null ? "请选择一本 TXT（最多 4 MiB）。" : "图书已就绪，可以生成地址。";
            }
            else status.Text = "未找到局域网 IPv4，请连接 Wi-Fi 或网线后刷新。";
        }
        catch (NetworkInformationException)
        {
            status.Text = "无法读取网络配置，请稍后刷新。";
        }
        finally { networks.EndUpdate(); UpdateButtons(); }
    }

    private async void ChooseBook()
    {
        using var picker = new OpenFileDialog { Title = "选择要传到手表的书", Filter = "TXT 电子书 (*.txt)|*.txt" };
        if (picker.ShowDialog(this) != DialogResult.OK) return;
        await RunActionAsync(async () =>
        {
            status.Text = "正在读取 TXT…";
            var next = await Task.Run(() => BookPayload.ReadAsync(picker.FileName));
            if (closing) return;
            await ReleaseAsync();
            book = next;
            bookLabel.Text = $"{book.Title}  ({book.Bytes.Length / 1024.0:N1} KiB，{book.ChapterCount} 章)";
            progress.Value = 0;
            if (networks.SelectedItem is NetworkChoice) await StartTransferAsync();
            else status.Text = "书已就绪，联网后刷新并生成地址。";
        });
    }

    private async Task StartTransferAsync()
    {
        if (book is null || networks.SelectedItem is not NetworkChoice network || closing) return;
        await ReleaseAsync();
        transfer = await TransferServer.StartAsync(network.Address, book);
        shown = null;
        address.Text = transfer.Address;
        progress.Value = 0;
        status.Text = "等待手表接收…";
    }

    private void CopyAddress()
    {
        if (string.IsNullOrEmpty(address.Text)) return;
        try { Clipboard.SetText(address.Text); }
        catch (System.Runtime.InteropServices.ExternalException)
        {
            address.Focus();
            address.SelectAll();
            MessageBox.Show(this, "剪贴板正被占用，请稍后重试，或按 Ctrl+C 手动复制。", Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        if (transfer?.GetProgress().Status == TransferStatus.Waiting)
            status.Text = "已复制地址，等待手表接收…";
    }

    private async void OnTick(object? sender, EventArgs e)
    {
        if (busy || closing || transfer is null) return;
        var report = transfer.GetProgress();
        if (report != shown)
        {
            shown = report;
            progress.Value = (int)(100L * report.Sent / report.Total);
            status.Text = report.Status switch
            {
                TransferStatus.Sending when report.Sent == report.Total => "已发完，等待手表确认保存…",
                TransferStatus.Sending => $"正在传输：{report.Sent / 1024.0:N1} / {report.Total / 1024.0:N1} KiB",
                TransferStatus.Complete => "手表确认已保存。",
                TransferStatus.AlreadyOnWatch => "手表已存有同一本书。",
                TransferStatus.Expired => "传书地址已过期，可以重新生成。",
                _ => "等待手表接收…"
            };
            UpdateButtons();
        }
        if (report.ReleaseListener) await RunActionAsync(ReleaseAsync);
    }

    private async Task RunActionAsync(Func<Task> action)
    {
        if (busy || closing) return;
        busy = true;
        UpdateButtons();
        try { await action(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Net.Sockets.SocketException or InvalidDataException)
        {
            if (!closing) status.Text = e is InvalidDataException ? e.Message : "无法读取文件或启动传书，请检查文件和网络后重试。";
        }
        finally
        {
            busy = false;
            UpdateButtons();
            if (closing) await FinishCloseAsync();
        }
    }

    private async Task ReleaseAsync()
    {
        var old = transfer;
        transfer = null;
        address.Clear();
        if (old is not null) await old.DisposeAsync();
    }

    private async void OnClosing(object? sender, FormClosingEventArgs e)
    {
        if (closeReady) return;
        e.Cancel = true;
        if (closing) return;
        closing = true;
        timer.Stop();
        UpdateButtons();
        if (!busy) await FinishCloseAsync();
    }

    private async Task FinishCloseAsync()
    {
        await ReleaseAsync();
        timer.Dispose();
        closeReady = true;
        BeginInvoke(Close);
    }

    private void UpdateButtons()
    {
        var enabled = !busy && !closing;
        var active = transfer?.GetProgress().Status is TransferStatus.Waiting or TransferStatus.Sending;
        networks.Enabled = refresh.Enabled = enabled && !active;
        choose.Enabled = enabled;
        create.Enabled = enabled && !active && book is not null && networks.SelectedItem is NetworkChoice;
        copy.Enabled = enabled && active;
        stop.Enabled = enabled && active;
    }
}
