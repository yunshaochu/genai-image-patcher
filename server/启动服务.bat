@echo off
cd /d %~dp0
rem 优先用项目专属 venv（server\.venv，含 diffusers/transformers 5.x，FLUX 擦除需要）。
rem 没有就回落到 anaconda base —— 那时 /health 的 flux.available 为 false，
rem FLUX 引擎不可用，本地擦除照常工作。
set "PY=%~dp0.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=D:\developTool\anaconda3\python.exe"
if not exist "%PY%" set "PY=python"
echo Starting BananaChange unified backend on http://0.0.0.0:5001 ...
"%PY%" app.py
pause
