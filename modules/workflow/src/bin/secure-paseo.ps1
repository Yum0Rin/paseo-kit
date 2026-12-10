# 把 Paseo 的敏感落盘收成「当前用户 + SYSTEM」独占：
#   - 明文/密钥类：config.json、usage-widget.json、secrets.json
#   - 会话与工作流数据：agents/、workflow/（递归）
#   - 可选：firefox-* 浏览器 profile（含登录 cookie，量大，默认不动）
#
# 实现要点（2026-12-10 重写）：
#   旧版用 `icacls <dir> /inheritance:r /grant:r "me:(OI)(CI)F" ... /T` 递归，
#   在部分子文件上失败并把 DACL 清空（75 个文件 DACL 为 0 条 ACE，当前用户访问被拒）。
#   新版不再依赖 icacls 的 /T 递归，改为逐项调用 icacls（每项单独 /inheritance:r /grant:r）：
#     - Set-Acl 在带 SACL 的文件上要求 SeSecurityPrivilege，普通用户会失败，故不用
#     - 目录带 ContainerInherit|ObjectInherit（(OI)(CI)），文件不带继承标志
#     - 每项单独 try/catch，不因单项失败中断整体
#   幂等：可反复跑。默认「设置 + 复核」；-VerifyOnly 只复核；-WhatIf 只列清单。
#
# 注意：本文件必须保存为 UTF-8 with BOM，PowerShell 5.1 才不把中文读成乱码。
param(
  [switch]$WhatIf,
  [switch]$VerifyOnly,
  [switch]$IncludeProfiles,
  [string[]]$ExtraPath
)

$ErrorActionPreference = "Stop"
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$system = "NT AUTHORITY\SYSTEM"
$paseo = Join-Path $env:USERPROFILE ".paseo"
$stamp = "2026-12-10"
$historyDir = Join-Path $paseo "历史版本\r3-secrets-acl-$stamp"
$backupPath = Join-Path $historyDir "acl-before.json"

$targets = @(
  @{ Path = (Join-Path $paseo "config.json");       Dir = $false },
  @{ Path = (Join-Path $paseo "usage-widget.json"); Dir = $false },
  @{ Path = (Join-Path $paseo "secrets.json");      Dir = $false },
  @{ Path = (Join-Path $paseo "agents");            Dir = $true  },
  @{ Path = (Join-Path $paseo "workflow");          Dir = $true  }
)
if ($IncludeProfiles) {
  Get-ChildItem -LiteralPath $paseo -Directory -Filter "firefox-*" -ErrorAction SilentlyContinue | ForEach-Object {
    $targets += @{ Path = $_.FullName; Dir = $true }
  }
}
foreach ($ep in @($ExtraPath)) {
  if ([string]::IsNullOrWhiteSpace($ep)) { continue }
  if (Test-Path -LiteralPath $ep) {
    $targets += @{ Path = (Resolve-Path -LiteralPath $ep).Path; Dir = (Get-Item -LiteralPath $ep).PSIsContainer }
  } else {
    Write-Output "跳过（ExtraPath 不存在）：$ep"
  }
}

function Describe-Acl([string]$path) {
  try {
    $acl = Get-Acl -LiteralPath $path -ErrorAction Stop
  } catch {
    return @("<读取失败: $($_.Exception.Message)>")
  }
  if ($acl.Access.Count -eq 0) { return @("<空 DACL>") }
  @($acl.Access | ForEach-Object {
    "$($_.IdentityReference)|$($_.AccessControlType)|$($_.FileSystemRights)|inherited=$($_.IsInherited)"
  })
}

# 原地改写目标 DACL（不继承、只留 user + SYSTEM 两条 Allow FullControl）
# 不能用 Set-Acl：目标文件带 SACL（审计 ACE）时，Set-Acl 会尝试连同 SACL 一起写，
# 普通用户没有 SeSecurityPrivilege 会失败。改用逐项 icacls（不带 /T），实测无需特权。
function Set-TargetAcl([string]$path, [bool]$isDir) {
  if ($isDir) {
    $out = & icacls $path /inheritance:r /grant:r "${me}:(OI)(CI)F" "${system}:(OI)(CI)F" 2>&1
  } else {
    $out = & icacls $path /inheritance:r /grant:r "${me}:F" "${system}:F" 2>&1
  }
  if ($LASTEXITCODE -ne 0) {
    throw (($out | Out-String).Trim())
  }
}

