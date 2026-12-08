using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Mutex = System.Threading.Mutex;
using AbandonedMutexException = System.Threading.AbandonedMutexException;

namespace ClaudeDelegate
{
    public sealed class ActivityWindow : Form
    {
        const int PopupWidth = 480;
        const int GaugeHeight = 58;
        int GaugeTop { get { return rows.Count == 0 ? 16 : 54; } }
        int ActivityTop { get { return GaugeTop + GaugeHeight; } }
        const int RowHeight = 108;
        const int WorkerPitch = 46;
        const int WorkerLineHeight = 34;
        int workersPerLine = 5;
        const int MarginSize = 24;
        const int PopupGap = 8;
        // Claude palette from getdesign.md/design-md/claude/preview.
        static readonly Color Background = Color.FromArgb(0xfa, 0xf9, 0xf5);
        static readonly Color Card = Color.FromArgb(0xf5, 0xf0, 0xe8);
        static readonly Color Border = Color.FromArgb(0xe6, 0xdf, 0xd8);
        static readonly Color Ink = Color.FromArgb(0x14, 0x14, 0x13);
        static readonly Color Muted = Color.FromArgb(0x6c, 0x6a, 0x64);
        static readonly Color Coral = Color.FromArgb(0xa9, 0x58, 0x3e);
        static readonly Color Teal = Color.FromArgb(0x5d, 0xb8, 0xa6);
        static readonly Color SpriteClay = Color.FromArgb(0xd8, 0x76, 0x56);
        static readonly DataContractJsonSerializer Serializer = new DataContractJsonSerializer(typeof(Activity));

        readonly string directory;
        readonly Timer refresh = new Timer { Interval = 500 };
        readonly Timer animate = new Timer { Interval = 115 };
        readonly NotifyIcon tray = new NotifyIcon();
        readonly ContextMenuStrip menu = new ContextMenuStrip();
        readonly Font titleFont = new Font("Noto Sans KR", 10.5f, FontStyle.Bold);
        readonly Font caption = new Font("Noto Sans KR", 9);
        readonly Font number = new Font("Noto Sans KR", 10, FontStyle.Bold);
        readonly Bitmap awake = DrawSprite(false);
        readonly Bitmap eyesClosed = DrawSprite(true);
        readonly Icon awakeIcon = DrawTrayIcon(false, 0);
        readonly Icon raisedIcon = DrawTrayIcon(false, -1);
        readonly Icon blinkIcon = DrawTrayIcon(true, -1);
        readonly Icon asleepIcon = DrawTrayIcon(true, 0);
        List<Activity> rows = new List<Activity>();
        Point trayPosition;
        int frame;
        int running;
        int queued;
        readonly UsageGauge codex = new UsageGauge("Codex");
        readonly UsageGauge claude = new UsageGauge("Claude");

        [DataContract]
        sealed class Usage
        {
            [DataMember(Name = "usedPercentage")] public double? Used { get; set; }
            [DataMember(Name = "windowMinutes")] public int? Minutes { get; set; }
            [DataMember(Name = "resetAt")] public long? ResetAt { get; set; }
            [DataMember(Name = "stale")] public bool Stale { get; set; }
        }

        sealed class UsageGauge
        {
            public readonly string Name;
            public Usage Value;
            public DateTime LastAttempt;
            public bool Loading;
            public bool Failed;
            public UsageGauge(string name) { Name = name; }
        }

        [DataContract]
        sealed class Activity
        {
            [DataMember(Name = "chatId")] public string ChatId { get; set; }
            [DataMember(Name = "title")] public string Title { get; set; }
            [DataMember(Name = "running")] public int Running { get; set; }
            [DataMember(Name = "queued")] public int Queued { get; set; }
            [DataMember(Name = "sessions")] public List<WorkerSession> Sessions { get; set; }
        }

        [DataContract]
        sealed class WorkerSession
        {
            [DataMember(Name = "id")] public string Id { get; set; }
            [DataMember(Name = "preview")] public string Preview { get; set; }
            [DataMember(Name = "startedAt")] public long StartedAt { get; set; }
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

        [DllImport("user32.dll")]
        static extern bool DestroyIcon(IntPtr icon);

