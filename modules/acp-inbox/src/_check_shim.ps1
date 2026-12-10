$ErrorActionPreference='SilentlyContinue'
$procs = Get-CimInstance Win32_Process
$real = $procs | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*acp-inbox.js*' }
if ($real) {
  Write-Output "FOUND real acp-inbox.js node process:"
  $real | ForEach-Object { Write-Output ("  PID={0} PPID={1} CMD={2}" -f $_.ProcessId,$_.ParentProcessId,$_.CommandLine) }
} else {
  Write-Output "NO node.exe process running acp-inbox.js (shim NOT active)"
}
