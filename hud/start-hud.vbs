' Silent launcher for Context X-Ray Composer HUD (no flashing PowerShell console window)
Option Explicit
Dim fso, shell, scriptDir, ps1Path, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1Path = fso.BuildPath(scriptDir, "composer-hud.ps1")
cmd = "powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & ps1Path & """"
shell.Run cmd, 0, False
