/**
 * Antigravity Harness Stats - Windows 静默 VBScript 守护（自适应低功耗休眠）与更新代理模板
 */

'use strict';

const core = require('../core');

function generateSharedVbsHelpers() {
  return `Sub WriteVbsLog(msg)
  On Error Resume Next
  Err.Clear
  If fso.FileExists(logFile) Then
    Dim lf
    Set lf = fso.GetFile(logFile)
    If Err.Number = 0 Then
      If lf.Size > 262144 Then
        fso.DeleteFile logFile, True
      End If
    End If
  End If
  Err.Clear
  Dim ts
  Set ts = fso.OpenTextFile(logFile, 8, True)
  If Err.Number = 0 Then
    ts.WriteLine "[" & Now() & "] [VBS] " & msg
    ts.Close
  End If
  Err.Clear
End Sub

Function ReadTextFile(filePath)
  On Error Resume Next
  Err.Clear
  ReadTextFile = ""
  If fso.FileExists(filePath) Then
    Dim ts
    Set ts = fso.OpenTextFile(filePath, 1, False)
    If Err.Number = 0 Then
      If Not ts.AtEndOfStream Then
        ReadTextFile = Trim(ts.ReadAll())
      End If
      ts.Close
    End If
  End If
  Err.Clear
End Function

Sub RefreshAgPaths()
  On Error Resume Next
  Err.Clear
  Dim customDir
  customDir = ReadTextFile(agInstallDirFile)
  If customDir <> "" And fso.FolderExists(customDir) Then
    agDir = customDir
  Else
    agDir = defaultAgDir
  End If
  asarPath = fso.BuildPath(agDir, "resources\\app.asar")
  deployJsPath = fso.BuildPath(agDir, "resources\\harness-stats.js")
  agExe = fso.BuildPath(agDir, "Antigravity.exe")
  lsExeV2 = fso.BuildPath(agDir, "resources\\bin\\language_server.exe")
  lsExeV1 = fso.BuildPath(agDir, "resources\\app\\extensions\\antigravity\\bin\\language_server_windows_x64.exe")
  uninstExe = fso.BuildPath(agDir, "Uninstall Antigravity.exe")
  Err.Clear
End Sub

Function IsFileLocked(filePath)
  On Error Resume Next
  Err.Clear
  IsFileLocked = False
  If filePath <> "" Then
    If fso.FileExists(filePath) Then
      Dim ts
      Set ts = fso.OpenTextFile(filePath, 8, False)
      If Err.Number <> 0 Then
        IsFileLocked = True
        Err.Clear
      Else
        ts.Close
      End If
    End If
  End If
  Err.Clear
End Function

Function IsAppRunning()
  On Error Resume Next
  Err.Clear
  IsAppRunning = False
  If IsFileLocked(agExe) Then
    IsAppRunning = True
    Exit Function
  End If
  If IsFileLocked(lsExeV2) Then
    IsAppRunning = True
    Exit Function
  End If
  If IsFileLocked(lsExeV1) Then
    IsAppRunning = True
    Exit Function
  End If
  Err.Clear
End Function

Function IsJunction(folderPath)
  On Error Resume Next
  Err.Clear
  IsJunction = False
  If fso.FolderExists(folderPath) Then
    Dim fld
    Set fld = fso.GetFolder(folderPath)
    If Err.Number = 0 Then
      If (fld.Attributes And 1024) <> 0 Then
        IsJunction = True
      End If
    End If
  End If
  Err.Clear
End Function

Function GetAsarSize()
  On Error Resume Next
  Err.Clear
  GetAsarSize = ""
  If fso.FileExists(asarPath) Then
    Dim f
    Set f = fso.GetFile(asarPath)
    If Err.Number = 0 Then
      GetAsarSize = CStr(f.Size)
    End If
  End If
  Err.Clear
End Function

Function FormatDateCompact(dt)
  On Error Resume Next
  Err.Clear
  FormatDateCompact = CStr(Year(dt)) & Right("0" & CStr(Month(dt)), 2) & Right("0" & CStr(Day(dt)), 2) & Right("0" & CStr(Hour(dt)), 2) & Right("0" & CStr(Minute(dt)), 2) & Right("0" & CStr(Second(dt)), 2)
  Err.Clear
End Function

Function GetAsarStamp()
  On Error Resume Next
  Err.Clear
  GetAsarStamp = ""
  If fso.FileExists(asarPath) Then
    Dim f
    Set f = fso.GetFile(asarPath)
    If Err.Number = 0 Then
      GetAsarStamp = CStr(f.Size) & "|" & FormatDateCompact(f.DateLastModified)
    End If
  End If
  Err.Clear
End Function

Function IsManualInstallerActive()
  On Error Resume Next
  Err.Clear
  IsManualInstallerActive = False
  Dim updExe
  updExe = fso.BuildPath(localAppData, "antigravity-updater\\installer.exe")
  If fso.FileExists(updExe) Then
    If IsFileLocked(updExe) Then
      IsManualInstallerActive = True
      Exit Function
    End If
  End If
  If fso.FileExists(uninstExe) Then
    If IsFileLocked(uninstExe) Then
      IsManualInstallerActive = True
      Exit Function
    End If
  End If
  Err.Clear
End Function

Sub WaitForStableAsar()
  On Error Resume Next
  Err.Clear
  Dim prevSize, nowSize, i
  prevSize = GetAsarSize()
  For i = 1 To 20
    WScript.Sleep 250
    nowSize = GetAsarSize()
    If nowSize <> "" Then
      If nowSize = prevSize Then
        If CDbl(nowSize) > 1000000 Then
          Err.Clear
          Exit Sub
        End If
      End If
    End If
    prevSize = nowSize
  Next
  Err.Clear
End Sub

Function IsInstallComplete()
  On Error Resume Next
  Err.Clear
  IsInstallComplete = False
  If Not fso.FileExists(agExe) Then Exit Function
  If Not fso.FileExists(asarPath) Then Exit Function
  If Not fso.FileExists(lsExeV2) Then
    If Not fso.FileExists(lsExeV1) Then Exit Function
  End If
  If fso.FileExists(uninstExe) Then
    If IsFileLocked(uninstExe) Then Exit Function
  End If
  IsInstallComplete = True
  Err.Clear
End Function

Sub RunNodeHealOnce(extraFlag)
  On Error Resume Next
  Err.Clear
  Dim procEnv, cmd, nodeFlag, sysNode
  nodeFlag = "--once"
  If extraFlag <> "" Then
    nodeFlag = nodeFlag & " " & extraFlag
  End If
  Set procEnv = shell.Environment("Process")
  procEnv("ANTIGRAVITY_PATCH_NO_PAUSE") = "1"
  If fso.FolderExists(hsDir) Then
    shell.CurrentDirectory = hsDir
  End If
  sysNode = ResolveNodeHostExe()
  If sysNode <> "" Then
    procEnv.Remove "ELECTRON_RUN_AS_NODE"
    cmd = """" & sysNode & """ """ & daemonJs & """ " & nodeFlag
    shell.Run cmd, 0, True
  ElseIf fso.FileExists(agExe) Then
    procEnv("ELECTRON_RUN_AS_NODE") = "1"
    cmd = """" & agExe & """ """ & daemonJs & """ " & nodeFlag
    shell.Run cmd, 0, True
    procEnv.Remove "ELECTRON_RUN_AS_NODE"
  Else
    cmd = "node.exe """ & daemonJs & """ " & nodeFlag
    shell.Run cmd, 0, True
  End If
  procEnv.Remove "ELECTRON_RUN_AS_NODE"
  procEnv.Remove "ANTIGRAVITY_PATCH_NO_PAUSE"
  Err.Clear
End Sub

Function ResolveNodeHostExe()
  On Error Resume Next
  Err.Clear
  ResolveNodeHostExe = ""
  Dim p1, p2, rc
  p1 = shell.ExpandEnvironmentStrings("%ProgramFiles%") & "\\nodejs\\node.exe"
  If fso.FileExists(p1) Then
    ResolveNodeHostExe = p1
    Exit Function
  End If
  p2 = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\\Programs\\nodejs\\node.exe"
  If fso.FileExists(p2) Then
    ResolveNodeHostExe = p2
    Exit Function
  End If
  rc = shell.Run("cmd.exe /d /c where node.exe >nul 2>nul", 0, True)
  If Err.Number = 0 Then
    If rc = 0 Then
      ResolveNodeHostExe = "node.exe"
      Exit Function
    End If
  End If
  Err.Clear
End Function

Function CleanupOrphanedSidecarsIfMainExited()
  On Error Resume Next
  Err.Clear
  CleanupOrphanedSidecarsIfMainExited = False
  If Not IsFileLocked(agExe) Then
    Exit Function
  End If
  If IsFileLocked(lsExeV2) Or IsFileLocked(lsExeV1) Then
    Exit Function
  End If
  Dim wmi, procs, p, nm, cmdLower, epLower, hasMainOrLs, agDirLower, tick
  Dim orphanObjs(127), orphanCount, sidecarSeen, k, killedCount
  orphanCount = 0
  sidecarSeen = 0
  hasMainOrLs = False
  agDirLower = LCase(agDir)
  Set wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\\\.\\root\\cimv2")
  If Err.Number <> 0 Or wmi Is Nothing Then
    Err.Clear
    Exit Function
  End If
  Set procs = wmi.ExecQuery("SELECT ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine FROM Win32_Process WHERE Name='Antigravity.exe' OR Name='language_server.exe' OR Name='language_server_windows_x64.exe' OR Name='cmd.exe'")
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If
  For Each p In procs
    nm = LCase(CStr("" & p.Name))
    epLower = LCase(CStr("" & p.ExecutablePath))
    cmdLower = LCase(CStr("" & p.CommandLine))
    If nm = "language_server.exe" Or nm = "language_server_windows_x64.exe" Then
      If epLower = "" Or InStr(epLower, agDirLower) > 0 Then
        hasMainOrLs = True
        Exit For
      End If
    ElseIf nm = "antigravity.exe" Then
      If InStr(cmdLower, "sidecar_sdk") > 0 Then
        sidecarSeen = sidecarSeen + 1
        If orphanCount < 128 Then
          Set orphanObjs(orphanCount) = p
          orphanCount = orphanCount + 1
        End If
      ElseIf InStr(cmdLower, "auto_heal_daemon.js") = 0 And InStr(cmdLower, "auto-heal-daemon.js") = 0 And InStr(cmdLower, "install_patch.js") = 0 And InStr(cmdLower, "uninstall_patch.js") = 0 And InStr(cmdLower, "doctor.js") = 0 And InStr(cmdLower, "install.js") = 0 And InStr(cmdLower, "uninstall.js") = 0 Then
        hasMainOrLs = True
        Exit For
      End If
    ElseIf nm = "cmd.exe" Then
      If InStr(cmdLower, "agy-node.cmd") > 0 And InStr(cmdLower, "sidecar_sdk") > 0 Then
        If orphanCount < 128 Then
          Set orphanObjs(orphanCount) = p
          orphanCount = orphanCount + 1
        End If
      End If
    End If
  Next
  If hasMainOrLs Or sidecarSeen = 0 Then
    Err.Clear
    Exit Function
  End If
  killedCount = 0
  For k = 0 To orphanCount - 1
    Err.Clear
    orphanObjs(k).Terminate
    If Err.Number = 0 Then
      killedCount = killedCount + 1
    End If
    Err.Clear
  Next
  If killedCount > 0 Then
    Call WriteVbsLog("Terminated " & CStr(killedCount) & " orphaned sidecar process(es) releasing Antigravity.exe lock after main exit.")
    For tick = 1 To 12
      WScript.Sleep 50
      If Not IsAppRunning() Then Exit For
    Next
    CleanupOrphanedSidecarsIfMainExited = True
  End If
  Err.Clear
End Function

Function IsTargetInstallComplete(tDir)
  On Error Resume Next
  Err.Clear
  IsTargetInstallComplete = False
  If tDir = "" Then Exit Function
  If Not fso.FolderExists(tDir) Then Exit Function
  Dim tExe, tAsar, f
  tExe = fso.BuildPath(tDir, "Antigravity.exe")
  tAsar = fso.BuildPath(tDir, "resources\\app.asar")
  If Not fso.FileExists(tExe) Then Exit Function
  If Not fso.FileExists(tAsar) Then Exit Function
  Set f = fso.GetFile(tAsar)
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If
  If CDbl(f.Size) < 1000000 Then Exit Function
  IsTargetInstallComplete = True
  Err.Clear
End Function

Sub RemoveDirWithRenameFallback(dirPath)
  On Error Resume Next
  Err.Clear
  If Not fso.FolderExists(dirPath) Then Exit Sub
  If IsJunction(dirPath) Then Exit Sub
  shell.Run "cmd.exe /d /c rd /s /q """ & dirPath & """", 0, True
  If fso.FolderExists(dirPath) Then
    If Not IsJunction(dirPath) Then
      Dim orphanShell
      orphanShell = dirPath & ".orphaned_" & CStr(CLng(Timer * 100))
      shell.Run "cmd.exe /d /c move """ & dirPath & """ """ & orphanShell & """", 0, True
      If fso.FolderExists(orphanShell) Then
        shell.Run "cmd.exe /d /c rd /s /q """ & orphanShell & """", 0, False
      End If
    End If
  End If
  Err.Clear
End Sub

Sub RepairJunctionIfNeeded()
  On Error Resume Next
  Err.Clear
  Dim tDir, retry, partialShell
  tDir = ReadTextFile(junctionFile)
  If tDir = "" Then Exit Sub
  If LCase(tDir) = LCase(defaultAgDir) Then Exit Sub
  If Not fso.FolderExists(tDir) Then Exit Sub

  If Not fso.FolderExists(defaultAgDir) Then
    shell.Run "cmd.exe /d /c mklink /J """ & defaultAgDir & """ """ & tDir & """", 0, True
    If IsJunction(defaultAgDir) Then
      Call WriteVbsLog("Restored missing NTFS Directory Junction: " & defaultAgDir & " -> " & tDir)
    End If
    Err.Clear
    Exit Sub
  End If
  If IsJunction(defaultAgDir) Then Exit Sub

  partialShell = False
  If Not fso.FileExists(fso.BuildPath(defaultAgDir, "Antigravity.exe")) Or Not fso.FileExists(fso.BuildPath(defaultAgDir, "resources\\app.asar")) Then
    If IsTargetInstallComplete(tDir) Then
      partialShell = True
    End If
  End If

  If IsAppRunning() Then
    Call CleanupOrphanedSidecarsIfMainExited()
  End If
  If IsAppRunning() Then Exit Sub

  If Not partialShell Then
    If Not IsInstallComplete() Then Exit Sub
    Call WaitForStableAsar()
    If IsAppRunning() Then
      Call CleanupOrphanedSidecarsIfMainExited()
    End If
    If IsAppRunning() Then Exit Sub
    If Not IsInstallComplete() Then Exit Sub
    Call WriteVbsLog("Detected overwritten Junction directory. Restoring " & defaultAgDir & " -> " & tDir)
  Else
    Call WriteVbsLog("Detected partial shell directory. Restoring Junction: " & defaultAgDir & " -> " & tDir)
  End If

  For retry = 1 To 15
    If IsJunction(defaultAgDir) Then Exit For
    If fso.FolderExists(defaultAgDir) Then
      shell.Run "robocopy.exe """ & defaultAgDir & """ """ & tDir & """ /E /MOVE /XF app.asar.old app.asar.old.* app.asar.tmp.* *.evictprobe* *.testmove /R:2 /W:1 /MT:8 /NFL /NDL /NJH /NJS", 0, True
      Call RemoveDirWithRenameFallback(defaultAgDir)
    End If
    If Not fso.FolderExists(defaultAgDir) Then
      shell.Run "cmd.exe /d /c mklink /J """ & defaultAgDir & """ """ & tDir & """", 0, True
    End If
    If IsJunction(defaultAgDir) Then
      Call WriteVbsLog("Successfully restored NTFS Directory Junction: " & defaultAgDir & " -> " & tDir)
      Exit For
    End If
    WScript.Sleep 300
  Next
  Err.Clear
End Sub`;
}

