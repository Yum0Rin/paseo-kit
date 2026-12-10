$ErrorActionPreference = 'Stop'
$cur = Get-CimInstance Win32_Process -Filter "ProcessId = $PID"
$depth = 0
$found = $false
while ($cur -and $depth -lt 20) {
    $cl = $cur.CommandLine
    if (-not $cl) { $cl = '(null)' }
    Write-Output ("{0} | PID={1} | Name={2} | Cmd={3}" -f $depth, $cur.ProcessId, $cur.Name, $cl)
    if ($cur.Name -eq 'node.exe' -and $cl -match 'acp-inbox\.js') { $found = $true }
    if ($cur.ParentProcessId -eq 0 -or $cur.ParentProcessId -eq $cur.ProcessId) { break }
    $cur = Get-CimInstance Win32_Process -Filter "ProcessId = $($cur.ParentProcessId)" -ErrorAction SilentlyContinue
    $depth++
}
Write-Output ("FOUND_ACP_INBOX={0}" -f $found)