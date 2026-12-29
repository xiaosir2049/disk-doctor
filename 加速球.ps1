Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:BallSize = 88
$script:Pct = 0
$script:Dragging = $false
$script:Moved = $false
$script:LastCursor = $null
$script:Flash = ''
$script:FlashTimer = 0

# 只允许存在一个球：重复双击不会再冒出一个
$created = $false
$script:Mutex = New-Object System.Threading.Mutex($true, 'Local\DiskDoctorBall', [ref]$created)
if (-not $created) { exit }

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.StartPosition = 'Manual'
$form.Size = New-Object System.Drawing.Size($script:BallSize, $script:BallSize)
$form.BackColor = [System.Drawing.Color]::FromArgb(22, 24, 30)

# 裁剪成圆形
$gp = New-Object System.Drawing.Drawing2D.GraphicsPath
$gp.AddEllipse(0, 0, $script:BallSize, $script:BallSize)
$form.Region = New-Object System.Drawing.Region($gp)

# 位置：上次拖到哪就回到哪，没有就放右下角
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$script:PosFile = Join-Path $PSScriptRoot '.ball-pos.json'
$form.Location = New-Object System.Drawing.Point(
    ($wa.Right - $script:BallSize - 24),
    ($wa.Bottom - $script:BallSize - 24)
)
if (Test-Path $script:PosFile) {
    try {
        $saved = Get-Content $script:PosFile -Raw | ConvertFrom-Json
        $sx = [int]$saved.x
        $sy = [int]$saved.y
        # 只认还在屏幕里的坐标：拔掉外接屏后不会把球丢到看不见的地方
        if ($sx -ge $wa.Left - 20 -and $sx -le $wa.Right - 60 -and
            $sy -ge $wa.Top - 20 -and $sy -le $wa.Bottom - 60) {
            $form.Location = New-Object System.Drawing.Point($sx, $sy)
        }
    } catch { }
}

# 绘制圆环和百分比
$form.Add_Paint({
    param($s, $e)
    $g = $e.Graphics
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias

    $pct = [int]$script:Pct
    if ($pct -ge 88) {
        $color = [System.Drawing.Color]::FromArgb(255, 69, 58)
    } elseif ($pct -ge 72) {
        $color = [System.Drawing.Color]::FromArgb(255, 159, 10)
    } else {
        $color = [System.Drawing.Color]::FromArgb(52, 199, 89)
    }

    $ring = $script:BallSize - 20
    $penBg = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(58, 60, 68)), 7
    $g.DrawEllipse($penBg, 10, 10, $ring, $ring)

    $penFg = New-Object System.Drawing.Pen $color, 7
    $penFg.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $penFg.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $sweep = [float](360.0 * $pct / 100.0)
    if ($sweep -gt 0) {
        $g.DrawArc($penFg, 10, 10, $ring, $ring, -90, $sweep)
    }

    $font = New-Object System.Drawing.Font('Segoe UI', 15, [System.Drawing.FontStyle]::Bold)
    $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    $rect = New-Object System.Drawing.RectangleF(0, 0, $script:BallSize, $script:BallSize)

    # 有临时提示时先显示提示（比如释放结果），否则显示百分比
    if ($script:Flash) {
        $flashFont = New-Object System.Drawing.Font('Microsoft YaHei', 11, [System.Drawing.FontStyle]::Bold)
        $g.DrawString($script:Flash, $flashFont, $brush, $rect, $sf)
        $flashFont.Dispose()
    } else {
        $g.DrawString("$pct%", $font, $brush, $rect, $sf)
    }

    $penBg.Dispose(); $penFg.Dispose(); $font.Dispose(); $brush.Dispose(); $sf.Dispose()
})