        [STAThread]
        public static void Main(string[] args)
        {
            if (args.Length > 1) return;
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var directory = Path.GetFullPath(args.Length == 1 ? args[0] : Path.Combine(local, "ClaudeDelegate", "activity"));
            string key;
            using (var hash = SHA256.Create())
            {
                key = Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(directory.ToUpperInvariant()))).Replace('/', '_');
            }
            using (var mutex = new Mutex(false, "Local\\ClaudeDelegate-" + key))
            {
                bool owns;
                try { owns = mutex.WaitOne(0); }
                catch (AbandonedMutexException) { owns = true; }
                if (!owns) return;
                try
                {
                    SetCurrentProcessExplicitAppUserModelID("Codex.ClaudeDelegate.Activity");
                    Application.EnableVisualStyles();
                    using (var window = new ActivityWindow(directory))
                    {
                        window.RefreshActivity();
                        Application.Run();
                    }
                }
                finally { mutex.ReleaseMutex(); }
            }
        }

        ActivityWindow(string directory)
        {
            this.directory = directory;
            Text = "Claude 작업 현황";
            AccessibleName = Text;
            BackColor = Background;
            ForeColor = Ink;
            ClientSize = new Size(PopupWidth, 220);
            StartPosition = FormStartPosition.Manual;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            KeyPreview = true;
            DoubleBuffered = true;
            ResizeRedraw = true;
            AutoScroll = true;

            menu.Items.Add("모니터 종료", null, (sender, args) => Application.ExitThread());
            tray.ContextMenuStrip = menu;
            tray.Icon = asleepIcon;
            tray.Text = "Claude 작업 현황 · 휴식 중";
            tray.MouseClick += (sender, args) =>
            {
                if (args.Button == MouseButtons.Left) OpenPopup();
            };
            tray.Visible = true;
            Deactivate += (sender, args) => Hide();
            VisibleChanged += (sender, args) => UpdateAnimation();
            FormClosed += (sender, args) => Application.ExitThread();
            refresh.Tick += (sender, args) => RefreshActivity();
            animate.Tick += (sender, args) =>
            {
                frame = (frame + 1) % 120;
                if (running > 0)
                {
                    int step = frame % 12;
                    tray.Icon = step < 6 ? awakeIcon : (step == 11 ? blinkIcon : raisedIcon);
                }
                if (Visible) Invalidate();
            };
            refresh.Start();
        }

        void OpenPopup()
        {
            trayPosition = Cursor.Position;
            AutoScrollPosition = Point.Empty;
            PlacePopup();
            Show();
            Activate();
            RefreshUsage(codex);
            RefreshUsage(claude);
        }

        async void RefreshUsage(UsageGauge gauge)
        {
            if (gauge.Loading || DateTime.UtcNow - gauge.LastAttempt < TimeSpan.FromMinutes(1)) return;
            gauge.Loading = true;
            gauge.LastAttempt = DateTime.UtcNow;
            try
            {
                gauge.Value = await Task.Run(() => ReadUsage(gauge == codex));
                gauge.Failed = false;
            }
            catch (Exception) { gauge.Failed = true; }
            finally
            {
                gauge.Loading = false;
                if (!IsDisposed && !Disposing && Visible) Invalidate();
            }
        }

        static Usage ReadUsage(bool isCodex)
        {
            var scripts = AppDomain.CurrentDomain.BaseDirectory;
            var script = Path.Combine(scripts, isCodex ? "codex-usage.mjs" : "claude-review.mjs");
            var node = Environment.GetEnvironmentVariable("CLAUDE_DELEGATE_NODE");
            if (String.IsNullOrEmpty(node)) node = "node.exe";
            var info = new ProcessStartInfo(node, "\"" + script + "\"" + (isCodex ? "" : " usage")) {
                WorkingDirectory = scripts, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8
            };
            using (var process = Process.Start(info))
            {
                var output = process.StandardOutput.ReadToEndAsync();
                process.BeginErrorReadLine();
                if (!process.WaitForExit(55000))
                {
                    process.Kill();
                    throw new TimeoutException();
                }
                if (process.ExitCode != 0) throw new InvalidDataException();
                using (var stream = new MemoryStream(Encoding.UTF8.GetBytes(output.GetAwaiter().GetResult())))
                {
                    var usage = (Usage)new DataContractJsonSerializer(typeof(Usage)).ReadObject(stream);
                    if (usage == null || !usage.Used.HasValue || Double.IsNaN(usage.Used.Value)
                        || usage.Used.Value < 0 || usage.Used.Value > 100) throw new InvalidDataException();
                    if (!isCodex) usage.Minutes = 300;
                    return usage;
                }
            }
        }

