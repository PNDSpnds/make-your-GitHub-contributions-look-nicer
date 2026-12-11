using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace PoemSign
{
    /// <summary>
    /// 诗签 托盘启动器：启动并守护 node 后台服务，提供菜单。
    /// 仅使用 .NET Framework 自带类库，可用系统自带 csc.exe 编译（C# 5 语法）。
    /// </summary>
    /// <summary>
    /// 托盘图标探针：有些受限进程会被系统拒绝加入托盘，先用 NIM_ADD/NIM_DELETE 试一次。
    /// </summary>
    internal static class Native
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        internal struct NOTIFYICONDATA
        {
            public int cbSize;
            public IntPtr hWnd;
            public int uID;
            public int uFlags;
            public int uCallbackMessage;
            public IntPtr hIcon;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string szTip;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern bool Shell_NotifyIcon(int message, ref NOTIFYICONDATA data);

        internal const int NIM_ADD = 0;
        internal const int NIM_DELETE = 2;
        internal const int NIF_MESSAGE = 1;
        internal const int NIF_ICON = 2;
        internal const int NIF_TIP = 4;

        internal static bool CanShowTrayIcon(IntPtr owner, IntPtr hIcon)
        {
            try
            {
                NOTIFYICONDATA d = new NOTIFYICONDATA();
                d.cbSize = Marshal.SizeOf(typeof(NOTIFYICONDATA));
                d.hWnd = owner;
                d.uID = 0x7FFA;
                d.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
                d.uCallbackMessage = 0x0400 + 1024;
                d.hIcon = hIcon;
                d.szTip = "诗签";
                bool ok = Shell_NotifyIcon(NIM_ADD, ref d);
                if (ok) Shell_NotifyIcon(NIM_DELETE, ref d);
                return ok;
            }
            catch { return false; }
        }
    }

    internal static class Program
    {
        private static Mutex _mutex;
        private static bool _console;
        private static bool _hidden;

        internal static void Log(string msg)
        {
            try
            {
                Directory.CreateDirectory(Paths.LogDir);
                File.AppendAllText(Paths.LauncherLog,
                    "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + msg + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
            if (_console)
            {
                try { Console.WriteLine(msg); }
                catch { }
            }
        }

        [STAThread]
        private static void Main(string[] args)
        {
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--console") _console = true;
                if (args[i] == "--hidden") _hidden = true;
            }
            Log("=== 启动器开始 args=" + string.Join(" ", args) + " exe=" + Application.ExecutablePath);
            try
            {
                Application.ThreadException += new ThreadExceptionEventHandler(OnThreadException);
                AppDomain.CurrentDomain.UnhandledException += new UnhandledExceptionEventHandler(OnUnhandled);
                MigrateOldData();

                // 先看是否已经有健康的实例在跑：有就只打开面板
                if (Bridge.IsHealthy(1500))
                {
                    Log("已有健康的实例在运行，打开面板后退出");
                    OpenPanel();
                    return;
                }

                int acquired = AcquireSingleInstance();
                if (acquired == 2)
                {
                    Log("单实例锁被占用且无响应，提示用户");
                    try
                    {
                        MessageBox.Show(
                            "诗签已经在后台运行，但面板服务没有响应。\n\n请在任务管理器里结束「诗签.exe」后重新双击。",
                            "诗签", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                    catch { }
                    return;
                }
                if (acquired == 1)
                {
                    // 上一个实例刚起来还没来得及监听端口，多半是双击了两下：只开面板
                    Log("已有刚启动的实例，打开面板后退出");
                    OpenPanel();
                    return;
                }

                Log("获得单实例锁，pid=" + Process.GetCurrentProcess().Id);
                WritePidFile();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Log("创建托盘上下文");
                TrayContext ctx = new TrayContext();
                if (!_hidden)
                {
                    // 手动双击启动时总把面板亮出来：托盘图标可能被系统藏进「隐藏的图标」，
                    // 这个入口保证用户一定看得到东西。
                    ThreadPool.QueueUserWorkItem(new WaitCallback(delegate(object st)
                    {
                        Thread.Sleep(1800);
                        Log("手动启动，打开面板");
                        OpenPanel();
                    }));
                }
                Log("托盘已就绪，进入消息循环");
                Application.Run(ctx);
                Log("消息循环结束");
                RemovePidFile();
            }
            catch (Exception ex)
            {
                Log("致命错误：" + ex);
                if (!_console)
                {
                    try
                    {
                        MessageBox.Show("诗签启动失败：\n\n" + ex.Message + "\n\n详情见 data\\logs\\launcher.log",
                            "诗签", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }
                    catch { }
                }
            }
        }

        private static void OnThreadException(object sender, ThreadExceptionEventArgs e)
        {
            Log("界面线程异常：" + e.Exception);
        }

        internal static void OpenPanel()
        {
            // 浏览器只在这一个函数里打开，而且同一分钟内只开一次。
            // 以前有三条路各自开面板（手动启动 / 首次运行 / 第二次双击），
            // 首次启动三条全命中，于是开了三个标签页。
            try
            {
                string stamp = Path.Combine(Paths.DataDir, "panel.last");
                DateTime now = DateTime.UtcNow;
                try
                {
                    if (File.Exists(stamp))
                    {
                        DateTime last = File.GetLastWriteTimeUtc(stamp);
                        if ((now - last).TotalSeconds < 60)
                        {
                            Log("面板刚打开过，这次不重复开");
                            return;
                        }
                    }
                }
                catch { }
                Directory.CreateDirectory(Paths.DataDir);
                File.WriteAllText(stamp, now.ToString("o"), Encoding.UTF8);
                Process.Start(new ProcessStartInfo(Bridge.Url("/")) { UseShellExecute = true });
                Log("已打开面板");
            }
            catch (Exception ex) { Log("打开面板失败：" + ex.Message); }
        }

        /* 老版本把数据放在 %LOCALAPPDATA%\诗签\data，新版跟 exe 走。
           第一次启动时把旧数据搬过来，别让用户重新填一遍仓库和令牌。 */
        private static void MigrateOldData()
        {
            try
            {
                if (File.Exists(Paths.ConfigFile)) return;
                string old = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "诗签", "data");
                string oldCfg = Path.Combine(old, "config.json");
                if (!File.Exists(oldCfg)) return;
                Directory.CreateDirectory(Paths.DataDir);
                foreach (string f in Directory.GetFiles(old))
                {
                    try { File.Copy(f, Path.Combine(Paths.DataDir, Path.GetFileName(f)), true); }
                    catch { }
                }
                string oldLogs = Path.Combine(old, "logs");
                if (Directory.Exists(oldLogs))
                {
                    Directory.CreateDirectory(Paths.LogDir);
                    foreach (string f in Directory.GetFiles(oldLogs))
                    {
                        try { File.Copy(f, Path.Combine(Paths.LogDir, Path.GetFileName(f)), true); }
                        catch { }
                    }
                }
                Log("已把旧版数据从 " + old + " 搬到 " + Paths.DataDir);
            }
            catch (Exception ex) { Log("迁移旧数据失败：" + ex.Message); }
        }

        private static void WritePidFile()
        {
            try
            {
                Directory.CreateDirectory(Paths.DataDir);
                File.WriteAllText(Paths.PidFile, Process.GetCurrentProcess().Id.ToString(), Encoding.UTF8);
            }
            catch { }
        }

        private static void RemovePidFile()
        {
            try { if (File.Exists(Paths.PidFile)) File.Delete(Paths.PidFile); }
            catch { }
        }

        private static int ReadPidFile()
        {
            try
            {
                if (!File.Exists(Paths.PidFile)) return 0;
                int pid;
                return int.TryParse(File.ReadAllText(Paths.PidFile, Encoding.UTF8).Trim(), out pid) ? pid : 0;
            }
            catch { return 0; }
        }

        // 拿到单实例锁。0=拿到，1=对方刚起来（多半是双击了两下，只开面板），2=对方卡死。
        // 若锁被上一次没退干净的进程占着，就把它清掉再抢。
        private static int AcquireSingleInstance()
        {
            for (int attempt = 0; attempt < 2; attempt++)
            {
                bool created;
                _mutex = new Mutex(true, "PoemSign_SingleInstance_v1", out created);
                if (created) return 0;

                Log("单实例锁已被占用，尝试清理残留进程");
                try { _mutex.Dispose(); } catch { }

                int stalePid = ReadPidFile();
                if (stalePid <= 0 || !Bridge.IsOurProcess(stalePid))
                {
                    Log("pid 文件不可用，无法判断残留进程，放弃");
                    return 2;
                }

                double ageSeconds = 999;
                try
                {
                    Process stale = Process.GetProcessById(stalePid);
                    ageSeconds = (DateTime.Now - stale.StartTime).TotalSeconds;
                }
                catch { }

                if (ageSeconds < 10)
                {
                    Log("对方刚启动 " + (int)ageSeconds + " 秒，判定为重复双击，不抢锁");
                    return 1;
                }

                Log("结束残留进程 pid=" + stalePid + "（已运行 " + (int)ageSeconds + " 秒）");
                try
                {
                    Process stale = Process.GetProcessById(stalePid);
                    stale.Kill();
                    stale.WaitForExit(3000);
                }
                catch (Exception ex) { Log("结束残留进程失败：" + ex.Message); }

                System.Threading.Thread.Sleep(600);
            }
            return 2;
        }

        private static void OnUnhandled(object sender, UnhandledExceptionEventArgs e)
        {
            Log("未处理异常：" + e.ExceptionObject);
        }
    }

    internal static class Paths
    {
        public static string Root { get { return Path.GetDirectoryName(Application.ExecutablePath); } }
        public static string DataDir { get { return Path.Combine(Root, "data"); } }
        public static string LogDir { get { return Path.Combine(DataDir, "logs"); } }
        public static string LauncherLog { get { return Path.Combine(LogDir, "launcher.log"); } }
        public static string ConfigFile { get { return Path.Combine(DataDir, "config.json"); } }
        public static string PidFile { get { return Path.Combine(DataDir, "launcher.pid"); } }

        public static string NodeExe
        {
            get
            {
                string p = Path.Combine(Path.Combine(Root, "运行时"), "node.exe");
                return File.Exists(p) ? p : "node.exe";
            }
        }

        public static string AppJs
        {
            get
            {
                string p = Path.Combine(Path.Combine(Root, "app"), "app.js");
                return File.Exists(p) ? p : Path.Combine(Root, "src\\app.js");
            }
        }

        public static string StartupLnk
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), "诗签.lnk"); }
        }
    }

    internal static class Bridge
    {
        public static int Port()
        {
            try
            {
                if (!File.Exists(Paths.ConfigFile)) return 17860;
                string text = File.ReadAllText(Paths.ConfigFile, Encoding.UTF8);
                Match m = Regex.Match(text, "\"port\"\\s*:\\s*(\\d+)");
                if (m.Success)
                {
                    int p;
                    if (int.TryParse(m.Groups[1].Value, out p) && p > 0) return p;
                }
            }
            catch { }
            return 17860;
        }

        public static string Url(string path) { return "http://127.0.0.1:" + Port() + path; }

        public static bool IsHealthy(int timeoutMs)
        {
            try
            {
                string body = Get("/health", timeoutMs);
                return body != null && body.IndexOf("\"ok\":true", StringComparison.Ordinal) >= 0;
            }
            catch { return false; }
        }

        public static bool IsOurProcess(int pid)
        {
            try
            {
                Process p = Process.GetProcessById(pid);
                if (p == null || p.HasExited) return false;
                return string.Equals(p.ProcessName, "诗签", StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        public static string Get(string path, int timeoutMs)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(Url(path));
            req.Proxy = null;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return sr.ReadToEnd();
            }
        }

        public static string Post(string path, string json)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(Url(path));
            req.Proxy = null;
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Timeout = 20000;
            byte[] data = Encoding.UTF8.GetBytes(string.IsNullOrEmpty(json) ? "{}" : json);
            req.ContentLength = data.Length;
            using (Stream s = req.GetRequestStream()) { s.Write(data, 0, data.Length); }
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return sr.ReadToEnd();
            }
        }

        public static string Field(string json, string name)
        {
            if (json == null) return "";
            Match m = Regex.Match(json, "\"" + Regex.Escape(name) + "\"\\s*:\\s*(\"([^\"]*)\"|(-?[0-9.]+)|(true|false))");
            if (!m.Success) return "";
            if (m.Groups[2].Success) return m.Groups[2].Value;
            if (m.Groups[3].Success) return m.Groups[3].Value;
            if (m.Groups[4].Success) return m.Groups[4].Value;
            return "";
        }
    }

    internal sealed class TrayContext : ApplicationContext
    {
        private readonly NotifyIcon _icon;
        private readonly ContextMenuStrip _menu;
        private readonly System.Windows.Forms.Timer _poll;
        private readonly Control _sync;
        private readonly Icon _appIcon;
        private readonly bool _trayOk;
        private Process _child;
        private bool _exiting;
        private int _restarts;
        private string _statusJson = "";
        private string _lastErr = "";

        private ToolStripMenuItem _miToday;
        private ToolStripMenuItem _miPause;
        private ToolStripMenuItem _miAutoStart;

        public TrayContext()
        {
            Icon ico = null;
            try { ico = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch { }
            _appIcon = ico != null ? ico : SystemIcons.Application;

            _sync = new Control();
            IntPtr dummy = _sync.Handle; // 强制创建消息窗口，供跨线程 BeginInvoke
            _trayOk = Native.CanShowTrayIcon(_sync.Handle, _appIcon.Handle);
            Program.Log("托盘图标可加入：" + _trayOk);

            _menu = new ContextMenuStrip();
            _miToday = new ToolStripMenuItem("今日：正在连接…");
            _miToday.Enabled = false;
            ToolStripMenuItem miVerse = new ToolStripMenuItem("今日诗句：—");
            miVerse.Enabled = false;

            _menu.Items.Add(_miToday);
            _menu.Items.Add(miVerse);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(new ToolStripMenuItem("打开面板", null, new EventHandler(OnOpenPanel)));
            _menu.Items.Add(new ToolStripMenuItem("立即写一首", null, new EventHandler(OnRunNow)));
            _miPause = new ToolStripMenuItem("暂停", null, new EventHandler(OnTogglePause));
            _menu.Items.Add(_miPause);
            _menu.Items.Add(new ToolStripMenuItem("补最近几天", null, new EventHandler(OnMakeup)));
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(new ToolStripMenuItem("打开数据目录", null, new EventHandler(OnOpenFolder)));
            _menu.Items.Add(new ToolStripMenuItem("查看今天的日志", null, new EventHandler(OnOpenLog)));
            _menu.Items.Add(new ToolStripMenuItem("重启后台服务", null, new EventHandler(OnRestart)));
            _miAutoStart = new ToolStripMenuItem("开机自启", null, new EventHandler(OnToggleAutoStart));
            _miAutoStart.Checked = File.Exists(Paths.StartupLnk);
            _menu.Items.Add(_miAutoStart);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(new ToolStripMenuItem("关于 诗签", null, new EventHandler(OnAbout)));
            _menu.Items.Add(new ToolStripMenuItem("退出", null, new EventHandler(OnExit)));
            _menu.Opening += new CancelEventHandler(OnMenuOpening);

            _icon = new NotifyIcon();
            _icon.Icon = _appIcon;
            _icon.Text = "诗签 · 启动中…";
            _icon.ContextMenuStrip = _menu;
            _icon.Visible = true;
            _icon.DoubleClick += new EventHandler(OnOpenPanel);

            StartChild();

            // 气泡提示会让 Windows 把新图标从「隐藏的图标」里浮出来，顺便告诉用户图标在哪
            if (_trayOk)
            {
                ThreadPool.QueueUserWorkItem(new WaitCallback(delegate(object st)
                {
                    Thread.Sleep(1200);
                    UiInvoke(delegate
                    {
                        try
                        {
                            _icon.ShowBalloonTip(5000, "诗签已启动",
                                "它会在后台按时签到。没看到图标就点任务栏上的 ^ 展开隐藏的图标。", ToolTipIcon.Info);
                        }
                        catch { }
                    });
                }));
            }

            _poll = new System.Windows.Forms.Timer();
            _poll.Interval = 15000;
            _poll.Tick += new EventHandler(OnPollTick);
            _poll.Start();

            ThreadPool.QueueUserWorkItem(new WaitCallback(delegate(object st) { Thread.Sleep(3500); PollAsync(); }));
            // 首次运行不再额外开面板：手动启动那条已经开过一次，这里再开就是第二个标签页。
        }

        /* -------------------------------- 线程与提示 ------------------------------- */

        private void UiInvoke(MethodInvoker a)
        {
            try
            {
                if (_sync.IsHandleCreated) _sync.BeginInvoke(a);
                else a();
            }
            catch { }
        }

        private void ShowBalloon(string title, string text, ToolTipIcon icon)
        {
            UiInvoke(delegate
            {
                try
                {
                    _icon.BalloonTipTitle = title;
                    _icon.BalloonTipText = text;
                    _icon.BalloonTipIcon = icon;
                    _icon.ShowBalloonTip(4000);
                }
                catch { }
            });
        }

        private static string Truncate(string s, int n)
        {
            if (s == null) return "";
            return s.Length <= n ? s : s.Substring(0, n);
        }

        private void LogLine(string msg) { Program.Log(msg); }

        private bool IsFirstRun()
        {
            try
            {
                if (!File.Exists(Paths.ConfigFile)) return true;
                string t = File.ReadAllText(Paths.ConfigFile, Encoding.UTF8);
                Match m = Regex.Match(t, "\"repo\"\\s*:\\s*\"([^\"]*)\"");
                return !m.Success || m.Groups[1].Value.Trim().Length == 0;
            }
            catch { return true; }
        }

        /* ------------------------------- 子进程守护 ------------------------------- */

        private void StartChild()
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = Paths.NodeExe;
                psi.Arguments = "\"" + Paths.AppJs + "\" --hidden";
                psi.WorkingDirectory = Paths.Root;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                _child = new Process();
                _child.StartInfo = psi;
                _child.EnableRaisingEvents = true;
                _child.OutputDataReceived += new DataReceivedEventHandler(OnChildOutput);
                _child.ErrorDataReceived += new DataReceivedEventHandler(OnChildOutput);
                _child.Exited += new EventHandler(OnChildExit);
                _child.Start();
                _child.BeginOutputReadLine();
                _child.BeginErrorReadLine();
                LogLine("已启动后台服务 pid=" + _child.Id);
            }
            catch (Exception ex)
            {
                LogLine("启动后台失败：" + ex.Message);
                ShowBalloon("启动失败", "找不到 运行时\\node.exe 或 app\\app.js，请确认文件完整。", ToolTipIcon.Error);
            }
        }

        private void OnChildOutput(object sender, DataReceivedEventArgs e)
        {
            // 输出已由 node 自己写入 data\logs，这里仅排空管道避免阻塞
        }

        private void OnChildExit(object sender, EventArgs e)
        {
            if (_exiting) return;
            int code = -1;
            try { code = _child.ExitCode; } catch { }
            LogLine("后台服务退出，代码 " + code);
            _restarts++;
            if (_restarts > 10)
            {
                ShowBalloon("后台服务反复退出", "已重试 10 次，请打开日志排查。", ToolTipIcon.Error);
                return;
            }
            ThreadPool.QueueUserWorkItem(new WaitCallback(delegate(object st)
            {
                Thread.Sleep(5000);
                if (_exiting) return;
                LogLine("准备重启（第 " + _restarts + " 次）");
                UiInvoke(delegate { StartChild(); });
            }));
        }

        /* --------------------------------- 菜单动作 -------------------------------- */

        private void OpenPanel()
        {
            // 菜单和双击都走同一个入口，去重逻辑只有一份
            Program.OpenPanel();
        }

        private void PostAsync(string path, string body, string okText)
        {
            ThreadPool.QueueUserWorkItem(new WaitCallback(delegate(object st)
            {
                try
                {
                    Bridge.Post(path, body);
                    PollAsync();
                    if (!string.IsNullOrEmpty(okText)) ShowBalloon("诗签", okText, ToolTipIcon.Info);
                }
                catch (Exception ex)
                {
                    ShowBalloon("操作失败", ex.Message, ToolTipIcon.Error);
                }
            }));
        }

        private void OnOpenPanel(object sender, EventArgs e) { OpenPanel(); }

        private void OnRunNow(object sender, EventArgs e) { PostAsync("/api/run-now", "{}", "已提交一首"); }

        private void OnTogglePause(object sender, EventArgs e)
        {
            bool paused = Bridge.Field(_statusJson, "paused") == "true";
            PostAsync("/api/pause", "{\"paused\":" + (paused ? "false" : "true") + "}", paused ? "已恢复" : "已暂停");
        }

        private void OnMakeup(object sender, EventArgs e) { PostAsync("/api/makeup", "{}", "开始补交最近几天"); }

        private void OnOpenFolder(object sender, EventArgs e)
        {
            try
            {
                Directory.CreateDirectory(Paths.DataDir);
                Process.Start(new ProcessStartInfo(Paths.DataDir) { UseShellExecute = true });
            }
            catch { }
        }

        private void OnOpenLog(object sender, EventArgs e)
        {
            try
            {
                string f = Path.Combine(Paths.LogDir, DateTime.Now.ToString("yyyy-MM-dd") + ".log");
                if (File.Exists(f)) Process.Start("notepad.exe", "\"" + f + "\"");
                else
                {
                    Directory.CreateDirectory(Paths.LogDir);
                    Process.Start(new ProcessStartInfo(Paths.LogDir) { UseShellExecute = true });
                }
            }
            catch { }
        }

        private void OnRestart(object sender, EventArgs e)
        {
            _restarts = 0;
            try { if (_child != null && !_child.HasExited) _child.Kill(); }
            catch { }
        }

        private void OnToggleAutoStart(object sender, EventArgs e)
        {
            try
            {
                if (File.Exists(Paths.StartupLnk)) File.Delete(Paths.StartupLnk);
                else CreateShortcut();
            }
            catch (Exception ex)
            {
                ShowBalloon("设置自启失败", ex.Message, ToolTipIcon.Warning);
            }
            _miAutoStart.Checked = File.Exists(Paths.StartupLnk);
        }

        private void OnAbout(object sender, EventArgs e)
        {
            MessageBox.Show(
                "诗签 · 每日一诗自动签到\n\n面板地址：" + Bridge.Url("/") + "\n数据目录：" + Paths.DataDir,
                "关于", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void OnExit(object sender, EventArgs e)
        {
            _exiting = true;
            try { _poll.Stop(); } catch { }
            try { _icon.Visible = false; } catch { }
            try { if (_child != null && !_child.HasExited) _child.Kill(); } catch { }
            LogLine("用户退出");
            ExitThread();
        }

        private void OnMenuOpening(object sender, CancelEventArgs e)
        {
            _miAutoStart.Checked = File.Exists(Paths.StartupLnk);
        }

        /* -------------------------------- 开机自启 -------------------------------- */

        private static void ComSet(object o, string name, object val)
        {
            o.GetType().InvokeMember(name, BindingFlags.SetProperty, null, o, new object[] { val });
        }

        private static object ComCall(object o, string name, object[] args)
        {
            return o.GetType().InvokeMember(name, BindingFlags.InvokeMethod, null, o, args);
        }

        private static void CreateShortcut()
        {
            string lnk = Paths.StartupLnk;
            Directory.CreateDirectory(Path.GetDirectoryName(lnk));
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(t);
            object sc = ComCall(shell, "CreateShortcut", new object[] { lnk });
            ComSet(sc, "TargetPath", Application.ExecutablePath);
            ComSet(sc, "Arguments", "--hidden");
            ComSet(sc, "WorkingDirectory", Paths.Root);
            ComSet(sc, "IconLocation", Application.ExecutablePath + ",0");
            ComSet(sc, "Description", "诗签 · 每日一诗自动签到");
            ComCall(sc, "Save", new object[] { });
        }

        /* ---------------------------------- 状态 ---------------------------------- */

        private void OnPollTick(object sender, EventArgs e) { PollAsync(); }

        private void PollAsync()
        {
            ThreadPool.QueueUserWorkItem(new WaitCallback(delegate(object st)
            {
                string json = null;
                try { json = Bridge.Get("/api/status", 6000); }
                catch { }
                UiInvoke(delegate { ApplyStatus(json); });
            }));
        }

        private void ApplyStatus(string json)
        {
            if (json == null)
            {
                try { _icon.Text = Truncate("诗签 · 后台启动中…", 62); }
                catch { }
                return;
            }
            _statusJson = json;
            string planned = Bridge.Field(json, "planned");
            string done = Bridge.Field(json, "done");
            string paused = Bridge.Field(json, "paused");
            string nextAt = Bridge.Field(json, "nextAt");
            string err = Bridge.Field(json, "lastError");
            string title = Bridge.Field(json, "title");
            string line = Bridge.Field(json, "line");

            string next = nextAt.Length >= 16 ? nextAt.Substring(11, 5) : "";
            string tip = "诗签 · 今日 " + done + "/" + planned + (paused == "true" ? "（已暂停）" : "");
            try { _icon.Text = Truncate(tip, 62); }
            catch { }

            _miToday.Text = "今日：已写 " + done + " / 计划 " + planned + (next.Length > 0 ? "，下一次 " + next : "");
            _miPause.Text = paused == "true" ? "恢复" : "暂停";

            if (err.Length > 0)
            {
                if (err != _lastErr)
                {
                    _lastErr = err;
                    ShowBalloon("提交出错了", err.Length > 120 ? err.Substring(0, 120) : err, ToolTipIcon.Warning);
                }
            }
            else
            {
                _lastErr = "";
            }
            if (title.Length > 0)
            {
                // 菜单第二行显示今天最后写的一句
                string verse = "《" + title + "》" + line;
                if (verse.Length > 46)
                {
                    _menu.Items[1].Text = Truncate(verse, 46);
                }
                else
                {
                    _menu.Items[1].Text = verse;
                }
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_poll != null) _poll.Dispose();
                if (_icon != null)
                {
                    _icon.Visible = false;
                    _icon.Dispose();
                }
                if (_menu != null) _menu.Dispose();
                if (_sync != null) _sync.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
