using System.Diagnostics;
using System.Drawing;
using System.Media;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace G0DM0D3;

/// <summary>
/// Native Windows desktop host for G0DM0D3 (.NET 8 + WebView2 + Win32 JobObject + DPAPI Vault):
/// - The Node runtime uses the shared native DPAPI helper for credential storage.
/// - Launches bundled or system Node.js 22.13+ on an ephemeral 127.0.0.1 loopback port bound to a
///   Win32 JobObject with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
/// - Hosts the UI in WebView2 locked strictly to the local loopback origin, exposing native Windows
///   bridges for DWM dark/light titlebar, folder picker, Quick Look preview, NotifyIcon alerts,
///   taskbar FlashWindowEx, folder drag-and-drop, focus tracking, zoom, and updater quit.
/// </summary>
internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "--provider-keychain") return 2;
        if (args.Length >= 1 && (args[0] == "--version" || args[0] == "-v"))
        {
            Console.WriteLine("G0DM0D3-windows-webview2 0.3.7");
            return 0;
        }
        if (args.Length >= 1 && args[0] == "--check")
        {
            return 0;
        }

        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm());
        return 0;
    }

    internal static string ResolveDataDir()
    {
        var envDir = Environment.GetEnvironmentVariable("G0D_DATA_DIR");
        if (!string.IsNullOrWhiteSpace(envDir))
        {
            return Path.GetFullPath(envDir);
        }
        return Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "G0DM0D3");
    }


}