        void PlacePopup()
        {
            var screen = Screen.FromPoint(trayPosition);
            var area = screen.WorkingArea;
            int width = Math.Min(PopupWidth, area.Width - 2 * PopupGap);
            workersPerLine = Clamp((width - SystemInformation.VerticalScrollBarWidth - 2 * MarginSize - 32) / WorkerPitch, 1, 5);
            int contentHeight = ActivityTop + MarginSize;
            if (rows.Count == 0) contentHeight += RowHeight;
            foreach (var row in rows) contentHeight += ChatHeight(row);
            Size = new Size(width, Math.Min(contentHeight, Math.Min(480, area.Height - 2 * PopupGap)));
            AutoScrollMinSize = new Size(0, contentHeight);
            int x = Clamp(trayPosition.X - Width + 16, area.Left + PopupGap, area.Right - Width - PopupGap);
            int y = Clamp(trayPosition.Y - Height - PopupGap, area.Top + PopupGap, area.Bottom - Height - PopupGap);
            if (area.Top > screen.Bounds.Top) y = area.Top + PopupGap;
            else if (area.Bottom < screen.Bounds.Bottom) y = area.Bottom - Height - PopupGap;
            else if (area.Left > screen.Bounds.Left) x = area.Left + PopupGap;
            else if (area.Right < screen.Bounds.Right) x = area.Right - Width - PopupGap;
            Location = new Point(x, y);
        }

        static int Clamp(int value, int min, int max)
        {
            return Math.Max(min, Math.Min(value, max));
        }

        int ChatHeight(Activity row)
        {
            return RowHeight + Math.Max(0, row.Running - 1) / workersPerLine * WorkerLineHeight;
        }

