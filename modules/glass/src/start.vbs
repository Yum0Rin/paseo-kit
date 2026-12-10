Option Explicit
' paseo-glass autostart at logon: launch pythonw --watch with no window.
' Registry entry: HKCU\Software\Microsoft\Windows\CurrentVersion\Run  ->  PaseoGlass
' Uninstall: delete that Run value. To restore opacity now: paseo-glass.py --reset

Dim fso, sh, base, logFile
Dim wmi, procs, proc, already, pythonw, script

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
logFile = base & "\startup.log"
pythonw = "C:\Python314\pythonw.exe"
script = base & "\paseo-glass.py"

Sub WriteLog(msg)
  On Error Resume Next
  Dim st
  Set st = fso.OpenTextFile(logFile, 8, True)
  st.WriteLine Now & "  " & msg
  st.Close
  On Error GoTo 0
End Sub

WriteLog "start.vbs invoked"

If Not fso.FileExists(pythonw) Then
  WriteLog "ERROR pythonw not found: " & pythonw
  WScript.Quit 1
End If
If Not fso.FileExists(script) Then
  WriteLog "ERROR script not found: " & script
  WScript.Quit 1
End If

' Skip if a watch process is already running
already = False
On Error Resume Next
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
If Err.Number = 0 Then
  Set procs = wmi.ExecQuery("SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name='pythonw.exe'")
  For Each proc In procs
    If InStr(1, proc.CommandLine & "", "paseo-glass.py", 1) > 0 Then
      already = True
      WriteLog "skip: already running pid=" & proc.ProcessId
      Exit For
    End If
  Next
End If
Err.Clear
On Error GoTo 0

If Not already Then
  On Error Resume Next
  sh.Run """" & pythonw & """ """ & script & """ --watch", 0, False
  If Err.Number <> 0 Then
    WriteLog "ERROR launch failed: " & Err.Number & " " & Err.Description
    Err.Clear
  Else
    WriteLog "launched pythonw --watch"
  End If
  On Error GoTo 0
End If
