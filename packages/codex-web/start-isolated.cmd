@echo off
setlocal
chcp 65001 >nul
set "launcher=%LOCALAPPDATA%\Programs\Codex Web GPT\Codex Web GPT.exe"
if not exist "%launcher%" (
  echo 未找到 Codex Web GPT，请先安装启动器。
  pause
  exit /b 1
)
tasklist /FI "IMAGENAME eq Codex Web GPT.exe" /NH | findstr /I /L /C:"Codex Web GPT.exe" >nul
if not errorlevel 1 (
  echo 已有 Codex Web GPT 实例。请先自行退出该启动器，再双击此脚本。无需退出 Codex 或 Ego-Lite。
  pause
  exit /b 1
)
if not defined CODEX_CHATGPT_WEB_HOME set "CODEX_CHATGPT_WEB_HOME=%USERPROFILE%\.codex-chatgpt-web"
set "CODEX_HOME=%CODEX_CHATGPT_WEB_HOME%\codex-home-magpie"
start "" "%launcher%"
