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
        int WorkerPitch { get { return character == claudeCharacter ? 46 : 58; } }
        int WorkerLineHeight { get { return character == claudeCharacter ? 34 : 56; } }
        int workersPerLine = 5;
        const int MarginSize = 24;
        const int PopupGap = 8;
        // Claude palette from getdesign.md/design-md/claude/preview.
        int CornerRadius { get { return mini ? 4 : 6; } }
        const int MenuRadius = 10;
        const int T1Red = 0xe2012d;
        readonly ToolStripMenuItem exitItem = new ToolStripMenuItem("모니터 종료");
        readonly ToolStripMenuItem themeMenu = new ToolStripMenuItem("테마");
        string ThemePath { get { return Path.Combine(directory, "theme.txt"); } }
        string theme = "light";
        Color Background, Card, Border, Ink, Muted, Coral, Teal;

        static Color Rgb(int value)
        {
            return Color.FromArgb(255, (value >> 16) & 255, (value >> 8) & 255, value & 255);
        }

        void SetPalette(int background, int card, int border, int ink, int muted, int claudeAccent, int codexAccent)
        {
            Background = Rgb(background);
            Card = Rgb(card);
            Border = Rgb(border);
            Ink = Rgb(ink);
            Muted = Rgb(muted);
            Coral = Rgb(claudeAccent);
            Teal = Rgb(codexAccent);
        }

        static readonly DataContractJsonSerializer Serializer = new DataContractJsonSerializer(typeof(Activity));

        readonly string directory;
        readonly Timer refresh = new Timer { Interval = 500 };
        readonly Timer taskbarWatch = new Timer { Interval = 250 };
        FileSystemWatcher activityWatcher;
        int activityDirty = 1;
        DateTime nextScan;
        long countdownKey = -1;
        readonly Dictionary<string, int> miniWidths = new Dictionary<string, int>();
        readonly Timer animate = new Timer { Interval = 115 };
        readonly NotifyIcon tray = new NotifyIcon();
        readonly ContextMenuStrip menu = new ContextMenuStrip();
        // The Windows OTF installation is not always visible to GDI+. Load
        // static TTFs for this process without installing system-wide fonts.
        static readonly System.Drawing.Text.PrivateFontCollection Fonts = new System.Drawing.Text.PrivateFontCollection();
        static readonly FontFamily Typeface = LoadTypeface();

        static FontFamily LoadTypeface()
        {
            var folder = Path.Combine(Path.GetDirectoryName(typeof(ActivityWindow).Assembly.Location), "fonts");
            var regular = Path.Combine(folder, "Pretendard-Regular.ttf");
            var bold = Path.Combine(folder, "Pretendard-Bold.ttf");
            if (!File.Exists(regular) || !File.Exists(bold))
                return SystemFonts.MessageBoxFont.FontFamily;
            Fonts.AddFontFile(regular);
            Fonts.AddFontFile(bold);
            return Fonts.Families[0];
        }

        readonly Font titleFont = new Font(Typeface, 10.5f, FontStyle.Bold);
        readonly Font caption = new Font(Typeface, 9);
        readonly Font number = new Font(Typeface, 10, FontStyle.Bold);
        readonly Character claudeCharacter = new Character(Rgb(0xd87656));
        readonly Character t1Character = new Character(Rgb(T1Red), Style.Wing);
        readonly Character mintyCharacter = new Character(Rgb(0x3ecf8e), Style.Minty);
        Character character;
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
            [DataMember(Name = "weekly")] public Usage Weekly { get; set; }
            [DataMember(Name = "stale")] public bool Stale { get; set; }
        }

        sealed class UsageGauge
        {
            public readonly string Name;
            public Usage Value;
            public DateTime LastAttempt;
            public bool Loading;
            public int Failures;
            public bool Failed { get { return Failures > 0; } }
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
                        if (window.miniItem.Checked) window.ShowMini();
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
            ClientSize = new Size(PopupWidth, 220);
            StartPosition = FormStartPosition.Manual;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            KeyPreview = true;
            DoubleBuffered = true;
            ResizeRedraw = true;
            AutoScroll = true;

            // Only theme choices stay open. Esc, outside clicks and other commands still dismiss.
            themeMenu.DropDown.Closing += (sender, args) =>
            {
                if (args.CloseReason == ToolStripDropDownCloseReason.ItemClicked) args.Cancel = true;
            };
            AddTheme("system", "시스템 설정");
            AddTheme("light", "Claude 밝게");
            AddTheme("dark", "Claude 어둡게");
            AddTheme("t1", "T1");
            AddTheme("supabase", "Minty"); // Keep existing saved selections.
            menu.Items.Add(themeMenu);
            miniItem.Click += (sender, args) => ToggleMini();
            menu.Items.Add(miniItem);
            menu.Items.Add("작업 관리 및 이력", null, (sender, args) => OpenJobs());
            menu.Items.Add(new ToolStripSeparator());
            ContextMenuStrip = menu;
            try { ApplyTheme(File.Exists(ThemePath) ? File.ReadAllText(ThemePath).Trim() : "light"); }
            catch (IOException) { ApplyTheme("light"); }
            catch (UnauthorizedAccessException) { ApplyTheme("light"); }
            exitItem.Click += (sender, args) => Application.ExitThread();
            menu.Items.Add(exitItem);
            if (!SystemInformation.HighContrast)
            {
                StyleMenu(menu, 210);
                StyleMenu((ToolStripDropDownMenu)themeMenu.DropDown, 146);
            }
            tray.ContextMenuStrip = menu;
            tray.Text = "Claude 작업 현황 · 휴식 중";
            tray.MouseClick += (sender, args) =>
            {
                if (args.Button == MouseButtons.Left) OpenPopup();
            };
            tray.Visible = true;
            LoadMini();
            Deactivate += (sender, args) => { if (!menu.Visible) CollapsePopup(); };
            VisibleChanged += (sender, args) => UpdateAnimation();
            taskbarWatch.Tick += (sender, args) => KeepAboveTaskbar();
            FormClosed += (sender, args) => Application.ExitThread();
            refresh.Tick += (sender, args) => RefreshActivity();
            animate.Tick += (sender, args) =>
            {
                frame = (frame + 1) % 120;
                if (running > 0) UpdateTrayIcon();
                if (Visible && !mini) Invalidate();
                else if (Visible && running > 0 && character != claudeCharacter && (frame % 6 == 0 || frame % 12 == 11))
                    Invalidate(new Rectangle(4, 0, 28, MiniHeight));
            };
            StartWatching();
            refresh.Start();
        }

        // Keep the native menu's input, accessibility and tray positioning.
        void StyleMenu(ToolStripDropDownMenu list, int width)
        {
            list.ShowImageMargin = list.ShowCheckMargin = false;
            list.Font = caption;
            foreach (ToolStripItem item in list.Items)
                width = Math.Max(width, TextRenderer.MeasureText(item.Text, caption).Width + 86);
            list.MinimumSize = new Size(width + 12, 0);
            var renderer = new TrayRenderer(this);
            list.Renderer = renderer;
            foreach (ToolStripItem item in list.Items)
            {
                item.Margin = new Padding(6, item == list.Items[0] ? 4 : 0,
                    6, item == list.Items[list.Items.Count - 1] ? 4 : 0);
                item.AutoSize = false;
                item.Size = new Size(width, item is ToolStripSeparator ? 11 : Math.Max(36, caption.Height + 14));
            }
            list.HandleCreated += (sender, args) => renderer.ApplyCorners(list);
            list.Opening += (sender, args) => renderer.ApplyCorners(list);
            list.SizeChanged += (sender, args) => renderer.ResizeCorners(list);
        }

        // A Win32 region is a binary mask. On Windows 11 let the compositor
        // blend the outer edge with the desktop and draw the border just once.
        const int DwmCornerPreference = 33, DwmBorderColor = 34;
        const int DwmRound = 2, DwmRoundSmall = 3;

        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

        static bool UseNativeCorners(Control control, Color border, bool small = false)
        {
            if (!control.IsHandleCreated) return false;
            int preference = small ? DwmRoundSmall : DwmRound;
            if (DwmSetWindowAttribute(control.Handle, DwmCornerPreference, ref preference, sizeof(int)) != 0)
                return false;
            int color = ColorTranslator.ToWin32(border);
            if (DwmSetWindowAttribute(control.Handle, DwmBorderColor, ref color, sizeof(int)) != 0)
                return false;
            if (control.Region != null) control.Region = null;
            return true;
        }

        static void ClipCorners(Control control, int radius)
        {
            if (control.Width < radius * 2 || control.Height < radius * 2) return;
            using (var outline = RoundedPath(new Rectangle(Point.Empty, control.Size), radius))
                control.Region = new Region(outline);
        }

        sealed class TrayRenderer : ToolStripRenderer
        {
            readonly ActivityWindow owner;
            bool nativeCorners;

            public void ApplyCorners(ToolStripDropDownMenu list)
            {
                nativeCorners = UseNativeCorners(list, owner.Border);
                ResizeCorners(list);
            }

            public void ResizeCorners(ToolStripDropDownMenu list)
            {
                if (list.IsHandleCreated && !nativeCorners) ClipCorners(list, MenuRadius);
            }

            public TrayRenderer(ActivityWindow window) { owner = window; }

            protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
            {
                e.Graphics.Clear(owner.Background);
            }

            protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
            {
                if (nativeCorners) return;
                var r = e.ToolStrip.ClientRectangle;
                r.Width--;
                r.Height--;
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                using (var p = RoundedPath(r, MenuRadius))
                using (var pen = new Pen(owner.Border)) e.Graphics.DrawPath(pen, p);
            }

            protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
            {
                int y = e.Item.Height / 2;
                using (var pen = new Pen(owner.Border)) e.Graphics.DrawLine(pen, 6, y, e.Item.Width - 6, y);
            }

            protected override void OnRenderArrow(ToolStripArrowRenderEventArgs e) {}
            protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e) {}

            protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
            {
                var item = (ToolStripMenuItem)e.Item;
                var g = e.Graphics;
                int w = item.Width, h = item.Height, y = h / 2;
                bool exit = item == owner.exitItem;
                Color ink = exit && !item.Selected ? owner.Muted : owner.Ink;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                if (item.Selected)
                {
                    using (var path = RoundedPath(new Rectangle(0, 0, w - 1, h - 1), 4))
                    using (var fill = new SolidBrush(Color.FromArgb(25, owner.Ink))) g.FillPath(fill, path);
                }
                int left = item.Tag == null ? 36 : 44;
                if ((string)item.Tag == "system")
                {
                    var sample = new Rectangle(10, y - 7, 24, 14);
                    using (var path = RoundedPath(sample, 3))
                    using (var fill = new LinearGradientBrush(sample, Color.White, Color.Black, 25f))
                    using (var edge = new Pen(Color.FromArgb(95, owner.Muted)))
                    {
                        fill.InterpolationColors = new ColorBlend {
                            Colors = new Color[] {Color.White, Color.White, Color.Black, Color.Black},
                            Positions = new float[] {0, 0.53f, 0.54f, 1}
                        };
                        g.FillPath(fill, path);
                        g.DrawPath(edge, path);
                    }
                }
                else if (item.Tag != null)
                    owner.CharacterFor((string)item.Tag).DrawSmall(g, Pose.Active, 22, y, true);
                DrawText(g, item.Text, e.TextFont, ink, new Rectangle(left, 0, w - left - 30, h));
                using (var pen = new Pen(ink, 1.5f))
                {
                    pen.StartCap = pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    if (item == owner.themeMenu)
                    {
                        // Palette and current theme.
                        using (var path = new GraphicsPath())
                        {
                            path.AddArc(11, y - 7, 14, 14, 90, 280);
                            path.AddBezier(25, y + 1, 24, y + 4, 17, y, 19, y + 5);
                            path.AddBezier(19, y + 5, 20, y + 6, 19, y + 7, 18, y + 7);
                            g.DrawPath(pen, path);
                        }
                        using (var dot = new SolidBrush(ink))
                        {
                            g.FillEllipse(dot, 14, y - 2, 2, 2);
                            g.FillEllipse(dot, 17, y - 5, 2, 2);
                            g.FillEllipse(dot, 20, y - 3, 2, 2);
                        }
                        foreach (ToolStripMenuItem option in owner.themeMenu.DropDownItems)
                            if (option.Checked) DrawText(g, option.Text, e.TextFont, owner.Muted,
                                new Rectangle(72, 0, w - 100, h), true);
                        pen.Color = owner.Muted;
                        g.DrawLines(pen, new Point[] {new Point(w-17,y-4),new Point(w-13,y),new Point(w-17,y+4)});
                    }
                    else if (item == owner.miniItem)
                    {
                        using (var path = RoundedPath(new Rectangle(11, y - 5, 15, 10), 2)) g.DrawPath(pen, path);
                        g.DrawLine(pen, 14, y, 19, y);
                        g.DrawLine(pen, 22, y, 23, y);
                    }
                    else if (exit)
                    {
                        g.DrawArc(pen, 12, y - 6, 12, 12, -54, 288);
                        g.DrawLine(pen, 18, y - 7, 18, y);
                    }
                    if (item.Checked)
                    {
                        pen.Color = owner.theme == "t1" ? Rgb(T1Red) :
                            owner.BackColor.GetBrightness() > 0.5f ? Rgb(0x317768) : owner.Teal;
                        pen.Width = 2;
                        g.DrawLines(pen, new Point[] {new Point(w-23,y),new Point(w-19,y+4),new Point(w-11,y-4)});
                    }
                }
            }
        }

        static void SaveSetting(string file, string value)
        {
            string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(temp, value);
                if (File.Exists(file)) File.Replace(temp, file, null);
                else File.Move(temp, file);
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
        }

        void AddTheme(string key, string label)
        {
            var item = new ToolStripMenuItem(label) { Tag = key };
            item.Click += (sender, args) =>
            {
                try
                {
                    Directory.CreateDirectory(directory);
                    SaveSetting(ThemePath, key);
                }
                catch (IOException error)
                {
                    MessageBox.Show("테마 설정을 저장하지 못했습니다.\n" + error.Message, Text);
                    return;
                }
                catch (UnauthorizedAccessException error)
                {
                    MessageBox.Show(error.Message, Text);
                    return;
                }
                ApplyTheme(key);
                foreach (ToolStripDropDownMenu list in new ToolStripDropDownMenu[] { menu, (ToolStripDropDownMenu)themeMenu.DropDown })
                {
                    if (!list.Visible) continue;
                    var renderer = list.Renderer as TrayRenderer;
                    if (renderer != null) renderer.ApplyCorners(list);
                    list.Invalidate();
                }
                if (Visible && !mini) PlacePopup();
            };
            themeMenu.DropDownItems.Add(item);
        }

        void ApplyTheme(string key)
        {
            if (key == "linear") key = "t1"; // Upgrade the retired palette.
            theme = key == "system" || key == "dark" || key == "t1" || key == "supabase" ? key : "light";
            bool dark = theme == "dark";
            if (theme == "system")
            {
                try
                {
                    var value = Microsoft.Win32.Registry.GetValue(
                        @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                        "AppsUseLightTheme", 1);
                    dark = Object.Equals(value, 0);
                }
                catch (System.Security.SecurityException) { dark = SystemColors.Window.GetBrightness() < 0.5f; }
                catch (UnauthorizedAccessException) { dark = SystemColors.Window.GetBrightness() < 0.5f; }
            }
            if (theme == "t1")
                SetPalette(0xffffff, 0xf7f7f8, 0xdedfe3, 0x111114, 0x595960, T1Red, 0x17171b);
            else if (theme == "supabase")
                SetPalette(0x171717, 0x1c1c1c, 0x393939, 0xfafafa, 0xdfdfdf, 0xad8cfb, 0x3ecf8e);
            else if (dark)
                SetPalette(0x212120, 0x2e2d2b, 0x4e4c48, 0xfaf7f0, 0xc2beb6, 0xf9a081, 0x79d5bf);
            else
                SetPalette(0xfaf9f5, 0xf5f0e8, 0xe6dfd8, 0x141413, 0x6c6a64, 0xa9583e, 0x5db8a6);
            foreach (ToolStripMenuItem item in themeMenu.DropDownItems)
            {
                item.Checked = (string)item.Tag == theme;
                if (item.Checked) themeMenu.AccessibleDescription = item.Text;
            }
            character = CharacterFor(theme);
            UpdateTrayIcon();
            BackColor = Background;
            ForeColor = Ink;
            if (IsHandleCreated) ApplyCorners();
            Invalidate();
        }

        bool nativeCorners;

        void ApplyCorners()
        {
            nativeCorners = UseNativeCorners(this, Border, mini);
            if (!nativeCorners) ClipCorners(this, CornerRadius);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyCorners();
        }

        protected override void OnSizeChanged(EventArgs e)
        {
            base.OnSizeChanged(e);
            if (IsHandleCreated && !nativeCorners) ClipCorners(this, CornerRadius);
        }

        const int MiniWidth = 394, MiniHeight = 28;
        const int CodexX = 122, MarkSize = 13, GaugeGap = 9;
        int claudeX = 249;
        readonly ToolStripMenuItem miniItem = new ToolStripMenuItem("가로형 미니바");
        readonly ToolTip miniTip = new ToolTip();
        string MiniPath { get { return Path.Combine(directory, "mini-bar.txt"); } }
        bool mini, pinned = true, dragging;
        Point? miniLocation, dragOrigin;
        Point dragStart;
        protected override bool ShowWithoutActivation { get { return mini; } }

        void LoadMini()
        {
            try
            {
                if (!File.Exists(MiniPath)) return;
                string[] fields = File.ReadAllText(MiniPath).Trim().Split(',');
                int x, y;
                if (fields.Length != 4 || !Int32.TryParse(fields[2], out x) || !Int32.TryParse(fields[3], out y)) return;
                // The legacy pin flag is ignored. Every new session starts on top.
                miniLocation = new Point(x, y);
                miniItem.Checked = fields[0] == "1";
            }
            catch (IOException) { tray.ShowBalloonTip(3000, Text, "미니바 설정을 읽을 수 없습니다.", ToolTipIcon.Warning); }
            catch (UnauthorizedAccessException) { tray.ShowBalloonTip(3000, Text, "미니바 설정을 읽을 권한이 없습니다.", ToolTipIcon.Warning); }
        }

        void SaveMini()
        {
            var point = miniLocation ?? Location;
            try
            {
                Directory.CreateDirectory(directory);
                SaveSetting(MiniPath, String.Format("{0},{1},{2},{3}", miniItem.Checked ? 1 : 0, 1, point.X, point.Y));
            }
            catch (IOException) { tray.ShowBalloonTip(3000, Text, "미니바 설정을 저장하지 못했습니다.", ToolTipIcon.Warning); }
            catch (UnauthorizedAccessException) { tray.ShowBalloonTip(3000, Text, "미니바 설정을 저장할 권한이 없습니다.", ToolTipIcon.Warning); }
        }

        void ToggleMini()
        {
            miniItem.Checked = !miniItem.Checked;
            pinned = true;
            if (miniItem.Checked) ShowMini();
            else
            {
                mini = false;
                Hide();
                TopMost = true;
                miniTip.SetToolTip(this, null);
            }
            SaveMini();
        }

        [DllImport("user32.dll")]
        static extern IntPtr WindowFromPoint(Point point);
        [DllImport("user32.dll")]
        static extern IntPtr GetAncestor(IntPtr window, uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int GetClassName(IntPtr window, StringBuilder name, int length);
        [DllImport("user32.dll")]
        static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);

        void KeepAboveTaskbar()
        {
            if (!mini || !Visible || !pinned || dragOrigin.HasValue || menu.Visible) return;
            var hit = WindowFromPoint(new Point(Left + Width / 2, Top + Height / 2));
            if (hit == Handle || hit == IntPtr.Zero) return;
            var name = new StringBuilder(64);
            GetClassName(GetAncestor(hit, 2 /* GA_ROOT */), name, name.Capacity);
            // Only raise above Explorer's taskbar, without taking keyboard focus.
            if (name.ToString() == "Shell_TrayWnd" || name.ToString() == "Shell_SecondaryTrayWnd")
                SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0, 0x13 /* NOSIZE | NOMOVE | NOACTIVATE */);
        }

        static Point FitMini(Point point, Screen screen)
        {
            var area = screen.WorkingArea;
            int barHeight = screen.Bounds.Bottom - area.Bottom;
            if (barHeight >= MiniHeight && point.Y + MiniHeight / 2 >= area.Bottom)
                return new Point(Clamp(point.X, area.Left, area.Right - MiniWidth),
                    area.Bottom + (barHeight - MiniHeight) / 2);
            return new Point(Clamp(point.X, area.Left, area.Right - MiniWidth),
                             Clamp(point.Y, area.Top, area.Bottom - MiniHeight));
        }

        void ShowMini()
        {
            mini = true;
            if (theme == "system") ApplyTheme(theme);
            else if (IsHandleCreated) ApplyCorners();
            AutoScrollMinSize = Size.Empty;
            AutoScroll = false;
            TopMost = pinned;
            var screen = Screen.FromPoint(miniLocation ?? Cursor.Position);
            var area = screen.WorkingArea;
            var start = new Point(area.Right - MiniWidth - PopupGap, area.Bottom - MiniHeight - PopupGap);
            miniLocation = FitMini(miniLocation ?? start, screen);
            if (!IsHandleCreated) CreateHandle(); // Avoid the standard window minimum height on first show.
            Bounds = new Rectangle(miniLocation.Value, new Size(MiniWidth, MiniHeight));
            Show();
            taskbarWatch.Enabled = pinned && Top >= screen.WorkingArea.Bottom;
            KeepAboveTaskbar();
            RefreshUsage(codex);
            RefreshUsage(claude);
            Invalidate();
        }

        void CollapsePopup()
        {
            if (mini || Disposing || IsDisposed) return;
            if (miniItem.Checked) ShowMini();
            else Hide();
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (!mini || e.Button != MouseButtons.Left) return;
            dragOrigin = Cursor.Position;
            dragStart = Location;
            dragging = false;
            Capture = true;
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (e.Button != MouseButtons.Left || !mini || !dragOrigin.HasValue) return;
            dragOrigin = null;
            Capture = false;
            if (dragging)
            {
                dragging = false;
                Cursor = Cursors.Hand;
                miniLocation = Location;
                taskbarWatch.Enabled = pinned && Top >= Screen.FromRectangle(Bounds).WorkingArea.Bottom;
                SaveMini();
            }
            else if (ModifierKeys == Keys.Shift)
            {
                pinned = !pinned;
                TopMost = pinned;
                taskbarWatch.Enabled = pinned && Top >= Screen.FromRectangle(Bounds).WorkingArea.Bottom;
                miniTip.SetToolTip(this, null);
                Invalidate();
            }
            else OpenPopup();
        }

        // Alpha masks of the two service marks from the supplied 24 px reference.
        const string CodexMark = "AAAAAAAAAB6T7c+xdwAAAAAAAAAAAAAAAAAAAAAAk+3Pd3eT7c88d5NaHgAAAAAAAAAAAACT7TwAAAAAk+3tz+3tz3cAAAAAAAAAAADtPAAAAB7P7ZM8AAAed+2TAAAAAAAAAJPtAAAek+3PPAAAAAAAAFrtWgAAAAA8z+2TAADtz3cAAAB3z3cAAACxzwAAADztz7GTADztWgAAPM/tz+3PdwB3zwAAHu2xALGTADztPB6T7c88AB537c937R4Ak+0AALGTADztk+3Pz893AAAAHs/t7QAAz5MAALGTADzt7XcAHnftz3cAAB537XcA7XcAALGTADztPAAAAAA87e3PPAAAd888sbEAALHPHjztPAAAAAA87VrPz3cAAM+xd88AAFrPz7HtPAAAAAA87TwesbEAALHPHu2TAAAed+3tWgAAAABa7TwAk7EAAFrtAFrtsR4AAB6x7bEeHrHt7TwAk7EAAM+xAADt7c93AAAAWs/P7c937TwAk7EAHu13AB7tWnftz3cAd+3PdwA87TwAk7Eez+0AAB7tdwAese3t7XcAAABa7TwAk8/t7TwAAACxzwAAAFqTHgAAHnftzwAAk+13HgAAAAAe7XcAAAAAAAB37c93AAAAz1oAAAAAAAAAd+3PWh4ed8/tdwAAAAB37R4AAAAAAAAAADzP7e3t7e2TAAAAAHftPAAAAAAAAAAAAAAAHlo8Hnftz5Ox7c9aAAAAAAAAAAAAAAAAAAAAAAA8k7GTdwAAAAAAAAAA";
        const string ClaudeMark = "AAAAAAAA/98gAAAAAECAAAAAAAAAAAAAAAAAAACA//+fAAAAAP/fIAAAAAAAAAAAAAAAAAAg///fAAAAIP//AAAAAEAAAAAAAAAAAAAAgP//YAAAQP+fAAAAv/+fAAAAAABgYAAAIN//3wAAYP+fAAC///+fAAAAAAD//78AAGD//2AAYP9gAL////9AAAAAAACf///fICC//98An/8gQP///0AAAAAAAAAggP//34BA//9gn/9A////gAAAAAAAAAAAACDf//+/v//fv9////+/AAAAAAAAAAAAAAAggP////////////8gAAAgQIBgAAAAAAAAACDf/////////7+Av/////+fv9+/n5+fgGBgv////////////9+/gEAAYJ+fv7+/39/f/////////4CAIAAAAAAAAAAAAAAAAAAgv////////////9/f378gAAAAAAAAIID//7//////32BggL/////fAAAAAACA//+/YP+//////9+AAAAgQGAgAAAAIN//34Ag/99g/4D//5/fgAAAAAAAAABA//+/AAC//0CA/yC//5+A/4AAAAAAAAAgn0AAAJ//gACf3wBA/99AgP+AAAAAAAAAAAAAQP+/AADfvwAAn//fACDfYAAAAAAAAABA/98AAAD/nwAAIN//YAAgAAAAAAAAAACf3wAAAGD/nwAAACD/nwAAAAAAAAAAAAAgAAAAAID/gAAAAAAgAAAAAAAAAAAAAAAAAAAAAEDfQAAAAAAAAAAAAAAA";
        readonly Bitmap codexLight = MakeMark(CodexMark, Color.White);
        readonly Bitmap codexDark = MakeMark(CodexMark, Rgb(0x191919));
        readonly Bitmap claudeMark = MakeMark(ClaudeMark, Rgb(0xd97757));
        readonly Font miniFont = new Font(Typeface, 11, FontStyle.Regular, GraphicsUnit.Pixel);


        static Bitmap MakeMark(string mask, Color color)
        {
            var alpha = Convert.FromBase64String(mask);
            var bitmap = new Bitmap(24, 24);
            for (int i = 0; i < alpha.Length; i++)
                bitmap.SetPixel(i % 24, i / 24, Color.FromArgb(alpha[i], color));
            return bitmap;
        }

        static string Countdown(long? resetAt, long now)
        {
            if (!resetAt.HasValue) return "";
            long minutes = (resetAt.Value - now + 59) / 60;
            if (minutes <= 0) return " 갱신 중";
            if (minutes >= 1440)
                return " " + minutes / 1440 + "d" + (minutes / 60 % 24 == 0 ? "" : " " + minutes / 60 % 24 + "h");
            if (minutes < 60) return " " + minutes + "m";
            return " " + minutes / 60 + "h" + (minutes % 60 == 0 ? "" : " " + minutes % 60 + "m");
        }

        static string MiniLabel(Usage value, UsageGauge gauge, long now)
        {
            if (value == null || !value.Used.HasValue) return gauge.Loading ? "…" : "—";
            return (gauge.Failed || value.Stale || (gauge.Value != null && gauge.Value.Stale) ? "~" : "") +
                (100 - value.Used.Value).ToString("0") + "%" + Countdown(value.ResetAt, now);
        }

        int MiniTextWidth(Graphics g, string text, Font font)
        {
            string key = g.DpiX + "/" + font.Size + "/" + text;
            int pixels;
            if (miniWidths.TryGetValue(key, out pixels)) return pixels;
            if (miniWidths.Count >= 128) miniWidths.Clear();
            return miniWidths[key] = TextRenderer.MeasureText(g, text, font, new Size(Int32.MaxValue, MiniHeight),
                TextFormatFlags.SingleLine | TextFormatFlags.NoPadding).Width;
        }

        static string UsageText(UsageGauge gauge, long now, int compact)
        {
            var value = gauge.Value;
            string first = MiniLabel(value, gauge, now);
            string second = value != null && value.Weekly != null ? MiniLabel(value.Weekly, gauge, now) : null;
            if (compact == 2)
            {
                first = ShortTime(first);
                if (second != null) second = ShortTime(second);
            }
            // Preserve the spaces between percentage, days, hours and minutes.
            return second == null ? first : first + (compact == 1 ? "·" : " · ") + second;
        }

        static string ShortTime(string label)
        {
            int unit = label.IndexOfAny(new[] { 'd', 'h' });
            return unit < 0 ? label : label.Substring(0, unit + 1);
        }

        void DrawGauges(Graphics g)
        {
            const int available = MiniWidth - CodexX - 6 - GaugeGap;
            const int minSpan = MarkSize + 3 + 9 + 3 + 2;
            long now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            for (int compact = 0; compact <= 2; compact++)
            {
                string left = UsageText(codex, now, compact);
                string right = UsageText(claude, now, compact);
                int leftWidth = MiniTextWidth(g, left, miniFont), rightWidth = MiniTextWidth(g, right, miniFont);
                int free = available - leftWidth - rightWidth;
                if (free < 2 * minSpan && compact < 2) continue;
                int leftSpan = leftWidth + free / 2;
                claudeX = CodexX + leftSpan + GaugeGap;
                DrawMiniUsage(g, codex, CodexX, Background.GetBrightness() < 0.5f ? codexLight : codexDark,
                    left, leftSpan, leftWidth, miniFont);
                DrawMiniUsage(g, claude, claudeX, claudeMark, right, available - leftSpan, rightWidth, miniFont);
                break;
            }
        }

        void DrawMiniUsage(Graphics g, UsageGauge gauge, int x, Bitmap mark, string label, int span, int textWidth, Font font)
        {
            var value = gauge.Value;
            const int icon = MarkSize, gap = 3;
            int barWidth = Clamp(span - icon - 2 * gap - textWidth - 2, 6, 44);
            bool dark = Background.GetBrightness() < 0.5f;
            bool stale = value != null && (value.Stale || gauge.Failed);
            g.DrawImage(mark, x, (MiniHeight - icon) / 2, icon, icon);
            var bar = new Rectangle(x + icon + gap, (MiniHeight - 6) / 2, barWidth, 6);
            using (var path = RoundedPath(bar, 3))
            using (var brush = new SolidBrush(dark ? Rgb(0x383838) : Rgb(0xe4e4e4)))
                g.FillPath(brush, path);
            if (value != null && value.Used < 100)
            {
                bar.Width = Math.Max(1, (int)Math.Round(barWidth * (100 - value.Used.Value) / 100));
                using (var brush = new SolidBrush(dark ? Rgb(0x858585) : Rgb(0x858589)))
                {
                    if (bar.Width < 2) g.FillRectangle(brush, bar);
                    else using (var path = RoundedPath(bar, Math.Min(3, bar.Width / 2))) g.FillPath(brush, path);
                }
            }
            int offset = icon + 2 * gap + barWidth;
            DrawText(g, label, font, stale ? Muted : Ink, new Rectangle(x + offset, 0, span - offset + 2, MiniHeight));
        }

        void DrawMiniCount(Graphics g, int x, string title, int count, Color color)
        {
            DrawText(g, title, caption, color, new Rectangle(x, 0, 26, MiniHeight));
            int offset = count < 10 ? 27 : count < 100 ? 25 : 23;
            DrawText(g, count > 99 ? "99+" : count.ToString(), caption, color,
                new Rectangle(x + offset, 0, 42 - offset, MiniHeight));
        }

        void DrawMini(Graphics g)
        {
            var pose = character == claudeCharacter ? (running == 0 ? Pose.Idle : Pose.Active) : CurrentPose();
            character.DrawSmall(g, pose, 18, MiniHeight / 2, false);
            DrawMiniCount(g, 32, "실행", running, Ink);
            DrawMiniCount(g, 74, "대기", queued, Muted);
            using (var divider = new Pen(Border)) g.DrawLine(divider, 115, 6, 115, MiniHeight - 6);
            if (g.ClipBounds.Right > CodexX) DrawGauges(g);
        }

        void OpenPopup()
        {
            mini = false;
            miniTip.SetToolTip(this, null);
            Cursor = Cursors.Default;
            TopMost = true;
            AutoScroll = true;
            if (theme == "system") ApplyTheme(theme);
            else if (IsHandleCreated) ApplyCorners();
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
            var now = DateTime.UtcNow;
            var elapsed = now - gauge.LastAttempt;
            int minutes = gauge.Failed ? 1 << Math.Min(gauge.Failures, 3)
                : mini && running + queued == 0 ? 5 : 1;
            // Do not keep an expired countdown for the rest of an idle interval.
            if (!gauge.Failed && gauge.Value != null && Expired(gauge.Value, DateTimeOffset.UtcNow.ToUnixTimeSeconds()))
                minutes = 1;
            if (gauge.Loading || (elapsed >= TimeSpan.Zero && elapsed < TimeSpan.FromMinutes(minutes))) return;
            gauge.Loading = true;
            gauge.LastAttempt = DateTime.UtcNow;
            try
            {
                gauge.Value = await Task.Run(() => ReadUsage(gauge == codex));
                gauge.Failures = 0;
            }
            catch (Exception) { gauge.Failures++; }
            finally
            {
                gauge.Loading = false;
                if (!IsDisposed && !Disposing && Visible) Invalidate();
            }
        }

        static bool Expired(Usage value, long now)
        {
            return value.ResetAt <= now || (value.Weekly != null && value.Weekly.ResetAt <= now);
        }

        // Bound the lifetime of both the Node reader and the CLI it launches.
        [DllImport("kernel32.dll")]
        static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll")]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll")]
        static extern bool TerminateJobObject(IntPtr job, uint exitCode);
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);

        static string RunReader(Process process)
        {
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            try
            {
                bool assigned = job != IntPtr.Zero && AssignProcessToJobObject(job, process.Handle);
                var output = process.StandardOutput.ReadToEndAsync();
                process.BeginErrorReadLine();
                try
                {
                    if (!process.WaitForExit(55000) || !output.Wait(2000))
                    {
                        if (!assigned && !process.HasExited)
                        {
                            using (var stop = Process.Start(new ProcessStartInfo(
                                Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/T /F /PID " + process.Id)
                                { UseShellExecute = false, CreateNoWindow = true })) stop.WaitForExit(3000);
                        }
                        throw new TimeoutException();
                    }
                    if (process.ExitCode != 0) throw new InvalidDataException();
                    return output.Result;
                }
                finally
                {
                    if (assigned) TerminateJobObject(job, 1);
                    if (!process.HasExited) process.Kill();
                }
            }
            finally { if (job != IntPtr.Zero) CloseHandle(job); }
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
                using (var stream = new MemoryStream(Encoding.UTF8.GetBytes(RunReader(process))))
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
            return RowHeight + (character == claudeCharacter ? 0 : 24) + Math.Max(0, row.Running - 1) / workersPerLine * WorkerLineHeight;
        }

        protected override bool ProcessCmdKey(ref Message message, Keys keyData)
        {
            if (keyData != Keys.Escape) return base.ProcessCmdKey(ref message, keyData);
            if (mini) ToggleMini();
            else CollapsePopup();
            return true;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                if (mini) ToggleMini();
                else CollapsePopup();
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

        void StartWatching()
        {
            if (!Directory.Exists(directory)) return;
            var watcher = new FileSystemWatcher(directory, "run-*.json");
            try
            {
                FileSystemEventHandler dirty = (s, e) => System.Threading.Interlocked.Exchange(ref activityDirty, 1);
                watcher.Created += dirty;
                watcher.Changed += dirty;
                watcher.Deleted += dirty;
                watcher.Renamed += (s, e) => dirty(s, e);
                watcher.Error += (s, e) => System.Threading.Interlocked.Exchange(ref activityDirty, 1);
                watcher.EnableRaisingEvents = true;
                activityWatcher = watcher;
            }
            catch (IOException) { watcher.Dispose(); }
            catch (System.ComponentModel.Win32Exception) { watcher.Dispose(); }
            catch (UnauthorizedAccessException) { watcher.Dispose(); }
        }

        static long MinuteKey(Usage value, long now)
        {
            return value == null || !value.ResetAt.HasValue ? 0 : Math.Max(0L, (value.ResetAt.Value - now + 59) / 60);
        }

        // DataContractJsonSerializer populates the fields from local activity records.
#pragma warning disable 0649
        [DataContract]
        sealed class Job
        {
            [DataMember(Name="id")] public string Id;
            [DataMember(Name="preview")] public string Preview;
            [DataMember(Name="runnerPid")] public int Pid;
            [DataMember(Name="childPid")] public int Child;
            [DataMember(Name="lastActivity")] public long Last;
            [DataMember(Name="status")] public string Status;
            [DataMember(Name="category")] public string Category;
            [DataMember(Name="directory")] public string Folder;
            [DataMember(Name="nextRun")] public string Next;
            [DataMember(Name="error")] public string Error;
            [DataMember(Name="mode")] public string Mode;
            [DataMember(Name="retries")] public int Retries;
            [DataMember(Name="url")] public string Url;
            [DataMember(Name="operation")] public string Operation;
            [DataMember(Name="followUpCount")] public int FollowUps;
            [DataMember(Name="warningCount")] public int Warnings;
            [DataMember(Name="warning")] public string Warning;
            [DataMember(Name="cliStatus")] public string CliStatus;
            [DataMember(Name="outcome")] public string Outcome;
            [DataMember(Name="integrated")] public bool? Integrated;
            public bool Active { get { return Status=="running" || Status=="idle" || Status=="retrying" || Status=="stopping"; } }
            public bool CanResume { get {
                return Next == null && (Status=="failed" || Status=="interrupted" || Status=="cancelled" || Status=="partial")
                    && Category!="auth" && Category!="quota" && Category!="rate_limit"
                    && (Mode!="design" || (Url!=null && (Operation=="create" || Operation=="resume")))
                    && !(Status=="interrupted" && Alive(Child)) && Directory.Exists(Folder);
            } }
            public string Label { get {
                if (Next!=null) return "재개됨";
                switch (Status) {
                    case "running": return "실행 중";
                    case "idle": return "무응답 의심";
                    case "retrying": return "재시도 중";
                    case "stopping": return "중단 중";
                    case "cancelled": return "수동 중단";
                    case "interrupted": return "실행기 중단";
                    case "failed": return "실패";
                    case "pending_verification": return "검증 대기";
                    case "verified": return "검증 완료";
                    case "rejected": return "검증 실패";
                    case "blocked": return "차단";
                    case "needs_assessment": return "판정 보류";
                    case "partial": return "일부 완료";
                    case "success": return "완료";
                    default: return Status;
                }
            } }
            public static bool Alive(int pid) {
                if (pid<=0) return false;
                try { using (var p=Process.GetProcessById(pid)) return !p.HasExited; }
                catch (ArgumentException) { return false; }
                catch { return true; }
            }
        }

#pragma warning restore 0649
        Form jobs;
        ListView jobList;
        readonly Dictionary<string,string> seenJobs = new Dictionary<string,string>();
        readonly HashSet<string> busyJobs = new HashSet<string>();
        bool firstScan = true;

        void ScanJobs()
        {
            if (!Directory.Exists(directory)) return;
            var items = new List<Job>();
            var reader = new DataContractJsonSerializer(typeof(Job));
            foreach (string file in Directory.EnumerateFiles(directory, "job-*.json"))
            {
                try {
                    Job job;
                    using (var stream = new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete)) {
                        if (stream.Length>65536) continue;
                        job=(Job)reader.ReadObject(stream);
                    }
                    Guid id;
                    if (job==null || !Guid.TryParseExact(job.Id,"D",out id) || job.Last<1 || job.Last>253402300799999L) continue;
                    if (job.Active && !Job.Alive(job.Pid)) {
                        job.Status="interrupted";
                        job.Error=Job.Alive(job.Child) ? "Claude 프로세스가 아직 실행 중이므로 재개할 수 없습니다." : "실행기가 결과를 저장하기 전에 종료됐습니다.";
                    }
                    if (!job.Active && File.GetLastWriteTimeUtc(file)<DateTime.UtcNow.AddDays(-14)) {
                        File.Delete(file);
                        seenJobs.Remove(job.Id);
                        continue;
                    }
                    string old;
                    seenJobs.TryGetValue(job.Id,out old);
                    if (old!=job.Status && (!firstScan || job.Status=="idle") &&
                        (job.Status=="idle" || job.Status=="failed" || job.Status=="interrupted" || job.Status=="blocked" || job.Status=="needs_assessment"))
                        tray.ShowBalloonTip(5000,"Claude · "+job.Label,job.Preview+" · 작업 관리 및 이력에서 확인하세요.", ToolTipIcon.Warning);
                    seenJobs[job.Id]=job.Status;
                    items.Add(job);
                }
                catch (IOException) {}
                catch (UnauthorizedAccessException) {}
                catch (SerializationException) {}
            }
            firstScan=false;
            if (jobs==null || jobs.IsDisposed) return;
            items.Sort((a,b)=>a.Active==b.Active ? b.Last.CompareTo(a.Last) : a.Active ? -1 : 1);
            string selected=jobList.SelectedItems.Count==0 ? "" : jobList.SelectedItems[0].Name;
            int top=jobList.TopItem==null ? 0 : jobList.TopItem.Index;
            jobList.BeginUpdate();
            jobList.Items.Clear();
            foreach (var job in items) {
                var local=new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc).AddMilliseconds(job.Last).ToLocalTime();
                var row=new ListViewItem(new [] { job.Label,local.ToString("MM-dd HH:mm:ss"),job.Mode,job.Category??"",job.FollowUps+" / "+job.Warnings,job.Preview });
                row.Tag=job;
                row.Name=job.Id;
                if (job.Status=="idle" || job.Status=="failed" || job.Status=="rejected") row.ForeColor=Color.Firebrick;
                jobList.Items.Add(row);
                if (job.Id==selected) row.Selected=true;
            }
            jobList.EndUpdate();
            if (top>0 && top<jobList.Items.Count) jobList.TopItem=jobList.Items[top];
        }

        void OpenJobs()
        {
            if (jobs!=null && !jobs.IsDisposed) { jobs.WindowState=FormWindowState.Normal; jobs.Activate(); return; }
            jobs=new Form {Text="Claude 작업 관리 및 이력 · 최근 14일",StartPosition=FormStartPosition.CenterScreen,
                ClientSize=new Size(890,440),MinimumSize=new Size(650,360),Font=SystemFonts.MessageBoxFont};
            jobList=new ListView {Dock=DockStyle.Fill,View=View.Details,FullRowSelect=true,MultiSelect=false,HideSelection=false};
            jobList.Columns.Add("상태",105);
            jobList.Columns.Add("마지막 활동",136);
            jobList.Columns.Add("유형",100);
            jobList.Columns.Add("오류 분류",115);
            jobList.Columns.Add("후속 / 경고",100);
            jobList.Columns.Add("작업",305);
            var panel=new FlowLayoutPanel {Dock=DockStyle.Bottom,Height=44,Padding=new Padding(6)};
            var stop=new Button {Text="작업 중단",Enabled=false,AutoSize=true};
            var resume=new Button {Text="새 실행으로 재개",Enabled=false,AutoSize=true};
            var details=new TextBox {Dock=DockStyle.Bottom,Height=86,ReadOnly=true,Multiline=true,ScrollBars=ScrollBars.Vertical};
            panel.Controls.Add(stop);
            panel.Controls.Add(resume);
            panel.Controls.Add(new Label {AutoSize=true,Padding=new Padding(8,6,0,0),Text="5분간 활동이 없으면 경고만 표시합니다."});
            jobs.Controls.Add(jobList);
            jobs.Controls.Add(details);
            jobs.Controls.Add(panel);
            Func<Job> selected=()=>jobList.SelectedItems.Count==0 ? null : (Job)jobList.SelectedItems[0].Tag;
            jobList.SelectedIndexChanged+=(s,e)=>{
                var job=selected();
                bool available=job!=null && !busyJobs.Contains(job.Id);
                stop.Enabled=available && job.Active && job.Status!="stopping";
                resume.Enabled=available && job.CanResume;
                details.Text=job==null ? "" : job.Preview+" · "+job.CliStatus+" "+job.Outcome+
                    (job.Integrated.HasValue ? (job.Integrated.Value ? " · 통합" : " · 미통합") : "")+" · 재시도 "+job.Retries+"회\r\n"+job.Folder+"\r\n"+(job.Next??job.Error??job.Url??"")+(job.Warnings>0 ? " · "+job.Warning : "");
            };
            stop.Click+=(s,e)=>ControlJob(selected(),false);
            resume.Click+=(s,e)=>ControlJob(selected(),true);
            if (!IsHandleCreated) CreateHandle();
            jobs.Show();
            ScanJobs();
        }

        void ControlJob(Job job, bool resume)
        {
            if (job==null || busyJobs.Contains(job.Id)) return;
            string question=resume ? "기존 범위와 작업 사본을 사용해 Claude에 다시 위임할까요? 사용량이 발생합니다." : "선택한 Claude 작업을 중단할까요?";
            if (MessageBox.Show(jobs,job.Preview+"\n"+job.Folder+"\n\n"+question,"Claude",MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)!=DialogResult.Yes) return;
            busyJobs.Add(job.Id);
            var scripts=AppDomain.CurrentDomain.BaseDirectory;
            var node=Environment.GetEnvironmentVariable("CLAUDE_DELEGATE_NODE")??"node.exe";
            var info=new ProcessStartInfo(node,"\""+Path.Combine(scripts,"claude-review.mjs")+"\" tray-"+(resume?"recover ":"stop ")+job.Id) {
                WorkingDirectory=scripts,UseShellExecute=false,CreateNoWindow=true,RedirectStandardError=true,RedirectStandardOutput=true,
                StandardErrorEncoding=Encoding.UTF8
            };
            Task.Run(()=>{
                string error=null;
                try {
                    using (var process=Process.Start(info)) {
                        process.BeginOutputReadLine();
                        string log=process.StandardError.ReadToEnd();
                        process.WaitForExit();
                        if (process.ExitCode!=0) error=log.Length>600 ? log.Substring(log.Length-600) : log;
                    }
                } catch (Exception ex) { error=ex.Message; }
                if (!IsDisposed && IsHandleCreated) BeginInvoke((Action)(()=>{
                    busyJobs.Remove(job.Id);
                    if (error!=null) MessageBox.Show("작업 상태를 확인하세요.\n"+error,"Claude");
                }));
            });
        }

        void RefreshActivity()
        {
            var now = DateTime.UtcNow;
            int oldRunning = running, oldQueued = queued;
            // Periodic reconciliation also expires records from crashed writers.
            bool scan = System.Threading.Interlocked.Exchange(ref activityDirty, 0) != 0 ||
                activityWatcher == null || now >= nextScan || nextScan - now > TimeSpan.FromSeconds(10);
            if (scan)
            {
                try
                {
                    rows = ReadActivity(now);
                    ScanJobs();
                    nextScan = now.AddSeconds(rows.Count == 0 ? 10 : 2);
                }
                catch (IOException) { nextScan = now; }
                catch (UnauthorizedAccessException) { nextScan = now; }
            }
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
                if (!mini) { if (scan) PlacePopup(); }
                else if (!dragOrigin.HasValue)
                {
                    var screen = Screen.FromRectangle(Bounds);
                    var target = FitMini(Location, screen);
                    if (Location != target) Location = target;
                    taskbarWatch.Enabled = pinned && Top >= screen.WorkingArea.Bottom;
                }
                if (!mini && scan) Invalidate();
                if (mini)
                {
                    if (oldRunning != running || oldQueued != queued) Invalidate(new Rectangle(0, 0, CodexX, MiniHeight));
                    long seconds = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                    long key = MinuteKey(codex.Value, seconds) + MinuteKey(claude.Value, seconds)
                        + MinuteKey(codex.Value == null ? null : codex.Value.Weekly, seconds)
                        + MinuteKey(claude.Value == null ? null : claude.Value.Weekly, seconds);
                    if (key != countdownKey) Invalidate(new Rectangle(CodexX, 0, MiniWidth - CodexX, MiniHeight));
                    countdownKey = key;
                }
            }
            UpdateTrayIcon();
            UpdateAnimation();
        }

        void UpdateAnimation()
        {
            if (Disposing || IsDisposed) return;
            if (!Visible || !mini) taskbarWatch.Stop();
            animate.Enabled = running > 0 || (Visible && !mini && rows.Count == 0);
            refresh.Interval = rows.Count > 0 ? 500 : 2000;
        }

        enum Style { Claude, Wing, Minty }

        enum Pose { Idle, Waiting, Active, Raised, Blink }

        // Draw directly on a 16-unit grid so the smallest tray frame retains
        // whole pixels for the eyes, wing tips and highlights.
        static void DrawWing(Graphics g, Brush red, double s, Pose pose)
        {
            bool resting = pose == Pose.Idle;
            bool raised = pose == Pose.Raised || pose == Pose.Blink;
            int y = resting ? 4 : raised ? 1 : 2;
            int wing = resting ? 8 : raised ? 0 : pose == Pose.Waiting ? 6 : 3;
            using (var shadow = new SolidBrush(Rgb(0xa10e32)))
            using (var shine = new SolidBrush(Rgb(0xff6971)))
            {
                for (int i = 0; i < 3; i++)
                {
                    int inset = resting ? 1 : (raised && i == 1 ? 0 : i);
                    int top = wing + 3 * i;
                    if (raised && i == 0)
                    {
                        FillPixelBlock(g, red, s, 0, 0, 2, 2);
                        FillPixelBlock(g, red, s, 14, 0, 2, 2);
                        FillPixelBlock(g, red, s, 2, 1, 2, 2);
                        FillPixelBlock(g, red, s, 12, 1, 2, 2);
                        continue;
                    }
                    FillPixelBlock(g, i == 2 ? shadow : red, s, inset, top, 5 - inset, 2);
                    FillPixelBlock(g, i == 2 ? shadow : red, s, 11, top, 5 - inset, 2);
                }
                FillPixelBlock(g, shadow, s, 3, y + 4, 10, 6);
                FillPixelBlock(g, shadow, s, 4, y + 9, 3, 3);
                FillPixelBlock(g, shadow, s, 9, y + 9, 3, 3);
                FillPixelBlock(g, red, s, 3, y + 2, 10, 7);
                FillPixelBlock(g, red, s, 4, y + 1, 8, 2);
                FillPixelBlock(g, red, s, 5, y, 6, 1);
                FillPixelBlock(g, shine, s, 5, y, 4, 1);
                FillPixelBlock(g, Brushes.White, s, 4, y + 2, 8, 1);
                FillPixelBlock(g, Brushes.White, s, 7, y + 3, 2, 1);
                DrawEyes(g, s, pose, y + 5);
            }
        }

        static void DrawMinty(Graphics g, Brush mint, double s, Pose pose)
        {
            bool raised = pose == Pose.Raised || pose == Pose.Blink;
            int y = pose == Pose.Idle ? 5 : raised ? 0 : pose == Pose.Waiting ? 3 : 2;
            int edge = raised ? 2 : pose == Pose.Waiting ? 1 : 0;
            int bottom = raised ? 14 : 16;
            using (var shade = new SolidBrush(Rgb(0x159768)))
            using (var glint = new SolidBrush(Rgb(0xadffdb)))
            {
                FillPixelBlock(g, shade, s, edge + 2, bottom - 3, 12 - 2 * edge, 3);
                FillPixelBlock(g, shade, s, edge, bottom - 5, 16 - 2 * edge, 3);
                FillPixelBlock(g, mint, s, edge, y + 6, 16 - 2 * edge, bottom - y - 9);
                FillPixelBlock(g, mint, s, edge + 1, y + 4, 14 - 2 * edge, bottom - y - 6);
                FillPixelBlock(g, mint, s, edge + 2, y + 2, 12 - 2 * edge, 4);
                FillPixelBlock(g, mint, s, edge + 3, y + 1, 10 - 2 * edge, 2);
                FillPixelBlock(g, mint, s, edge + 4, y, 8 - 2 * edge, 1);
                FillPixelBlock(g, glint, s, edge + 4, y + 1, 3, 1);
                FillPixelBlock(g, Brushes.White, s, edge + 2, y + 3, 2, 1);
                FillPixelBlock(g, glint, s, edge + 2, y + 4, 1, 1);
                int eyes = pose == Pose.Idle ? 10 : y + 5;
                DrawEyes(g, s, pose, eyes);
                FillPixelBlock(g, shade, s, 7, eyes + 3, 2, 1);
            }
        }

        static void DrawEyes(Graphics g, double s, Pose pose, int y)
        {
            bool shut = pose == Pose.Idle || pose == Pose.Blink;
            for (int x = 5; x <= 9; x += 4)
            {
                if (shut)
                    FillPixelBlock(g, Brushes.Black, s, x == 5 ? 4 : 9, y + 1, 3, 1);
                else
                {
                    FillPixelBlock(g, Brushes.Black, s, x, y, 2, 3);
                    FillPixelBlock(g, Brushes.White, s, pose == Pose.Waiting ? x + 1 : x, y, 1, 1);
                }
            }
        }

        static Icon DrawTrayIcon(Pose pose, Color color, Style style)
        {
            bool claude = style == Style.Claude;
            int offset = pose == Pose.Blink || pose == Pose.Raised ? -1 : 0;
            using (var sprite = DrawSprite(pose, claude ? 14 : 16, color, style))
            using (var canvas = new Bitmap(16, 16))
            {
                using (var g = Graphics.FromImage(canvas))
                    g.DrawImageUnscaled(sprite, claude ? 1 : 0, claude ? 3 + offset : 0);
                var handle = canvas.GetHicon();
                try
                {
                    using (var icon = Icon.FromHandle(handle)) return (Icon)icon.Clone();
                }
                finally { DestroyIcon(handle); }
            }
        }

        static Bitmap DrawSprite(Pose pose, int width, Color color, Style style)
        {
            bool eyesClosed = pose == Pose.Idle || pose == Pose.Blink;
            double scale = width / (style == Style.Claude ? 36.0 : 16.0);
            var sprite = new Bitmap(width, style == Style.Claude ? (int)Math.Round(24 * scale) : width);
            using (var g = Graphics.FromImage(sprite))
            using (var clay = new SolidBrush(color))
            {
                if (style == Style.Wing) { DrawWing(g, clay, scale, pose); return sprite; }
                if (style == Style.Minty) { DrawMinty(g, clay, scale, pose); return sprite; }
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

        sealed class Character : IDisposable
        {
            readonly Dictionary<Pose, Bitmap> detail = new Dictionary<Pose, Bitmap>();
            readonly Dictionary<Pose, Bitmap> small = new Dictionary<Pose, Bitmap>();
            readonly Bitmap menuSprite;
            readonly Dictionary<Pose, int> centers = new Dictionary<Pose, int>();

            static int VisibleCenter(Bitmap sprite)
            {
                int top = sprite.Height, bottom = 0;
                for (int y = 0; y < sprite.Height; y++)
                    for (int x = 0; x < sprite.Width; x++)
                        if (sprite.GetPixel(x, y).A != 0)
                        {
                            top = Math.Min(top, y);
                            bottom = y;
                            break;
                        }
                return (top + bottom + 1) / 2;
            }
            readonly Dictionary<Pose, Icon> icons = new Dictionary<Pose, Icon>();

            public Character(Color color, Style style = Style.Claude)
            {
                if (style != Style.Claude) menuSprite = DrawSprite(Pose.Active, 26, color, style);
                foreach (Pose pose in Enum.GetValues(typeof(Pose)))
                {
                    detail.Add(pose, DrawSprite(pose, style == Style.Claude ? 36 : 48, color, style));
                    if (style != Style.Claude)
                    {
                        var sprite = DrawSprite(pose, 22, color, style);
                        small.Add(pose, sprite);
                        centers.Add(pose, VisibleCenter(sprite));
                    }
                    icons.Add(pose, DrawTrayIcon(pose, color, style));
                }
            }

            public Bitmap Detail(Pose pose) { return detail[pose]; }
            public Icon Tray(Pose pose) { return icons[pose]; }

            public void DrawSmall(Graphics g, Pose pose, int x, int y, bool menu)
            {
                if (small.Count == 0)
                {
                    int w = menu ? 24 : 21, h = menu ? 16 : 14;
                    g.DrawImage(detail[pose], x - w / 2, y - h / 2, w, h);
                }
                else
                {
                    var sprite = menu ? menuSprite : small[pose];
                    g.DrawImageUnscaled(sprite, x - sprite.Width / 2, y - (menu ? sprite.Height / 2 : centers[pose]));
                }
            }

            public void Dispose()
            {
                foreach (var bitmap in detail.Values) bitmap.Dispose();
                foreach (var bitmap in small.Values) bitmap.Dispose();
                if (menuSprite != null) menuSprite.Dispose();
                foreach (var icon in icons.Values) icon.Dispose();
            }
        }

        static Pose RunningPose(int step)
        {
            return step < 6 ? Pose.Active : step == 11 ? Pose.Blink : Pose.Raised;
        }

        Pose CurrentPose()
        {
            if (running > 0) return RunningPose(frame % 12);
            return queued > 0 ? Pose.Waiting : Pose.Idle;
        }

        Character CharacterFor(string key)
        {
            return key == "t1" ? t1Character : key == "supabase" ? mintyCharacter : claudeCharacter;
        }

        void UpdateTrayIcon()
        {
            var icon = character.Tray(CurrentPose());
            if (tray.Icon != icon) tray.Icon = icon;
        }

        static void DrawText(Graphics g, string text, Font font, Color color, Rectangle bounds, bool right = false)
        {
            var flags = TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis
                | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.PreserveGraphicsTranslateTransform;
            if (right) flags |= TextFormatFlags.Right;
            TextRenderer.DrawText(g, text, font, bounds, color, flags);
        }

        static GraphicsPath RoundedPath(Rectangle bounds, int radius)
        {
            int diameter = radius * 2;
            var path = new GraphicsPath();
            path.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
            path.AddArc(bounds.Right - diameter, bounds.Top, diameter, diameter, 270, 90);
            path.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
            path.AddArc(bounds.Left, bounds.Bottom - diameter, diameter, diameter, 90, 90);
            path.CloseFigure();
            return path;
        }

        static void DrawCard(Graphics g, Brush fill, Pen border, Rectangle bounds)
        {
            using (var path = RoundedPath(bounds, 10))
            {
                g.FillPath(fill, path);
                g.DrawPath(border, path);
            }
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (mini)
            {
                if (dragOrigin.HasValue && e.Button == MouseButtons.Left)
                {
                    Point now = Cursor.Position;
                    int dx = now.X - dragOrigin.Value.X, dy = now.Y - dragOrigin.Value.Y;
                    if (Math.Abs(dx) >= SystemInformation.DragSize.Width || Math.Abs(dy) >= SystemInformation.DragSize.Height)
                        dragging = true;
                    if (dragging)
                    {
                        Cursor = Cursors.SizeAll;
                        Location = FitMini(new Point(dragStart.X + dx, dragStart.Y + dy), Screen.FromPoint(now));
                    }
                    return;
                }
                Cursor = Cursors.Hand;
                string tip = "클릭하여 작업 현황 열기 / 드래그하여 이동\nShift + 클릭으로 " +
                    (pinned ? "항상 위 해제" : "항상 위에 표시");
                if (e.X >= CodexX - 5)
                {
                    var gauge = e.X < claudeX - 4 ? codex : claude;
                    var value = gauge.Value;
                    long now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                    string period = value == null ? "" : value.Minutes == 10080 ? " 주간" :
                        value.Minutes == 300 ? " 5시간" : "";
                    tip = gauge.Name + period + " 잔여 " + MiniLabel(value, gauge, now);
                    if (value != null && value.Weekly != null)
                        tip += "\n주간 잔여 " + MiniLabel(value.Weekly, gauge, now);
                    if (value == null && !gauge.Loading) tip = gauge.Name + " 조회 불가";
                    if (value != null && (gauge.Failed || value.Stale)) tip += " (마지막 확인값)";
                }
                if (miniTip.GetToolTip(this) != tip) miniTip.SetToolTip(this, tip);
                return;
            }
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
            g.SmoothingMode = SmoothingMode.AntiAlias;
            if (!nativeCorners)
            {
                using (var frameBorder = new Pen(Border))
                using (var outline = RoundedPath(new Rectangle(0, 0, width - 1, ClientSize.Height - 1), CornerRadius))
                    g.DrawPath(frameBorder, outline);
            }
            if (mini) { DrawMini(g); return; }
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
                    var sleeping = character.Detail(Pose.Idle);
                    g.DrawImageUnscaled(sleeping, 66 - sleeping.Width / 2, ActivityTop + 50 - sleeping.Height / 2);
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
                    if (row.Running == 0 && row.Queued > 0 && character != claudeCharacter)
                        g.DrawImageUnscaled(character.Detail(Pose.Waiting), left, spritesTop);
                    int firstLine = Math.Max(0, (viewport.Top - spritesTop - character.Detail(Pose.Active).Height) / WorkerLineHeight);
                    int lastLine = Math.Max(0, (viewport.Bottom - spritesTop + 5) / WorkerLineHeight);
                    int end = Math.Min(row.Running, (lastLine + 1) * workersPerLine);
                    for (int worker = firstLine * workersPerLine; worker < end; worker++)
                    {
                        int tick = frame + worker * 3;
                        int bob = character == claudeCharacter && tick % 10 >= 5 ? 3 : 0;
                        int x = left + worker % workersPerLine * WorkerPitch;
                        int y = spritesTop + worker / workersPerLine * WorkerLineHeight;
                        var pose = character == claudeCharacter
                            ? (tick % 10 == 7 ? Pose.Blink : Pose.Active)
                            : RunningPose(tick % 12);
                        var sprite = character.Detail(pose);
                        g.DrawImageUnscaled(sprite, x, y - bob);
                        var hit = new Rectangle(x - 3, y - 5, sprite.Width + 6, sprite.Height + 8);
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
                if (activityWatcher != null) activityWatcher.Dispose();
                refresh.Dispose();
                taskbarWatch.Dispose();
                animate.Dispose();
                tray.Visible = false;
                tray.Dispose();
                miniTip.Dispose();
                menu.Dispose();
                titleFont.Dispose();
                caption.Dispose();
                miniFont.Dispose();
                codexLight.Dispose();
                codexDark.Dispose();
                claudeMark.Dispose();
                number.Dispose();
                claudeCharacter.Dispose();
                t1Character.Dispose();
                mintyCharacter.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
