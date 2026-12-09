@echo off
cd /d "%~dp0"
echo [OmniFuse Agent Studio] Starting local AI Agent on http://127.0.0.1:4180/ ...
start "" http://127.0.0.1:4180/
"C:\Program Files\nodejs\node.exe" "%~dp0src\server.mjs"
pause