internal sealed class MainForm : Form
{
    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill, Visible = false };
    private readonly Panel _loadingPanel = new() { Dock = DockStyle.Fill };
    private readonly Label _loadingTitle = new();
    private readonly Label _loadingDetail = new();
    private readonly Button _retryButton = new();
    private readonly NotifyIcon _notifyIcon = new();
    private readonly int _port;
    private readonly string _dataDir;
    private string _origin = "";
    private IntPtr _jobHandle;
    private Process? _runtime;
    private bool _webViewReady;
    private bool _smokeFinished;
    private string? _lastNotifTaskId;
    private string? _lastNotifPane;
    private bool _isFullScreen;
    private FormBorderStyle _prevBorderStyle = FormBorderStyle.Sizable;
    private FormWindowState _prevWindowState = FormWindowState.Normal;

    private static readonly Regex ValidEventRe = new(@"^[a-z0-9-]+$", RegexOptions.Compiled);

    public MainForm()
    {
        _dataDir = Program.ResolveDataDir();
        Directory.CreateDirectory(_dataDir);

        var envPort = Environment.GetEnvironmentVariable("G0D_PORT");
        _port = int.TryParse(envPort, out var parsed) && parsed >= 1 && parsed <= 65535
            ? parsed
            : FindFreeLoopbackPort();
        _origin = $"http://127.0.0.1:{_port}";

        Text = "G0DM0D3";
        Width = 1360;
        Height = 880;
        MinimumSize = new Size(760, 600);
        BackColor = Color.FromArgb(21, 21, 25);
        KeyPreview = true;
        AllowDrop = true;

        RestoreWindowBounds();
        BuildLoadingView();
        Controls.Add(_webView);
        Controls.Add(_loadingPanel);
        _loadingPanel.BringToFront();

        InitNotifyIcon();
        _jobHandle = CreateKillOnCloseJob();

        HandleCreated += (_, _) => ApplyImmersiveDarkMode(true);
        Activated += (_, _) => EmitEvent("godcode-app-focus", new { focused = true });
        Deactivate += (_, _) => EmitEvent("godcode-app-focus", new { focused = false });
        DragEnter += OnFormDragEnter;
        DragLeave += (_, _) => EmitEvent("godcode-folder-drag", new { active = false });
        DragDrop += OnFormDragDrop;
        KeyDown += OnFormKeyDown;
        Load += async (_, _) => await BootAsync();
        FormClosing += (_, _) =>
        {
            SaveWindowBounds();
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
            ShutdownRuntime();
        };
    }

    private void BuildLoadingView()
    {
        _loadingPanel.BackColor = Color.FromArgb(21, 21, 25);
        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 1,
            RowCount = 5,
            BackColor = Color.Transparent,
        };
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 42));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 58));

        var wordmark = new Label
        {
            Text = "GODMOD\u018E",
            ForeColor = Color.FromArgb(240, 240, 244),
            Font = new Font("Segoe UI", 26f, FontStyle.Bold),
            AutoSize = true,
            Anchor = AnchorStyles.None,
            Padding = new Padding(0, 0, 0, 12),
        };
        _loadingTitle.Text = "Starting local Node.js runtime";
        _loadingTitle.ForeColor = Color.FromArgb(228, 228, 232);
        _loadingTitle.Font = new Font("Segoe UI", 11.5f, FontStyle.Regular);
        _loadingTitle.AutoSize = true;
        _loadingTitle.Anchor = AnchorStyles.None;
        _loadingTitle.Padding = new Padding(0, 0, 0, 6);

        _loadingDetail.Text = "Your tasks stay in the portable Node runtime. This window is a native Windows WebView2 client.";
        _loadingDetail.ForeColor = Color.FromArgb(156, 158, 168);
        _loadingDetail.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
        _loadingDetail.AutoSize = true;
        _loadingDetail.MaximumSize = new Size(560, 0);
        _loadingDetail.TextAlign = ContentAlignment.MiddleCenter;
        _loadingDetail.Anchor = AnchorStyles.None;

        _retryButton.Text = "Retry connection";
        _retryButton.AutoSize = true;
        _retryButton.Anchor = AnchorStyles.None;
        _retryButton.Visible = false;
        _retryButton.FlatStyle = FlatStyle.Flat;
        _retryButton.ForeColor = Color.White;
        _retryButton.BackColor = Color.FromArgb(46, 46, 56);
        _retryButton.Margin = new Padding(0, 16, 0, 0);
        _retryButton.Click += async (_, _) => await BootAsync();

        layout.Controls.Add(wordmark, 0, 1);
        layout.Controls.Add(_loadingTitle, 0, 2);
        layout.Controls.Add(_loadingDetail, 0, 3);
        layout.Controls.Add(_retryButton, 0, 4);
        _loadingPanel.Controls.Add(layout);
    }

    private void InitNotifyIcon()
    {
        try
        {
            _notifyIcon.Icon = Icon ?? SystemIcons.Application;
            _notifyIcon.Text = "G0DM0D3";
            _notifyIcon.Visible = true;
            _notifyIcon.BalloonTipClicked += (_, _) =>
            {
                BringToFrontAndFocus();
                if (!string.IsNullOrEmpty(_lastNotifTaskId))
                {
                    EmitEvent("godcode-focus-task", new { taskId = _lastNotifTaskId });
                }
                else if (!string.IsNullOrEmpty(_lastNotifPane))
                {
                    EmitEvent("godcode-focus-task", new { openPane = _lastNotifPane });
                }
            };
            _notifyIcon.DoubleClick += (_, _) => BringToFrontAndFocus();
        }
        catch { }
    }

    private void BringToFrontAndFocus()
    {
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Show();
        Activate();
        BringToFront();
    }

    private static string ResolveRuntimeDir()
    {
        var explicitDir = Environment.GetEnvironmentVariable("G0D_PROJECT_DIR");
        if (!string.IsNullOrWhiteSpace(explicitDir) && File.Exists(Path.Combine(explicitDir, "src", "server.mjs")))
        {
            return Path.GetFullPath(explicitDir);
        }
        var baseDir = AppContext.BaseDirectory;
        var bundled = Path.Combine(baseDir, "runtime");
        if (File.Exists(Path.Combine(bundled, "src", "server.mjs"))) return bundled;

        var dir = new DirectoryInfo(baseDir);
        for (var i = 0; i < 4 && dir is not null; i++)
        {
            if (File.Exists(Path.Combine(dir.FullName, "src", "server.mjs"))) return dir.FullName;
            dir = dir.Parent;
        }
        return bundled;
    }

    private static bool IsInsideDir(string candidate, string root)
    {
        if (string.IsNullOrWhiteSpace(candidate) || string.IsNullOrWhiteSpace(root)) return false;
        var fullCand = Path.GetFullPath(candidate).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return fullCand.Equals(fullRoot, StringComparison.OrdinalIgnoreCase)
            || fullCand.StartsWith(fullRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private static string ResolveNodeExecutable(string runtimeDir)
    {
        var envNode = Environment.GetEnvironmentVariable("G0D_NODE_BINARY");
        if (!string.IsNullOrWhiteSpace(envNode) && Path.IsPathRooted(envNode) && File.Exists(envNode))
            return Path.GetFullPath(envNode);
        var bundled = Path.Combine(runtimeDir, "node.exe");
        if (File.Exists(bundled)) return Path.GetFullPath(bundled);
        var pfNode = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
        if (File.Exists(pfNode)) return pfNode;
        var pf86Node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe");
        if (File.Exists(pf86Node)) return pf86Node;
        var cwd = Environment.CurrentDirectory;
        var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        foreach (var rawEntry in pathEnv.Split(Path.PathSeparator))
        {
            var entry = rawEntry.Trim().Trim('"');
            if (string.IsNullOrWhiteSpace(entry) || !Path.IsPathRooted(entry)) continue;
            if (IsInsideDir(entry, cwd) || IsInsideDir(entry, runtimeDir)) continue;
            var candidate = Path.Combine(entry, "node.exe");
            if (File.Exists(candidate)) return Path.GetFullPath(candidate);
        }
        throw new FileNotFoundException("Could not locate an absolute vetted Node.js executable (node.exe). Install Node.js or set G0D_NODE_BINARY to an absolute path.");
    }

    private async Task BootAsync()
    {
        try
        {
            _retryButton.Visible = false;
            _loadingTitle.Text = "Starting local Node.js runtime";
            _loadingDetail.Text = $"Connecting to {_origin}…";

            var runtimeDir = ResolveRuntimeDir();
            var entry = Path.Combine(runtimeDir, "src", "server.mjs");
            if (!File.Exists(entry))
            {
                throw new FileNotFoundException("Could not find G0DM0D3 runtime entry src\\server.mjs.", entry);
            }
            var nodeExe = ResolveNodeExecutable(runtimeDir);
            var argsBuilder = new StringBuilder();
            argsBuilder.Append('"').Append(entry).Append("\" --exit-on-stdin-eof");

            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = argsBuilder.ToString(),
                WorkingDirectory = runtimeDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            foreach (var unsafeKey in new[] { "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE" })
            {
                psi.Environment.Remove(unsafeKey);
            }
            psi.Environment["G0D_HOST"] = "127.0.0.1";
            psi.Environment["G0D_PORT"] = _port.ToString();
            psi.Environment["G0D_DATA_DIR"] = _dataDir;
            psi.Environment["G0D_NATIVE_PID"] = Environment.ProcessId.ToString();
            psi.Environment["G0D_APP_BUNDLE"] = AppContext.BaseDirectory;
            psi.Environment["DO_NOT_TRACK"] = "1";
            psi.Environment["OTEL_SDK_DISABLED"] = "true";
            psi.Environment["DISABLE_TELEMETRY"] = "1";

            ShutdownRuntime();
            _jobHandle = CreateKillOnCloseJob();
            _runtime = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start G0DM0D3 runtime.");
            if (_jobHandle != IntPtr.Zero && !AssignProcessToJobObject(_jobHandle, _runtime.Handle))
            {
                CloseHandle(_jobHandle);
                _jobHandle = IntPtr.Zero;
            }

            _ = Task.Run(async () =>
            {
                try
                {
                    while (await _runtime.StandardError.ReadLineAsync() is not null) { }
                }
                catch { }
            });

            var accessUrl = await ReadAccessUrlAsync(_runtime, _origin, TimeSpan.FromSeconds(20));
            await WaitForHealthAsync($"{_origin}/api/health");

            var env = await CoreWebView2Environment.CreateAsync(userDataFolder: Path.Combine(_dataDir, "webview2"));
            await _webView.EnsureCoreWebView2Async(env);
            ConfigureWebView(_webView.CoreWebView2);

            _webView.CoreWebView2.Navigate(accessUrl);
        }
        catch (Exception ex)
        {
            _loadingTitle.Text = "The runtime could not start";
            _loadingDetail.Text = ex.Message;
            _retryButton.Visible = true;
            FinishSmokeIfRequested(false, ex.Message);
        }
    }

    private void ConfigureWebView(CoreWebView2 core)
    {
        var devTools = Environment.GetEnvironmentVariable("G0D_DEVTOOLS") == "1";
        core.Settings.AreDevToolsEnabled = devTools;
        core.Settings.AreDefaultContextMenusEnabled = true;
        core.Settings.IsStatusBarEnabled = false;
        _webView.DefaultBackgroundColor = BackColor;
        _webView.ZoomFactor = LoadSavedZoom();

        // Inject webkit.messageHandlers compatibility shim so the shared frontend native bridge
        // works seamlessly inside Windows WebView2 without duplicating client logic.
        const string bridgeScript = """
            (() => {
              if (!window.chrome || !window.chrome.webview) return;
              if (location.origin !== '__ORIGIN__') return;
              const post = (channel) => ({
                postMessage(payload) {
                  window.chrome.webview.postMessage({ channel, payload });
                }
              });
              window.webkit = window.webkit || {};
              window.webkit.messageHandlers = Object.assign(window.webkit.messageHandlers || {}, {
                setAppearance: post('setAppearance'),
                chooseRepository: post('chooseRepository'),
                alerts: post('alerts'),
                appUpdater: post('appUpdater'),
              });
            })();
            """;
        _ = core.AddScriptToExecuteOnDocumentCreatedAsync(bridgeScript.Replace("__ORIGIN__", _origin));

        core.NavigationStarting += (_, e) =>
        {
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) &&
                !uri.GetLeftPart(UriPartial.Authority).Equals(_origin, StringComparison.OrdinalIgnoreCase))
            {
                e.Cancel = true;
                // Only user clicks on canonical local Codex thread IDs. No query parameters or redirects.
                var codexThread = e.IsUserInitiated && !e.IsRedirected &&
                    System.Text.RegularExpressions.Regex.IsMatch(e.Uri, @"\Acodex://threads/[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\z");
                if (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps || codexThread)
                {
                    try { Process.Start(new ProcessStartInfo(e.Uri) { UseShellExecute = true }); } catch { }
                }
            }
        };

        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) &&
                (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps))
            {
                try { Process.Start(new ProcessStartInfo(e.Uri) { UseShellExecute = true }); } catch { }
            }
        };

        core.NavigationCompleted += (_, e) =>
        {
            if (e.IsSuccess)
            {
                _webViewReady = true;
                _webView.Visible = true;
                _loadingPanel.Visible = false;
                FinishSmokeIfRequested(true, null);
            }
            else
            {
                FinishSmokeIfRequested(false, $"WebView2 navigation failed: {e.WebErrorStatus}");
            }
        };

        core.WebMessageReceived += (_, e) =>
        {
            if (!Uri.TryCreate(e.Source, UriKind.Absolute, out var srcUri) ||
                !srcUri.GetLeftPart(UriPartial.Authority).Equals(_origin, StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
            HandleWebMessage(e.WebMessageAsJson);
        };
    }

    private void HandleWebMessage(string rawJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(rawJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return;
            if (!doc.RootElement.TryGetProperty("channel", out var chEl)) return;
            var channel = chEl.GetString() ?? "";
            var hasPayload = doc.RootElement.TryGetProperty("payload", out var payload);

            switch (channel)
            {
                case "setAppearance":
                    if (hasPayload && payload.ValueKind == JsonValueKind.Object)
                    {
                        var baseTheme = payload.TryGetProperty("base", out var b) ? b.GetString() : "dark";
                        var bgHex = payload.TryGetProperty("bg", out var bg) ? bg.GetString() : null;
                        ApplyWindowAppearance(baseTheme ?? "dark", bgHex);
                    }
                    break;

                case "chooseRepository":
                    BeginInvoke(() =>
                    {
                        using var dlg = new FolderBrowserDialog
                        {
                            Description = "Choose repository or workspace folder",
                            UseDescriptionForTitle = true,
                            ShowNewFolderButton = true,
                        };
                        if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
                        {
                            EmitEvent("godcode-repository", dlg.SelectedPath);
                        }
                    });
                    break;

                case "alerts":
                    if (hasPayload && payload.ValueKind == JsonValueKind.Object)
                    {
                        HandleAlertPayload(payload);
                    }
                    break;

                case "appUpdater":
                    if (hasPayload && payload.ValueKind == JsonValueKind.Object &&
                        payload.TryGetProperty("action", out var act) && act.GetString() == "quitForUpdate")
                    {
                        BeginInvoke(() =>
                        {
                            ShutdownRuntime();
                            Application.Exit();
                        });
                    }
                    break;
            }
        }
        catch { }
    }

    private void HandleAlertPayload(JsonElement payload)
    {
        var action = payload.TryGetProperty("action", out var a) ? a.GetString() ?? "" : "";
        switch (action)
        {
            case "permissionStatus":
                EmitEvent("godcode-alerts-permission", new { status = "granted", source = "status" });
                break;

            case "requestPermission":
                EmitEvent("godcode-alerts-permission", new { status = "granted", source = "request" });
                break;

            case "sound":
            {
                var requested = payload.TryGetProperty("sound", out var s) ? s.GetString() ?? "Glass" : "Glass";
                switch (requested)
                {
                    case "Basso": SystemSounds.Hand.Play(); break;
                    case "Ping": SystemSounds.Exclamation.Play(); break;
                    case "Hero": SystemSounds.Asterisk.Play(); break;
                    default: SystemSounds.Beep.Play(); break;
                }
                break;
            }

            case "bounce":
            {
                var critical = payload.TryGetProperty("critical", out var c) && c.ValueKind == JsonValueKind.True;
                if (!ContainsFocus)
                {
                    FlashTaskbar(critical);
                }
                break;
            }

            case "notify":
            {
                var title = payload.TryGetProperty("title", out var t) ? t.GetString() ?? "G0DM0D3" : "G0DM0D3";
                var body = payload.TryGetProperty("body", out var b) ? b.GetString() ?? "" : "";
                _lastNotifTaskId = payload.TryGetProperty("taskId", out var tid) ? tid.GetString() : null;
                _lastNotifPane = payload.TryGetProperty("openPane", out var p) ? p.GetString() : null;
                var alwaysShow = payload.TryGetProperty("alwaysShow", out var aw) && aw.ValueKind == JsonValueKind.True;
                if (alwaysShow || !ContainsFocus)
                {
                    try
                    {
                        _notifyIcon.BalloonTipTitle = title.Length > 63 ? title[..63] : title;
                        _notifyIcon.BalloonTipText = body.Length > 255 ? body[..255] : body;
                        _notifyIcon.ShowBalloonTip(5000);
                    }
                    catch { }
                }
                break;
            }
        }
    }

    private void ApplyWindowAppearance(string baseTheme, string? bgHex)
    {
        var isLight = string.Equals(baseTheme, "light", StringComparison.OrdinalIgnoreCase);
        ApplyImmersiveDarkMode(!isLight);
        var color = ParseHexColor(bgHex) ?? (isLight ? Color.FromArgb(248, 247, 244) : Color.FromArgb(25, 25, 29));
        BackColor = color;
        _loadingPanel.BackColor = color;
        try { _webView.DefaultBackgroundColor = color; } catch { }
    }

    private static Color? ParseHexColor(string? hex)
    {
        if (string.IsNullOrWhiteSpace(hex)) return null;
        var trimmed = hex.Trim().TrimStart('#');
        if (trimmed.Length != 6) return null;
        if (!uint.TryParse(trimmed, System.Globalization.NumberStyles.HexNumber, null, out var val)) return null;
        return Color.FromArgb((int)((val >> 16) & 0xFF), (int)((val >> 8) & 0xFF), (int)(val & 0xFF));
    }

    private void ApplyImmersiveDarkMode(bool dark)
    {
        if (!IsHandleCreated) return;
        int val = dark ? 1 : 0;
        // Windows 10 20H1+ / Windows 11 uses attribute 20; earlier 1809/1909 builds use 19.
        if (DwmSetWindowAttribute(Handle, 20, ref val, sizeof(int)) != 0)
        {
            DwmSetWindowAttribute(Handle, 19, ref val, sizeof(int));
        }
    }

    private void EmitEvent(string eventName, object detail)
    {
        if (!_webViewReady || _webView.CoreWebView2 is null || !ValidEventRe.IsMatch(eventName)) return;
        try
        {
            var json = JsonSerializer.Serialize(detail)
                .Replace("\u2028", "\\u2028")
                .Replace("\u2029", "\\u2029");
            _ = _webView.CoreWebView2.ExecuteScriptAsync(
                $"window.dispatchEvent(new CustomEvent('{eventName}',{{detail:{json}}}))");
        }
        catch { }
    }

    private void OnFormDragEnter(object? sender, DragEventArgs e)
    {
        if (ExtractDroppedDirectory(e.Data) is not null)
        {
            e.Effect = DragDropEffects.Copy;
            EmitEvent("godcode-folder-drag", new { active = true });
        }
    }

    private void OnFormDragDrop(object? sender, DragEventArgs e)
    {
        EmitEvent("godcode-folder-drag", new { active = false });
        var dir = ExtractDroppedDirectory(e.Data);
        if (dir is not null)
        {
            EmitEvent("godcode-folder-drop", new { path = dir });
        }
    }

    private static string? ExtractDroppedDirectory(IDataObject? data)
    {
        if (data is null || !data.GetDataPresent(DataFormats.FileDrop)) return null;
        if (data.GetData(DataFormats.FileDrop) is not string[] items) return null;
        foreach (var item in items)
        {
            if (Directory.Exists(item)) return item;
        }
        return null;
    }

    private void OnFormKeyDown(object? sender, KeyEventArgs e)
    {
        if (e.KeyCode == Keys.F11)
        {
            e.Handled = true;
            ToggleFullScreen();
            return;
        }
        if (e.Control && !e.Alt)
        {
            if (e.KeyCode == Keys.D0 || e.KeyCode == Keys.NumPad0)
            {
                e.Handled = true;
                SetZoom(1.0);
            }
            else if (e.KeyCode == Keys.Oemplus || e.KeyCode == Keys.Add)
            {
                e.Handled = true;
                SetZoom(Math.Min(2.0, Math.Round(_webView.ZoomFactor + 0.1, 2)));
            }
            else if (e.KeyCode == Keys.OemMinus || e.KeyCode == Keys.Subtract)
            {
                e.Handled = true;
                SetZoom(Math.Max(0.6, Math.Round(_webView.ZoomFactor - 0.1, 2)));
            }
            else if (e.KeyCode == Keys.R)
            {
                e.Handled = true;
                try { _webView.CoreWebView2?.Reload(); } catch { }
            }
        }
    }

    private void ToggleFullScreen()
    {
        if (!_isFullScreen)
        {
            _prevBorderStyle = FormBorderStyle;
            _prevWindowState = WindowState;
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;
            _isFullScreen = true;
        }
        else
        {
            FormBorderStyle = _prevBorderStyle;
            WindowState = _prevWindowState;
            _isFullScreen = false;
        }
    }

    private void SetZoom(double factor)
    {
        try
        {
            _webView.ZoomFactor = factor;
            SavePrefs(zoom: factor);
        }
        catch { }
    }

    private string WindowPrefsPath => Path.Combine(_dataDir, "windows-ui-prefs.json");

    private double LoadSavedZoom()
    {
        try
        {
            if (!File.Exists(WindowPrefsPath)) return 1.0;
            using var doc = JsonDocument.Parse(File.ReadAllText(WindowPrefsPath));
            if (doc.RootElement.TryGetProperty("zoom", out var z) && z.TryGetDouble(out var v) && v >= 0.6 && v <= 2.0)
                return v;
        }
        catch { }
        return 1.0;
    }

    private void RestoreWindowBounds()
    {
        try
        {
            if (!File.Exists(WindowPrefsPath)) return;
            using var doc = JsonDocument.Parse(File.ReadAllText(WindowPrefsPath));
            var root = doc.RootElement;
            if (root.TryGetProperty("width", out var w) && root.TryGetProperty("height", out var h))
            {
                var width = Math.Max(MinimumSize.Width, Math.Min(3840, w.GetInt32()));
                var height = Math.Max(MinimumSize.Height, Math.Min(2160, h.GetInt32()));
                Width = width;
                Height = height;
            }
        }
        catch { }
    }

    private void SaveWindowBounds()
    {
        if (WindowState == FormWindowState.Normal)
        {
            SavePrefs(width: Width, height: Height);
        }
    }

    private void SavePrefs(double? zoom = null, int? width = null, int? height = null)
    {
        try
        {
            var curZoom = zoom ?? LoadSavedZoom();
            var curW = width ?? Width;
            var curH = height ?? Height;
            File.WriteAllText(WindowPrefsPath, JsonSerializer.Serialize(new { zoom = curZoom, width = curW, height = curH }));
        }
        catch { }
    }

    private void FinishSmokeIfRequested(bool connected, string? error)
    {
        var reportPath = Environment.GetEnvironmentVariable("G0D_NATIVE_SMOKE_REPORT");
        if (string.IsNullOrWhiteSpace(reportPath) || _smokeFinished) return;
        _smokeFinished = true;
        try
        {
            File.WriteAllText(reportPath, JsonSerializer.Serialize(new
            {
                connected,
                platform = "win32",
                origin = _origin,
                error,
            }));
        }
        catch { }
        BeginInvoke(() =>
        {
            ShutdownRuntime();
            Application.Exit();
        });
    }

    private static async Task<string> ReadAccessUrlAsync(Process runtime, string expectedOrigin, TimeSpan timeout)
    {
        var tcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var pattern = new Regex(@"^http://127\.0\.0\.1:\d+/#session=[0-9a-f]{64}$", RegexOptions.Compiled);

        _ = Task.Run(async () =>
        {
            try
            {
                while (await runtime.StandardOutput.ReadLineAsync() is { } line)
                {
                    var trimmed = line.Trim();
                    if (!tcs.Task.IsCompleted &&
                        pattern.IsMatch(trimmed) &&
                        trimmed.StartsWith(expectedOrigin + "/#session=", StringComparison.OrdinalIgnoreCase))
                    {
                        tcs.TrySetResult(trimmed);
                    }
                }
                if (!tcs.Task.IsCompleted)
                {
                    tcs.TrySetException(new InvalidOperationException("G0DM0D3 runtime exited before publishing a session access URL."));
                }
            }
            catch (Exception ex)
            {
                tcs.TrySetException(ex);
            }
        });

        using var cts = new CancellationTokenSource(timeout);
        using var reg = cts.Token.Register(() =>
            tcs.TrySetException(new TimeoutException("Timed out waiting for G0DM0D3 runtime session access URL.")));
        return await tcs.Task;
    }

    private static async Task WaitForHealthAsync(string url)
    {
        using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(1) };
        var deadline = DateTime.UtcNow.AddSeconds(20);
        while (DateTime.UtcNow < deadline)
        {
            try
            {
                using var resp = await client.GetAsync(url);
                if (resp.IsSuccessStatusCode) return;
            }
            catch { }
            await Task.Delay(150);
        }
        throw new TimeoutException("Timed out waiting for G0DM0D3 local runtime.");
    }

    private void ShutdownRuntime()
    {
        try { _runtime?.StandardInput.Close(); } catch { }
        try
        {
            if (_runtime is { HasExited: false })
            {
                if (!_runtime.WaitForExit(1500)) _runtime.Kill(entireProcessTree: true);
            }
        }
        catch { }
        _runtime = null;
        if (_jobHandle != IntPtr.Zero)
        {
            CloseHandle(_jobHandle);
            _jobHandle = IntPtr.Zero;
        }
    }

    private static int FindFreeLoopbackPort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    private void FlashTaskbar(bool critical)
    {
        if (!IsHandleCreated) return;
        var info = new FLASHWINFO
        {
            cbSize = (uint)Marshal.SizeOf<FLASHWINFO>(),
            hwnd = Handle,
            dwFlags = 0x00000003u | 0x0000000Cu, // FLASHW_ALL | FLASHW_TIMERNOFG
            uCount = critical ? 6u : 3u,
            dwTimeout = 0,
        };
        FlashWindowEx(ref info);
    }

    private static IntPtr CreateKillOnCloseJob()
    {
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            BasicLimitInformation = new JOBOBJECT_BASIC_LIMIT_INFORMATION
            {
                LimitFlags = 0x2000 | 0x1000 // KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK; AppContainer children get their own job.
            }
        };
        var len = Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
        var ptr = Marshal.AllocHGlobal(len);
        try
        {
            Marshal.StructureToPtr(info, ptr, false);
            if (!SetInformationJobObject(job, 9, ptr, (uint)len))
            {
                CloseHandle(job);
                return IntPtr.Zero;
            }
        }
        finally
        {
            Marshal.FreeHGlobal(ptr);
        }
        return job;
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int dwAttribute, ref int pvAttribute, int cbAttribute);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FlashWindowEx(ref FLASHWINFO pwfi);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string? lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [StructLayout(LayoutKind.Sequential)]
    private struct FLASHWINFO
    {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }
}
