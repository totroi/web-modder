import type { OsBrand } from '@web-modder/core';

export interface HelperLauncherScript {
  fileName: string;
  mimeType: string;
  content: string;
  runInstructions: string[];
}

function sanitizeOrigin(rawOrigin: string): string {
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // Fall back to safe localhost origin
  }
  return 'http://localhost:5173';
}

export function buildHelperLauncherScript(
  osBrand: OsBrand,
  options: { webOrigin: string; port?: number }
): HelperLauncherScript {
  const origin = sanitizeOrigin(options.webOrigin);
  const port = options.port ?? 8765;

  if (osBrand === 'windows') {
    const content = [
      '@echo off',
      'setlocal',
      'title WebModder Companion Helper',
      'echo ======================================================',
      'echo   WebModder Companion Helper Launcher (Windows)',
      'echo ======================================================',
      'where node >nul 2>nul',
      'if errorlevel 1 (',
      '  echo.',
      '  echo [!] Node.js is needed to run the local USB Helper.',
      '  echo     Install the LTS version from: https://nodejs.org/',
      '  echo     Then double-click this file again.',
      '  pause',
      '  exit /b 1',
      ')',
      'if exist "packages\\bridge\\dist\\cli.js" (',
      `  node packages\\bridge\\dist\\cli.js --port ${port} --allow-origin "${origin}" --open-web "${origin}" --open`,
      ') else (',
      `  npx --yes @web-modder/bridge --port ${port} --allow-origin "${origin}" --open-web "${origin}" --open`,
      ')',
      'pause',
      ''
    ].join('\r\n');

    return {
      fileName: 'Start-WebModder-Helper.bat',
      mimeType: 'application/x-msdos-program',
      content,
      runInstructions: [
        'Save this file anywhere on your Windows PC (for example, your Downloads folder or WebModder folder).',
        'Double-click "Start-WebModder-Helper.bat" — it starts the Helper and re-opens WebModder already paired!',
        'If Windows Defender asks "More info -> Run anyway", click Run anyway (you can open the file in Notepad first to read every line).'
      ]
    };
  }

  if (osBrand === 'macos') {
    const content = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'echo "======================================================"',
      'echo "  WebModder Companion Helper Launcher (macOS)"',
      'echo "======================================================"',
      'echo "# Tip: For Allwinner F133 / Melis car screens in USB Recovery mode, install xfel (https://github.com/xboot/xfel)"',
      'if ! command -v node >/dev/null 2>&1; then',
      '  echo ""',
      '  echo "[!] Node.js is needed to run the local USB Helper."',
      '  echo "    Install Node.js from https://nodejs.org/ or run: brew install node"',
      '  exit 1',
      'fi',
      'if [ -f "packages/bridge/dist/cli.js" ]; then',
      `  node packages/bridge/dist/cli.js --port ${port} --allow-origin "${origin}" --open-web "${origin}" --open`,
      'else',
      `  npx --yes @web-modder/bridge --port ${port} --allow-origin "${origin}" --open-web "${origin}" --open`,
      'fi',
      ''
    ].join('\n');

    return {
      fileName: 'Start-WebModder-Helper.command',
      mimeType: 'text/x-shellscript',
      content,
      runInstructions: [
        'Save "Start-WebModder-Helper.command" to your Downloads or WebModder folder.',
        'Open Terminal once and run: chmod +x ~/Downloads/Start-WebModder-Helper.command',
        'Double-click the file to start the Helper and automatically open WebModder already paired!'
      ]
    };
  }

  const content = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'echo "======================================================"',
    'echo "  WebModder Companion Helper Launcher (Linux)"',
    'echo "======================================================"',
    'if ! command -v node >/dev/null 2>&1; then',
    '  echo ""',
    '  echo "[!] Node.js is needed. Install Node.js 22+ from https://nodejs.org/ or your distro package manager."',
    '  exit 1',
    'fi',
    'if [ -f "packages/bridge/dist/cli.js" ]; then',
    `  node packages/bridge/dist/cli.js --port ${port} --allow-origin "${origin}" --open-web "${origin}" --open`,
    'else',
    `  npx --yes @web-modder/bridge --port ${port} --allow-origin "${origin}" --open-web "${origin}" --open`,
    'fi',
    ''
  ].join('\n');

  return {
    fileName: 'start-webmodder-helper.sh',
    mimeType: 'text/x-shellscript',
    content,
    runInstructions: [
      'Save "start-webmodder-helper.sh" and make it executable: chmod +x start-webmodder-helper.sh',
      'Run ./start-webmodder-helper.sh — it will start the Helper and open WebModder already paired.'
    ]
  };
}