/**
 * 生成软件内自动更新同步串行代理 update_runner.vbs
 */
function generateUpdateRunnerVbs() {
  return `' Antigravity Harness Stats v${core.EXT_VERSION} - Update Transaction Runner (update_runner.vbs)
Option Explicit
On Error Resume Next

Dim fso, shell, appData, localAppData, userProfile, hsDir, defaultAgDir, agDir, agInstallDirFile, asarPath, deployJsPath, stateFile, junctionFile
Dim taskFile, runnerLockFile, vbsTxnLockFile, daemonLockFile, autoHealVbs, logFile, daemonJs
Dim agExe, lsExeV2, lsExeV1, uninstExe, runnerLockStream, vbsTxnLockStream, lockTry

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

appData = shell.ExpandEnvironmentStrings("%APPDATA%")
localAppData = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
userProfile = shell.ExpandEnvironmentStrings("%USERPROFILE%")
hsDir = fso.BuildPath(appData, "AntigravityHarnessStats")
defaultAgDir = fso.BuildPath(localAppData, "Programs\\Antigravity")
agInstallDirFile = fso.BuildPath(hsDir, "ag_install_dir.txt")
agDir = defaultAgDir
stateFile = fso.BuildPath(hsDir, "patched_state.txt")
junctionFile = fso.BuildPath(hsDir, "junction_target.txt")
taskFile = fso.BuildPath(hsDir, "update_task.txt")
runnerLockFile = fso.BuildPath(hsDir, "runner.lock")
vbsTxnLockFile = fso.BuildPath(shell.ExpandEnvironmentStrings("%TEMP%"), "antigravity_vbs_txn.lock")
daemonLockFile = fso.BuildPath(hsDir, "daemon.lock")
autoHealVbs = fso.BuildPath(hsDir, "harness_guardian.vbs")
logFile = fso.BuildPath(hsDir, "auto_heal.log")
daemonJs = fso.BuildPath(hsDir, "auto-heal-daemon.js")

If fso.FolderExists(hsDir) Then
  shell.CurrentDirectory = hsDir
End If

For lockTry = 1 To 12
  Err.Clear
  Set runnerLockStream = fso.OpenTextFile(runnerLockFile, 8, True)
  If Err.Number = 0 Then Exit For
  WScript.Sleep 200
Next
If Err.Number <> 0 Then
  WScript.Quit 0
End If

For lockTry = 1 To 60
  Err.Clear
  Set vbsTxnLockStream = fso.OpenTextFile(vbsTxnLockFile, 8, True)
  If Err.Number = 0 Then Exit For
  WScript.Sleep 200
Next
If Err.Number <> 0 Then
  runnerLockStream.Close
  WScript.Quit 0
End If

${generateSharedVbsHelpers()}

Call RefreshAgPaths()

Sub ExecuteUpdateTransaction()
  On Error Resume Next
  Err.Clear
  Dim rawTask, lines, lineCount, installerExe, shouldRelaunch, extraArgs, waitTick, instCmd, instExitCode, cleanEnv

  rawTask = ReadTextFile(taskFile)
  If rawTask = "" Then Exit Sub

  rawTask = Replace(rawTask, vbCrLf, vbLf)
  rawTask = Replace(rawTask, vbCr, vbLf)
  lines = Split(rawTask, vbLf)
  lineCount = UBound(lines)

  installerExe = ""
  shouldRelaunch = "1"
  extraArgs = ""

  If lineCount >= 0 Then installerExe = Trim(lines(0))
  If lineCount >= 1 Then
    If Trim(lines(1)) = "0" Then shouldRelaunch = "0"
  End If
  If lineCount >= 2 Then extraArgs = Trim(lines(2))

  For waitTick = 1 To 80
    If Not IsAppRunning() Then Exit For
    If waitTick = 6 Then
      Call CleanupOrphanedSidecarsIfMainExited()
      If Not IsAppRunning() Then Exit For
    End If
    WScript.Sleep 250
  Next
  If IsAppRunning() Then
    Call CleanupOrphanedSidecarsIfMainExited()
  End If
  If IsAppRunning() Then
    shell.Run "taskkill.exe /IM Antigravity.exe /T /F", 0, True
    shell.Run "taskkill.exe /IM language_server.exe /T /F", 0, True
    shell.Run "taskkill.exe /IM language_server_windows_x64.exe /T /F", 0, True
    For waitTick = 1 To 20
      If Not IsAppRunning() Then Exit For
      WScript.Sleep 250
    Next
  End If
  WScript.Sleep 350

  If installerExe <> "" Then
    If UCase(installerExe) <> "SKIP_INSTALL" Then
      If fso.FileExists(installerExe) Then
        instCmd = """" & installerExe & """ --updated /S"
        If extraArgs <> "" Then
          instCmd = instCmd & " " & extraArgs
        End If
        Call WriteVbsLog("[UpdateRunner] Running silent update: " & instCmd)
        instExitCode = shell.Run(instCmd, 0, True)
        Call WriteVbsLog("[UpdateRunner] Silent update finished with code: " & CStr(instExitCode))
        Call RefreshAgPaths()
        For waitTick = 1 To 120
          If Not IsFileLocked(installerExe) Then
            If Not IsFileLocked(uninstExe) Then Exit For
          End If
          WScript.Sleep 400
        Next
        Call WaitForStableAsar()
      End If
    End If
  End If

  If IsAppRunning() Then
    Call CleanupOrphanedSidecarsIfMainExited()
  End If
  Call RepairJunctionIfNeeded()
  Call RefreshAgPaths()
  Call RunNodeHealOnce("--offline-update")

  If fso.FileExists(taskFile) Then fso.DeleteFile taskFile, True
  Err.Clear

  Set cleanEnv = shell.Environment("Process")
  cleanEnv.Remove "ELECTRON_RUN_AS_NODE"
  cleanEnv.Remove "ANTIGRAVITY_PATCH_NO_PAUSE"
  Err.Clear

  If shouldRelaunch = "1" Then
    If fso.FileExists(agExe) Then
      Call WriteVbsLog("[UpdateRunner] Launching updated Antigravity.exe")
      If fso.FolderExists(userProfile) Then
        shell.CurrentDirectory = userProfile
      End If
      shell.Run """" & agExe & """ --updated", 1, False
      If fso.FolderExists(hsDir) Then
        shell.CurrentDirectory = hsDir
      End If
    End If
  End If

  If fso.FileExists(autoHealVbs) Then
    If Not IsFileLocked(daemonLockFile) Then
      shell.Run "wscript.exe //B """ & autoHealVbs & """", 0, False
    End If
  End If
  Err.Clear
End Sub

Call ExecuteUpdateTransaction()
vbsTxnLockStream.Close
runnerLockStream.Close
WScript.Quit 0
`;
}