function Test-AclOk([string]$path) {
  try {
    $acl = Get-Acl -LiteralPath $path -ErrorAction Stop
  } catch {
    return @{ Ok = $false; Reason = "读取失败" }
  }
  if ($acl.Access.Count -eq 0) { return @{ Ok = $false; Reason = "空 DACL" } }
  $deny = @($acl.Access | Where-Object { $_.AccessControlType -eq 'Deny' }).Count
  if ($deny -gt 0) { return @{ Ok = $false; Reason = "含 $deny 条 Deny" } }
  $mine = @($acl.Access | Where-Object {
    $_.IdentityReference.Value -eq $me -and
    $_.AccessControlType -eq 'Allow' -and
    ($_.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -eq [System.Security.AccessControl.FileSystemRights]::FullControl
  }).Count
  if ($mine -lt 1) { return @{ Ok = $false; Reason = "当前用户无 Allow FullControl" } }
  return @{ Ok = $true; Reason = "" }
}

# 收集待处理条目：目标本身 + 目录递归下的全部子项
$items = New-Object System.Collections.ArrayList
foreach ($t in $targets) {
  if (-not (Test-Path -LiteralPath $t.Path)) {
    Write-Output "跳过（不存在）：$($t.Path)"
    continue
  }
  [void]$items.Add(@{ Path = $t.Path; Dir = $t.Dir })
  if ($t.Dir) {
    $children = @(Get-ChildItem -LiteralPath $t.Path -Recurse -Force -ErrorAction SilentlyContinue)
    foreach ($c in $children) {
      [void]$items.Add(@{ Path = $c.FullName; Dir = $c.PSIsContainer })
    }
  }
}
Write-Output "待处理条目：$($items.Count)"

# 1) 备份原 ACL：只有备份不存在时才写，避免把已经收紧过的状态当成「改前」
if (-not $WhatIf -and -not $VerifyOnly) {
  New-Item -ItemType Directory -Force -Path $historyDir | Out-Null
  if (-not (Test-Path -LiteralPath $backupPath)) {
    $backup = @()
    foreach ($t in $targets) {
      if (-not (Test-Path -LiteralPath $t.Path)) { continue }
      $backup += [ordered]@{ path = $t.Path; isDir = $t.Dir; acl = @(Describe-Acl $t.Path) }
    }
    [System.IO.File]::WriteAllText($backupPath, ($backup | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
    Write-Output "原 ACL 已备份：$backupPath"
  } else {
    Write-Output "备份已存在，保留原样：$backupPath"
  }
}

# 2) 逐项设置 DACL。目录放到最后（先文件、后目录，避免中途目录权限变化影响子项写入）。
if (-not $VerifyOnly) {
  $ordered = @($items | Where-Object { -not $_.Dir }) + @($items | Where-Object { $_.Dir } | Sort-Object { ($_.Path -split '\\').Count } -Descending)
  $set = 0; $fail = 0
  foreach ($it in $ordered) {
    if ($WhatIf) { continue }
    try {
      Set-TargetAcl $it.Path $it.Dir
      $set++
    } catch {
      # 失败重试一次（daemon 可能正在写该文件）
      try {
        Start-Sleep -Milliseconds 120
        Set-TargetAcl $it.Path $it.Dir
        $set++
      } catch {
        $fail++
        Write-Output "设置失败：$($it.Path) -> $($_.Exception.Message)"
      }
    }
  }
  if ($WhatIf) {
    Write-Output "[WhatIf] 将锁定 $($items.Count) 项（未实际写入）"
  } else {
    Write-Output "已设置：$set 项；失败：$fail 项"
  }
}

# 3) 读回复核：空 DACL=0 / Deny=0 / 当前用户有 Allow FullControl
$bad = 0
$badSamples = @()
foreach ($it in $items) {
  $r = Test-AclOk $it.Path
  if (-not $r.Ok) {
    $bad++
    if ($badSamples.Count -lt 20) { $badSamples += "$($it.Path) -> $($r.Reason)" }
  }
}
Write-Output "---- 复核 ----"
Write-Output "总数=$($items.Count)  不合格=$bad"
foreach ($s in $badSamples) { Write-Output "   $s" }
if ($bad -gt 0) {
  Write-Output "复核未通过，退出码 1"
  exit 1
}
Write-Output "复核通过：空 DACL=0，Deny=0，当前用户均有 Allow FullControl"
exit 0
