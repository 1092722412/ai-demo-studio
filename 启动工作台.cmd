@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node.exe >nul 2>&1
if errorlevel 1 goto node_failed
node.exe -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)"
if errorlevel 1 goto node_failed
where npm.cmd >nul 2>&1
if errorlevel 1 goto npm_failed
if not exist node_modules\vite\package.json goto dependencies
node.exe --input-type=module -e "try { import.meta.resolve('@agentclientprotocol/codex-acp'); await import('@earendil-works/pi-coding-agent') } catch { process.exitCode = 1 }"
if not errorlevel 1 goto build

:dependencies
call npm ci --no-audit --no-fund
if errorlevel 1 goto install_failed

:build
call npm run build
if errorlevel 1 goto build_failed
set DEMO_STUDIO_OPEN=1
node.exe --experimental-sqlite server/studio.mjs
if errorlevel 1 goto failed
exit /b 0

:node_failed
echo 需要 Node.js 22.19 或更高版本。安装或升级后重新打开启动脚本。
goto failed

:npm_failed
echo 未找到 npm。请检查 Node.js 安装是否包含 npm，以及 PATH 是否已生效。
goto failed

:install_failed
echo 依赖安装失败。请查看上方 npm ci 的报错，确认能访问报错中列出的依赖下载地址后重试。
goto failed

:build_failed
echo 工作台构建失败。请保留上方 npm run build 的错误信息。

:failed
pause
exit /b 1