function Show-Flash($text) {
    $script:Flash = $text
    $form.Invalidate()
    if ($script:FlashTimer) { $script:FlashTimer.Stop() }
    $script:FlashTimer = New-Object System.Windows.Forms.Timer
    $script:FlashTimer.Interval = 1800
    $script:FlashTimer.Add_Tick({
        $script:Flash = ''
        $script:FlashTimer.Stop()
        $script:FlashTimer.Dispose()
        $script:FlashTimer = 0
        $form.Invalidate()
    })
    $script:FlashTimer.Start()
}

function Update-Mem {
    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
        $used = $os.TotalVisibleMemorySize - $os.FreePhysicalMemory
        $script:Pct = [int][math]::Round(($used / $os.TotalVisibleMemorySize) * 100)
        $form.Invalidate()
    } catch { }
}

# 收起 / 恢复所有窗口
function Toggle-Desktop {
    try {
        $shell = New-Object -ComObject Shell.Application
        $shell.ToggleDesktop()
        [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell)
    } catch { }
}

# 通过本地看板服务释放备用运存
function Clear-Ram {
    try {
        $r = Invoke-RestMethod -Uri 'http://127.0.0.1:7788/api/purge-memory' -Method POST -TimeoutSec 35 -ErrorAction Stop
        if ($r.ok) {
            $mb = [math]::Round($r.freedMB)
            Show-Flash ("↓" + $mb + "M")
        } elseif ($r.needAdmin) {
            Show-Flash '需管理员'
        } else {
            Show-Flash '未释放'
        }
    } catch {
        Show-Flash '看板未开'
    }
    Start-Sleep -Milliseconds 600
    Update-Mem
}

$form.Add_MouseDown({
    param($s, $e)
    if ($e.Button -eq 'Left') {
        $script:Dragging = $true
        $script:Moved = $false
        $script:LastCursor = [System.Windows.Forms.Cursor]::Position
    }
})

$form.Add_MouseMove({
    param($s, $e)
    if ($script:Dragging) {
        $cur = [System.Windows.Forms.Cursor]::Position
        if ($script:LastCursor) {
            $dx = [math]::Abs($cur.X - $script:LastCursor.X)
            $dy = [math]::Abs($cur.Y - $script:LastCursor.Y)
            if (($dx + $dy) -gt 3) { $script:Moved = $true }
        }
        $form.Location = New-Object System.Drawing.Point(($cur.X - 44), ($cur.Y - 44))
    }
})

$form.Add_MouseUp({
    param($s, $e)
    if ($e.Button -eq 'Left') {
        $script:Dragging = $false
        if ($script:Moved) {
            # 拖完记住位置，下次开机还在这
            try {
                @{ x = $form.Location.X; y = $form.Location.Y } |
                    ConvertTo-Json -Compress | Set-Content $script:PosFile -Encoding UTF8
            } catch { }
        } else {
            # 单击：收起 / 恢复所有窗口
            Toggle-Desktop
        }
    }
})

# 右键菜单
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$mi0 = $menu.Items.Add('释放备用运存')
$mi0.Add_Click({ Clear-Ram })
$mi1 = $menu.Items.Add('收起 / 恢复所有窗口')
$mi1.Add_Click({ Toggle-Desktop })
$mi2 = $menu.Items.Add('打开磁盘清理看板')
$mi2.Add_Click({ Start-Process 'http://127.0.0.1:7788' })
$mi3 = $menu.Items.Add('刷新运存')
$mi3.Add_Click({ Update-Mem })
[void]$menu.Items.Add('-')
$mi4 = $menu.Items.Add('退出加速球')
$mi4.Add_Click({ $form.Close() })
$form.ContextMenuStrip = $menu

$tip = New-Object System.Windows.Forms.ToolTip
$tip.SetToolTip($form, "左键单击：收起 / 恢复所有窗口`r`n右键：释放运存 / 打开看板`r`n拖动可移动位置")

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$timer.Add_Tick({ Update-Mem })
$timer.Start()

Update-Mem
[System.Windows.Forms.Application]::Run($form)
