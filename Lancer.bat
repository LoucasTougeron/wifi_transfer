@echo off
title Wi-Fi Transfer
cd /d "%~dp0"
python server.py %*
if errorlevel 1 pause
