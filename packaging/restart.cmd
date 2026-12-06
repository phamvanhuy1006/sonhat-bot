@echo off
chcp 65001 >nul
net session >nul 2>&1
if %errorlevel% neq 0 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
echo Dang khoi dong lai Sơ Nhất...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Stop-ScheduledTask -TaskName 'SoNhat Bot' -ErrorAction SilentlyContinue; Get-Process SoNhat -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 3; Start-ScheduledTask -TaskName 'SoNhat Bot'"
echo Xong. Mo "Sơ Nhất - Trang thai" de kiem tra sau ~1 phut.
pause
