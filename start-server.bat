@echo off
title Local Claude Continuity Bridge (127.0.0.1:47800)
cd /d "%~dp0server"
node server.js
pause