/**
 * 生成后台常驻静默巡检脚本 harness_guardian.vbs
 * 性能优化：稳态 2500ms 纯元数据低功耗巡检（CPU 0.00%）；感知安装包或目录变动瞬间切入 350ms 高敏战备模式！
 */
function generateAutoHealVbs() {
  return `' Antigravity Harness Stats v${core.EXT_VERSION} - High-Responsiveness Low-Power Auto-Heal Guardian (harness_guardian.vbs)
Option Explicit
On Error Resume Next

Dim fso, shell, appData, localAppData, hsDir, zhDir, defaultAgDir, agDir, agInstallDirFile, asarPath, deployJsPath, stateFile, guardianStateFile, verifiedCdpFile, devToolsPortFile, junctionFile, liveHookFile
Dim lockFile, runnerLockFile, zhRunnerLockFile, vbsTxnLockFile, logFile, daemonJs, agExe, lsExeV2, lsExeV1, uninstExe
Dim lockStream, expectedSize, guardianSize, currentSize, currentStamp, lastAsarStamp, lastLiveAuditKey, needHeal, needLiveAudit, targetDir, lastFailSize, failCount
Dim rawPortSig, normPortSig, desiredCdpSig, verifiedCdpSig, verifyFailSig, verifyFailCount
Dim loopTarget, loopSleepMs, stableCycles

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

appData = shell.ExpandEnvironmentStrings("%APPDATA%")
localAppData = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
hsDir = fso.BuildPath(appData, "AntigravityHarnessStats")
zhDir = fso.BuildPath(appData, "AntigravityChinesePatch")
defaultAgDir = fso.BuildPath(localAppData, "Programs\\Antigravity")
agInstallDirFile = fso.BuildPath(hsDir, "ag_install_dir.txt")
agDir = defaultAgDir
stateFile = fso.BuildPath(hsDir, "patched_state.txt")
guardianStateFile = fso.BuildPath(hsDir, "guardian_state.txt")
verifiedCdpFile = fso.BuildPath(hsDir, "verified_cdp.txt")
devToolsPortFile = fso.BuildPath(appData, "Antigravity\\DevToolsActivePort")
junctionFile = fso.BuildPath(hsDir, "junction_target.txt")
liveHookFile = fso.BuildPath(hsDir, "live_main_hook.json")
lockFile = fso.BuildPath(hsDir, "daemon.lock")
runnerLockFile = fso.BuildPath(hsDir, "runner.lock")
zhRunnerLockFile = fso.BuildPath(zhDir, "runner.lock")
vbsTxnLockFile = fso.BuildPath(shell.ExpandEnvironmentStrings("%TEMP%"), "antigravity_vbs_txn.lock")
logFile = fso.BuildPath(hsDir, "auto_heal.log")
daemonJs = fso.BuildPath(hsDir, "auto-heal-daemon.js")
lastFailSize = ""
failCount = 0
lastAsarStamp = ""
lastLiveAuditKey = ""
verifyFailSig = ""
verifyFailCount = 0
stableCycles = 0

If fso.FolderExists(hsDir) Then
  shell.CurrentDirectory = hsDir
End If

Err.Clear
Set lockStream = fso.OpenTextFile(lockFile, 8, True)
If Err.Number <> 0 Then
  WScript.Quit 0
End If

${generateSharedVbsHelpers()}

Function NormalizeSig(rawText)
  On Error Resume Next
  Err.Clear
  Dim s
  s = Replace(Trim(rawText), vbCrLf, "|")
  s = Replace(s, vbCr, "|")
  s = Replace(s, vbLf, "|")
  NormalizeSig = s
  Err.Clear
End Function

Function IsLiveHookOutdated()
  On Error Resume Next
  Err.Clear
  IsLiveHookOutdated = False
  If Not fso.FileExists(liveHookFile) Then
    IsLiveHookOutdated = True
    Exit Function
  End If
  If fso.FileExists(asarPath) Then
    Dim fA, fH
    Set fA = fso.GetFile(asarPath)
    Set fH = fso.GetFile(liveHookFile)
    If Err.Number = 0 Then
      If fH.DateLastModified < fA.DateLastModified Then
        IsLiveHookOutdated = True
      End If
    End If
  End If
  Err.Clear
End Function

Sub RunCheckCycle()
  On Error Resume Next
  Err.Clear
  Dim healLockStream, vbsTxnStream, liveAuditKey
  If IsFileLocked(runnerLockFile) Then Exit Sub
  If IsFileLocked(zhRunnerLockFile) Then Exit Sub
  If IsFileLocked(vbsTxnLockFile) Then Exit Sub

  Call RefreshAgPaths()

  ' High-alert backoff while manual/auto installer is actively writing files
  If IsManualInstallerActive() Then
    stableCycles = 0
    Exit Sub
  End If

  ' Case 1: Only restore missing Junction immediately; defer non-empty directory migration until after Patch-First
  targetDir = ReadTextFile(junctionFile)
  If targetDir <> "" And fso.FolderExists(targetDir) Then
    If LCase(targetDir) <> LCase(defaultAgDir) Then
      If Not fso.FolderExists(defaultAgDir) Then
        Err.Clear
        Set vbsTxnStream = fso.OpenTextFile(vbsTxnLockFile, 8, True)
        If Err.Number = 0 Then
          stableCycles = 0
          Call RunNodeHealOnce("--live")
          vbsTxnStream.Close
        End If
        Err.Clear
        Exit Sub
      End If
    End If
  End If

  If Not IsInstallComplete() Then Exit Sub

  needHeal = False
  currentSize = GetAsarSize()
  currentStamp = GetAsarStamp()
  expectedSize = ReadTextFile(stateFile)
  guardianSize = ReadTextFile(guardianStateFile)

  If currentSize <> "" Then
    If expectedSize = "" Or currentSize <> expectedSize Or guardianSize = "" Or currentSize <> guardianSize Then
      needHeal = True
    ElseIf lastAsarStamp <> "" And currentStamp <> "" And currentStamp <> lastAsarStamp Then
      needHeal = True
    End If
  End If

  If Not fso.FileExists(deployJsPath) Then
    needHeal = True
  End If

  If needHeal Then
    stableCycles = 0
    If currentSize <> "" And currentSize = lastFailSize And failCount >= 8 Then
      WScript.Sleep 6000
    Else
      Call WaitForStableAsar()
      If Not IsManualInstallerActive() And Not IsFileLocked(runnerLockFile) And Not IsFileLocked(zhRunnerLockFile) And Not IsFileLocked(vbsTxnLockFile) Then
        If IsInstallComplete() Then
          Err.Clear
          Set vbsTxnStream = fso.OpenTextFile(vbsTxnLockFile, 8, True)
          If Err.Number = 0 Then
            Call WriteVbsLog("Detected update or missing script (AsarSize=" & currentSize & "). Triggering Patch-First heal...")
            Call RunNodeHealOnce("--live")
            vbsTxnStream.Close
            Err.Clear
            expectedSize = ReadTextFile(stateFile)
            guardianSize = ReadTextFile(guardianStateFile)
            currentSize = GetAsarSize()
            currentStamp = GetAsarStamp()
            If currentSize <> "" And currentSize = expectedSize And currentSize = guardianSize And fso.FileExists(deployJsPath) Then
              lastFailSize = ""
              failCount = 0
              lastAsarStamp = currentStamp
              lastLiveAuditKey = currentStamp & "|running"
            Else
              If lastFailSize = currentSize Then
                failCount = failCount + 1
              Else
                lastFailSize = currentSize
                failCount = 1
              End If
            End If
          End If
        End If
      End If
    End If
    Err.Clear
    Exit Sub
  End If

  If lastAsarStamp = "" And currentStamp <> "" Then
    lastAsarStamp = currentStamp
  End If

  ' Case 2: Post-patch Junction restoration when app is not running
  If targetDir <> "" And fso.FolderExists(targetDir) Then
    If LCase(targetDir) <> LCase(defaultAgDir) Then
      If fso.FolderExists(defaultAgDir) And Not IsJunction(defaultAgDir) Then
        stableCycles = 0
        Err.Clear
        Set vbsTxnStream = fso.OpenTextFile(vbsTxnLockFile, 8, True)
        If Err.Number = 0 Then
          If IsAppRunning() Then
            Call CleanupOrphanedSidecarsIfMainExited()
          End If
          If Not IsAppRunning() Then
            Err.Clear
            Set healLockStream = fso.OpenTextFile(runnerLockFile, 8, True)
            If Err.Number = 0 Then
              Call RepairJunctionIfNeeded()
              healLockStream.Close
            End If
          End If
          vbsTxnStream.Close
        End If
        Err.Clear
      End If
    End If
  End If

  ' Case 3: Cross-daemon live hook verification (catches cold-start unpatched instance even if companion patched disk first)
  If IsAppRunning() Then
    If IsLiveHookOutdated() Then
      liveAuditKey = currentStamp & "|running"
      If liveAuditKey <> lastLiveAuditKey Then
        lastLiveAuditKey = liveAuditKey
        Err.Clear
        Set vbsTxnStream = fso.OpenTextFile(vbsTxnLockFile, 8, True)
        If Err.Number = 0 Then
          Call RunNodeHealOnce("--live")
          vbsTxnStream.Close
        End If
        Err.Clear
      End If
    End If
  Else
    lastLiveAuditKey = ""
  End If

  ' Case 4: Optional CDP verification only when DevToolsActivePort actually exists
  If fso.FileExists(devToolsPortFile) Then
    If IsAppRunning() Then
      rawPortSig = ReadTextFile(devToolsPortFile)
      normPortSig = NormalizeSig(rawPortSig)
      If normPortSig <> "" Then
        desiredCdpSig = "${core.EXT_VERSION}|" & normPortSig
        verifiedCdpSig = ReadTextFile(verifiedCdpFile)
        If desiredCdpSig <> verifiedCdpSig Then
          If desiredCdpSig <> verifyFailSig Or verifyFailCount < 3 Then
            WScript.Sleep 900
            If IsAppRunning() And Not IsFileLocked(runnerLockFile) And Not IsFileLocked(zhRunnerLockFile) And Not IsFileLocked(vbsTxnLockFile) Then
              Call RunNodeHealOnce("--verify-live")
              verifiedCdpSig = ReadTextFile(verifiedCdpFile)
              If verifiedCdpSig = desiredCdpSig Then
                verifyFailSig = ""
                verifyFailCount = 0
              Else
                If verifyFailSig = desiredCdpSig Then
                  verifyFailCount = verifyFailCount + 1
                Else
                  verifyFailSig = desiredCdpSig
                  verifyFailCount = 1
                End If
              End If
            End If
          End If
        End If
      End If
    End If
  End If

  If stableCycles < 100 Then
    stableCycles = stableCycles + 1
  End If
  Err.Clear
End Sub

Call RunCheckCycle()

Do
  ' Adaptive low-power sleep: 350ms high-alert during boot/installer/update, 2500ms lightweight metadata check once stable
  If IsManualInstallerActive() Then
    stableCycles = 0
    loopSleepMs = 350
  ElseIf stableCycles >= 8 Then
    loopSleepMs = 2500
  Else
    loopSleepMs = 450
  End If
  loopTarget = ReadTextFile(junctionFile)
  If loopTarget <> "" Then
    If LCase(loopTarget) <> LCase(defaultAgDir) Then
      If Not IsJunction(defaultAgDir) And fso.FolderExists(loopTarget) Then
        loopSleepMs = 600
      End If
    End If
  End If
  WScript.Sleep loopSleepMs
  Call RunCheckCycle()
Loop
`;
}

module.exports = {
  generateSharedVbsHelpers,
  generateUpdateRunnerVbs,
  generateAutoHealVbs
};
