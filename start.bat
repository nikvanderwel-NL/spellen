@echo off
title Spellen - Lokale Server
cd /d "%~dp0"
echo Spellen-server wordt gestart (Fake Artist en 30 Seconds)...
echo (Codewijzigingen worden automatisch herladen.)
node --env-file-if-exists=.env --watch server.js
pause
