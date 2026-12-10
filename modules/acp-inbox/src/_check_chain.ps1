$ErrorActionPreference = 'SilentlyContinue'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Write-Output "==== 1. 全局搜索命令行含 acp-inbox.js 的进程 ===="
$procs = Get-CimInstance Win32_Process
$shim = $procs | Where-Object { $_.CommandLine -like '*acp-inbox*' }
if ($shim) {
    foreach ($p in $shim) {
        Write-Output ("PID={0}  PPID={1}  Name={2}" -f $p.ProcessId, $p.ParentProcessId, $p.Name)
        Write-Output ("  CMD: {0}" -f $p.CommandLine)
    }
} else {
    Write-Output "  (无：没有任何进程的命令行包含 acp-inbox)"
}

Write-Output ""
Write-Output "==== 2. 从当前 PowerShell 进程向上追父链 ===="
$cur = $PID
$depth = 0
while ($cur -and $depth -lt 25) {
    $p = $procs | Where-Object { $_.ProcessId -eq $cur }
    if (-not $p) { Write-Output ("  PID={0} (已退出或查不到)" -f $cur); break }
    $mark = ''
    if ($p.CommandLine -like '*acp-inbox*') { $mark = '   <<< 命中 acp-inbox' }
    Write-Output ("  [{0}] PID={1} PPID={2} {3}{4}" -f $depth, $p.ProcessId, $p.ParentProcessId, $p.Name, $mark)
    $cl = $p.CommandLine
    if ($cl) {
        if ($cl.Length -gt 200) { $cl = $cl.Substring(0,200) + '...' }
        Write-Output ("       CMD: {0}" -f $cl)
    }
    $cur = $p.ParentProcessId
    $depth++
}

Write-Output ""
Write-Output "==== 3. 所有 node / qoder 相关进程概览 ===="
$procs | Where-Object { $_.Name -match 'node|qoder' -or $_.CommandLine -like '*qoder*' } | ForEach-Object {
    $cl = $_.CommandLine
    if ($cl -and $cl.Length -gt 160) { $cl = $cl.Substring(0,160) + '...' }
    Write-Output ("  PID={0} PPID={1} {2} :: {3}" -f $_.ProcessId, $_.ParentProcessId, $_.Name, $cl)
}