        protected override bool ProcessCmdKey(ref Message message, Keys keyData)
        {
            if (keyData != Keys.Escape) return base.ProcessCmdKey(ref message, keyData);
            Hide();
            return true;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
            }
            base.OnFormClosing(e);
        }

        List<Activity> ReadActivity(DateTime now)
        {
            var chats = new Dictionary<string, Activity>(StringComparer.OrdinalIgnoreCase);
            if (!Directory.Exists(directory)) return new List<Activity>();
            foreach (var file in Directory.EnumerateFiles(directory, "run-*.json"))
            {
                try
                {
                    var age = now - File.GetLastWriteTimeUtc(file);
                    if (age.TotalDays > 1) File.Delete(file);
                    if (age.TotalSeconds > 12) continue;
                    using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                    {
                        if (stream.Length > 4 * 1024 * 1024) continue;
                        var run = (Activity)Serializer.ReadObject(stream);
                        Guid chatId;
                        if (run == null || !Guid.TryParseExact(run.ChatId, "D", out chatId)
                            || run.Running < 0 || run.Queued < 0 || (run.Running == 0 && run.Queued == 0)) continue;
                        if (run.Sessions == null) run.Sessions = new List<WorkerSession>();
                        run.Sessions.RemoveAll(session => session == null);
                        Activity chat;
                        if (chats.TryGetValue(run.ChatId, out chat))
                        {
                            chat.Running += run.Running;
                            chat.Queued += run.Queued;
                            chat.Sessions.AddRange(run.Sessions);
                            if (String.IsNullOrWhiteSpace(chat.Title)) chat.Title = run.Title;
                        }
                        else chats.Add(run.ChatId, run);
                    }
                }
                catch (IOException) { /* The writer may have completed between polling and reading. */ }
                catch (UnauthorizedAccessException) { }
                catch (SerializationException) { }
            }
            var result = new List<Activity>(chats.Values);
            foreach (var chat in result)
                chat.Sessions.Sort((a, b) => a.StartedAt != b.StartedAt
                    ? a.StartedAt.CompareTo(b.StartedAt) : String.CompareOrdinal(a.Id, b.Id));
            result.Sort((left, right) => StringComparer.OrdinalIgnoreCase.Compare(left.Title ?? left.ChatId, right.Title ?? right.ChatId));
            return result;
        }

        void RefreshActivity()
        {
            var now = DateTime.UtcNow;
            try { rows = ReadActivity(now); }
            catch (IOException) { return; }
            catch (UnauthorizedAccessException) { return; }
            running = 0;
            queued = 0;
            foreach (var row in rows)
            {
                running += row.Running;
                queued += row.Queued;
            }
            Text = rows.Count == 0
                ? "Claude 작업 현황 · 휴식 중"
                : String.Format("Claude 작업 현황 · 실행 {0} · 대기 {1}", running, queued);
            tray.Text = Text;
            AccessibleDescription = Text;
            if (Visible)
            {
                RefreshUsage(codex);
                RefreshUsage(claude);
                PlacePopup();
                Invalidate();
            }
            if (running == 0) tray.Icon = rows.Count == 0 ? asleepIcon : awakeIcon;
            UpdateAnimation();
        }

        void UpdateAnimation()
        {
            if (Disposing || IsDisposed) return;
            animate.Enabled = running > 0 || (Visible && rows.Count == 0);
            refresh.Interval = rows.Count > 0 || Visible ? 500 : 1500;
        }

        static Icon DrawTrayIcon(bool eyesClosed, int offset)
        {
            using (var sprite = DrawSprite(eyesClosed, 14))
            using (var canvas = new Bitmap(16, 16))
            {
                using (var g = Graphics.FromImage(canvas)) g.DrawImageUnscaled(sprite, 1, 3 + offset);
                var handle = canvas.GetHicon();
                try
                {
                    using (var icon = Icon.FromHandle(handle)) return (Icon)icon.Clone();
                }
                finally { DestroyIcon(handle); }
            }
        }

        static Bitmap DrawSprite(bool eyesClosed, int width = 36)
        {
            // The attached sprite has a 24-pixel body within a 36-by-24 silhouette.
            double scale = width / 36.0;
            var sprite = new Bitmap(width, (int)Math.Round(24 * scale));
            using (var g = Graphics.FromImage(sprite))
            using (var clay = new SolidBrush(SpriteClay))
            {
                FillPixelBlock(g, clay, scale, 6, 0, 24, 18);
                FillPixelBlock(g, clay, scale, 0, 6, 36, 6);
                FillPixelBlock(g, clay, scale, 6, 18, 4, 6);
                FillPixelBlock(g, clay, scale, 12, 18, 4, 6);
                FillPixelBlock(g, clay, scale, 21, 18, 3, 6);
                FillPixelBlock(g, clay, scale, 26, 18, 4, 6);
                FillPixelBlock(g, Brushes.Black, scale, 10, eyesClosed ? 6 : 4, eyesClosed ? 3 : 2, eyesClosed ? 1 : 2);
                FillPixelBlock(g, Brushes.Black, scale, 24, eyesClosed ? 6 : 4, eyesClosed ? 3 : 2, eyesClosed ? 1 : 2);
            }
            return sprite;
        }

        static void FillPixelBlock(Graphics g, Brush brush, double scale, int x, int y, int width, int height)
        {
            int left = (int)Math.Round(x * scale);
            int top = (int)Math.Round(y * scale);
            int right = (int)Math.Round((x + width) * scale);
            int bottom = (int)Math.Round((y + height) * scale);
            g.FillRectangle(brush, left, top, Math.Max(1, right - left), Math.Max(1, bottom - top));
        }

        static void DrawText(Graphics g, string text, Font font, Color color, Rectangle bounds, bool right = false)
        {
            var flags = TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis
                | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.PreserveGraphicsTranslateTransform;
            if (right) flags |= TextFormatFlags.Right;
            TextRenderer.DrawText(g, text, font, bounds, color, flags);
        }

        static void DrawCard(Graphics g, Brush fill, Pen border, Rectangle bounds)
        {
            const int diameter = 24;
            using (var path = new GraphicsPath())
            {
                path.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
                path.AddArc(bounds.Right - diameter, bounds.Top, diameter, diameter, 270, 90);
                path.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
                path.AddArc(bounds.Left, bounds.Bottom - diameter, diameter, diameter, 90, 90);
                path.CloseFigure();
                g.FillPath(fill, path);
                g.DrawPath(border, path);
            }
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (running > 0) Invalidate();
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            var g = e.Graphics;
            int width = ClientSize.Width;
            using (var frameBorder = new Pen(Border))
                g.DrawRectangle(frameBorder, 0, 0, width - 1, ClientSize.Height - 1);
            g.TranslateTransform(0, AutoScrollPosition.Y);
            var pointer = PointToClient(Cursor.Position);
            bool inside = ClientRectangle.Contains(pointer);
            pointer.Offset(0, -AutoScrollPosition.Y);
            Rectangle hovered = Rectangle.Empty;
            WorkerSession session = null;
            if (rows.Count > 0)
            {
                DrawText(g, String.Format("Codex 채팅 {0}개", rows.Count), caption, Muted, new Rectangle(MarginSize, 12, width - 220, 24));
                DrawText(g, String.Format("실행 {0}", running), number, running > 0 ? Coral : Muted, new Rectangle(width - 202, 12, 88, 24), true);
                DrawText(g, String.Format("대기 {0}", queued), caption, Muted, new Rectangle(width - 110, 12, 86, 24), true);
            }

            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (var border = new Pen(Border))
            using (var card = new SolidBrush(Card))
            using (var dot = new SolidBrush(Teal))
            {
                if (rows.Count > 0) g.DrawLine(border, MarginSize, 43, width - MarginSize, 43);
                const int gap = 20;
                int gaugeWidth = (width - 2 * MarginSize - gap) / 2;
                DrawUsage(g, codex, MarginSize, gaugeWidth, Teal);
                DrawUsage(g, claude, MarginSize + gaugeWidth + gap, gaugeWidth, Coral);
                if (rows.Count == 0)
                {
                    var rest = new Rectangle(MarginSize, ActivityTop, width - 2 * MarginSize - 1, RowHeight - 8);
                    DrawCard(g, card, border, rest);
                    g.DrawImageUnscaled(eyesClosed, 48, ActivityTop + 38);
                    DrawText(g, "z", caption, Coral, new Rectangle(83 + frame / 12 % 3, ActivityTop + 17 - frame / 6 % 5, 20, 19));
                    DrawText(g, "휴식 중", titleFont, Ink, new Rectangle(110, ActivityTop + 34, width - 160, 32));
                }
                int rowTop = ActivityTop;
                var viewport = new Rectangle(0, -AutoScrollPosition.Y, width, ClientSize.Height);
                foreach (var row in rows)
                {
                    int height = ChatHeight(row);
                    var bounds = new Rectangle(MarginSize, rowTop, width - 2 * MarginSize - 1, height - 8);
                    rowTop += height;
                    if (!bounds.IntersectsWith(viewport)) continue;
                    DrawCard(g, card, border, bounds);
                    int left = bounds.Left + 16;
                    string shortId = row.ChatId.Substring(0, 13) + "…" + row.ChatId.Substring(row.ChatId.Length - 4);
                    DrawText(g, row.Title ?? ("Codex 채팅 " + shortId), titleFont, Ink, new Rectangle(left, bounds.Y + 10, bounds.Width - 156, 28));
                    if (!String.IsNullOrWhiteSpace(row.Title))
                        DrawText(g, shortId, caption, Muted, new Rectangle(left, bounds.Y + 37, bounds.Width - 156, 19));
                    if (row.Running > 0) g.FillEllipse(dot, bounds.Right - 87, bounds.Y + 23, 6, 6);
                    DrawText(g, String.Format("실행 {0}", row.Running), number, row.Running > 0 ? Ink : Muted, new Rectangle(bounds.Right - 77, bounds.Y + 13, 61, 25), true);
                    DrawText(g, String.Format("대기 {0}", row.Queued), caption, Muted, new Rectangle(bounds.Right - 77, bounds.Y + 40, 61, 20), true);
                    int spritesTop = bounds.Y + 66;
                    int firstLine = Math.Max(0, (viewport.Top - spritesTop - awake.Height) / WorkerLineHeight);
                    int lastLine = Math.Max(0, (viewport.Bottom - spritesTop + 5) / WorkerLineHeight);
                    int end = Math.Min(row.Running, (lastLine + 1) * workersPerLine);
                    for (int worker = firstLine * workersPerLine; worker < end; worker++)
                    {
                        int step = (frame + worker * 3) % 10;
                        int bob = step < 5 ? 0 : 3;
                        int x = left + worker % workersPerLine * WorkerPitch;
                        int y = spritesTop + worker / workersPerLine * WorkerLineHeight;
                        g.DrawImageUnscaled(step == 7 ? eyesClosed : awake, x, y - bob);
                        var hit = new Rectangle(x - 3, y - 5, awake.Width + 6, awake.Height + 8);
                        if (inside && hit.Contains(pointer))
                        {
                            hovered = hit;
                            session = worker < row.Sessions.Count ? row.Sessions[worker] : null;
                        }
                    }
                }
                if (!hovered.IsEmpty)
                {
                    g.ResetTransform();
                    hovered.Offset(0, AutoScrollPosition.Y);
                    DrawSessionTip(g, hovered, session, border);
                }
            }
        }

        void DrawSessionTip(Graphics g, Rectangle anchor, WorkerSession session, Pen border)
        {
            const int height = 68;
            int width = Math.Min(344, ClientSize.Width - 2 * PopupGap);
            int x = Clamp(anchor.Left, PopupGap, ClientSize.Width - width - PopupGap);
            int y = anchor.Top - height - PopupGap;
            if (y < PopupGap) y = anchor.Bottom + PopupGap;
            y = Clamp(y, PopupGap, ClientSize.Height - height - PopupGap);
            using (var fill = new SolidBrush(Background))
                DrawCard(g, fill, border, new Rectangle(x, y, width, height));
            string preview = session == null || String.IsNullOrWhiteSpace(session.Preview) ? "지시문 정보 없음" : session.Preview;
            DrawText(g, preview, titleFont, Ink, new Rectangle(x + 16, y + 8, width - 32, 26));
            string elapsed = "시작 시각 미확인";
            if (session != null && session.StartedAt > 0)
            {
                long seconds = Math.Max(0, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - session.StartedAt) / 1000;
                elapsed = seconds >= 3600 ? String.Format("{0}시간 {1}분 {2}초", seconds / 3600, seconds / 60 % 60, seconds % 60)
                    : seconds >= 60 ? String.Format("{0}분 {1}초", seconds / 60, seconds % 60) : seconds + "초";
                elapsed = "경과 " + elapsed;
            }
            DrawText(g, elapsed, caption, Coral, new Rectangle(x + 16, y + 36, width - 32, 22));
        }

        void DrawUsage(Graphics g, UsageGauge gauge, int left, int span, Color color)
        {
            int y = GaugeTop;
            var value = gauge.Value;
            string name = gauge.Name;
            if (value != null && value.Minutes > 0)
                name += value.Minutes % 60 == 0 ? " · " + value.Minutes / 60 + "시간" : " · " + value.Minutes + "분";
            string label = value == null ? (gauge.Loading ? "조회 중…" : "조회 불가")
                : String.Format("{0:0.##}% 사용", value.Used);
            int labelWidth = Math.Min(span, TextRenderer.MeasureText(label, caption).Width);
            DrawText(g, name, caption, Ink, new Rectangle(left, y, span - labelWidth, 18));
            DrawText(g, label, caption, Ink, new Rectangle(left + span - labelWidth, y, labelWidth, 18), true);
            using (var track = new SolidBrush(Border)) g.FillRectangle(track, left, y + 21, span, 4);
            if (value != null)
                using (var fill = new SolidBrush(color))
                    g.FillRectangle(fill, left, y + 21, (int)Math.Round(span * value.Used.Value / 100), 4);
            string detail = "";
            if (value != null)
            {
                detail = value.ResetAt.HasValue
                    ? "초기화 " + DateTimeOffset.FromUnixTimeSeconds(value.ResetAt.Value).LocalDateTime.ToString("MM/dd HH:mm", CultureInfo.InvariantCulture)
                    : "초기화 시각 미확인";
                if (value.Stale || gauge.Failed) detail = "마지막 확인값" + (detail.Length > 0 ? " · " + detail : "");
            }
            if (gauge.Failed && value == null) detail = "로그인 및 연결 상태를 확인하세요";
            DrawText(g, detail, caption, Muted, new Rectangle(left, y + 28, span, 19));
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && !IsDisposed)
            {
                refresh.Dispose();
                animate.Dispose();
                tray.Visible = false;
                tray.Dispose();
                menu.Dispose();
                titleFont.Dispose();
                caption.Dispose();
                number.Dispose();
                awake.Dispose();
                eyesClosed.Dispose();
                awakeIcon.Dispose();
                raisedIcon.Dispose();
                blinkIcon.Dispose();
                asleepIcon.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
