@echo off
setlocal
set "PYTHON_CMD="
where py >nul 2>nul
if not errorlevel 1 (
    set "PYTHON_CMD=py -3"
) else (
    where python >nul 2>nul
    if not errorlevel 1 (
        set "PYTHON_CMD=python"
    ) else (
        where python3 >nul 2>nul
        if not errorlevel 1 set "PYTHON_CMD=python3"
    )
)
if "%PYTHON_CMD%"=="" (
    echo QS-VC operator setup requires Python 3.8+ on this computer. >&2
    pause
    exit /b 1
)
%PYTHON_CMD% "%~dp0setup.py" %*
set "RC=%errorlevel%"
if "%~1"=="" pause
exit /b %RC%
