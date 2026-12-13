' Meguri-Map autostart launcher (ASCII only).
' Run by Task Scheduler task "MeguriMap-Autostart" at logon and every minute via wscript.exe (no window).
' Light heartbeat: one WMI query. If the supervisor (node supervisor.mjs) is not running and no STOP mark exists,
' start it with DETACHED_PROCESS (no console, no conhost, no window).
' "cscript launcher.vbs /check" only parses the file (syntax check before install).
Option Explicit
Dim fso, here, f, line, root, node, wmi, procs, startup, ret, pid
If WScript.Arguments.Count > 0 Then
  If WScript.Arguments(0) = "/check" Then WScript.Quit 0
End If
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
Set f = fso.OpenTextFile(here & "\launcher.cfg", 1)
Do While Not f.AtEndOfStream
  line = f.ReadLine
  If Left(line, 5) = "root=" Then root = Mid(line, 6)
  If Left(line, 5) = "node=" Then node = Mid(line, 6)
Loop
f.Close
If root = "" Or node = "" Then WScript.Quit 2
If fso.FileExists(root & "\_bulk\autostart\STOP") Then WScript.Quit 0
Set wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2")
Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name='node.exe' AND CommandLine LIKE '%Meguri-Map%autostart%supervisor.mjs%'")
If procs.Count > 0 Then WScript.Quit 0
Set startup = wmi.Get("Win32_ProcessStartup").SpawnInstance_
startup.ShowWindow = 0
startup.CreateFlags = 8
ret = wmi.Get("Win32_Process").Create("""" & node & """ """ & here & "\supervisor.mjs""", here, startup, pid)
WScript.Quit ret
