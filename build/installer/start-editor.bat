@echo off
setlocal
cd /d "%~dp0editor" || (
  echo [SubFabric] 找不到 editor 目录: "%~dp0editor"
  pause
  exit /b 1
)
set "SF_PORT=%PORT%"
if "%SF_PORT%"=="" set "SF_PORT=8321"
rem 校验端口占用身份：若已是 SubFabric 实例则直接打开浏览器；若被未知进程占用则拒绝强杀并报错退出
powershell -NoProfile -NonInteractive -Command "$p=$env:SF_PORT; if ($p -notmatch '^\d+$' -or [int]$p -lt 1 -or [int]$p -gt 65535) { exit 3 }; try { $r = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $p + '/api/version') -TimeoutSec 1; if ($r.version) { exit 10 } } catch {}; $c = New-Object System.Net.Sockets.TcpClient; try { $ar = $c.BeginConnect('127.0.0.1', [int]$p, $null, $null); if ($ar.AsyncWaitHandle.WaitOne(300, $false) -and $c.Connected) { exit 20 } } catch {} finally { $c.Close() }; exit 0"
set "PROBE=%ERRORLEVEL%"
if "%PROBE%"=="3" (
  echo [SubFabric] 无效端口 PORT=%SF_PORT%
  pause
  exit /b 1
)
if "%PROBE%"=="10" (
  start "" "http://127.0.0.1:%SF_PORT%/"
  exit /b 0
)
if "%PROBE%"=="20" (
  echo [SubFabric] 端口 %SF_PORT% 已被其他程序占用，未强行结束该进程；请设置 PORT 环境变量后重试。
  pause
  exit /b 1
)
rem 等待服务就绪后再打开浏览器（最多 15 秒）
start "" /B powershell -NoProfile -NonInteractive -Command "$p=$env:SF_PORT; for ($i=0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 250; try { $r = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $p + '/api/version') -TimeoutSec 1; if ($r.version) { Start-Process ('http://127.0.0.1:' + $p + '/'); break } } catch {} }"
node server.js
pause
