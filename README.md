# WebModder

WebModder is a personal, web-hosted USB device capture, hardware-constraint extraction, export, and fail-closed deployment studio (with an optional local Node.js Companion Bridge daemon) built for user-owned USB devices such as third-party CarPlay / Android Auto car head-units and embedded media players.

---

## Key Capabilities

1. **Cross-Platform Environment Detection & 1-Click Companion Bridge**
   - Detects OS, browser family, Secure Context, WebUSB, WebSerial, and WebHID availability at runtime.
   - Connects directly in supported browsers, via **1-Click Helper Launcher scripts** (`.bat` / `.command` / `.sh` with `--open-web --open` fragment auto-pairing), **Android ADB over Wi-Fi**, or **Offline Firmware / USB Flash Drive Mode** (`ISPBOOOT.BIN`, `update.img`, `.apk`, `.zip`).
   - Includes a 60-second **Head-Unit Identifier Wizard** and built-in **Practice Mode** (`?demo=1`) so anyone can explore every step without hardware risk.
2. **Real-Hardware Identification, Software/Firmware Capture & Hardware Limits**
   - Supports direct WebUSB (`fastboot`, `allwinner-fel`, `usb-dfu`), Companion Bridge (`adb` USB/Wi-Fi APK pull/install + `wm size`/`wm density` display reading, `sunxi-fel spiflash-read/write`, `rkdeveloptool ppt/rl/wl`, `fastboot`, `dfu-util`), and offline firmware containers (`ISPBOOOT.BIN`, `IMAGEWTY`/`MELIS`, `SquashFS`, `.apk`/`.zip`).
   - Packages verified hardware limits (`hardware-constraints.json`, `device-profile.json`, `capture-manifest.json`).
3. **AI-Ready Workspace Export, Auto-Repack & Before/After Diff**
   - Downloads a drop-in AI project `.zip` containing `AI_BRIEF.md`, `AGENTS.md`, `repack-manifest.json`, untouched `artifacts/` backups, and unpacked `editable/` files (`.zip`/`.apk` contents, UTF-8/JSON configs, and embedded PNG/JSON/INI/ZIP binary slots), plus a 1-click **Copy Starter Prompt** tailored to your hardware.
   - Drop your AI’s modified `.zip` back into WebModder for automatic repacking, hardware-limit validation, and a clear Before/After file diff.
4. **Fail-Closed Pre-Deployment Validation & USB / Flash-Drive Install**
   - Verifies modified builds against `hardware-constraints.json` (`maxBytes`, `maxSlotBytes`, erase-block/page alignment, magic headers, SHA-256, and verified backups), flashes over USB/ADB with post-write verification, or saves ready-to-plug **FAT32 USB Flash Drive** update files (`ISPBOOOT.BIN` / `update.img`) with step-by-step car install instructions.

---

## Cross-Platform Browser Capability Matrix

| Platform / Browser | WebUSB | WebSerial | Direct USB Support | Recommended Mode |
|---|---|---|---|---|
| **Windows — Chrome / Edge (Chromium)** | Yes | Yes | `full` (driver-dependent) | Direct WebUSB/WebSerial when WinUSB is bound, or **Companion Bridge** when vendor kernel drivers block browser access |
| **macOS — Chrome / Edge (Chromium)** | Yes | Yes | `full` | Direct WebUSB/WebSerial or **Companion Bridge** for CLI tools (`fastboot`, `adb`, `dfu-util`, `sunxi-fel`) |
| **Linux — Chrome / Edge (Chromium)** | Yes | Yes | `full` | Direct WebUSB/WebSerial (with `udev` rules) or **Companion Bridge** |
| **Android — Chrome (Chromium)** | Yes | No | `full` (USB OTG, no WebSerial) | Direct WebUSB over USB OTG (`fastboot`, `allwinner-fel`, `usb-dfu`), or local `.zip` / Google Drive bundle workflow |
| **Desktop — Firefox / Safari** | No | No | `unsupported` | **Companion Bridge** on desktop, or switch to a Chromium browser |
| **iOS / iPadOS — Safari / WebKit** | No | No | `unsupported` | Capture on desktop with Chromium or Companion Bridge; use mobile browser to inspect/download/upload `.zip` bundles |
| **Any Browser — Non-Secure HTTP (`!isSecureContext`)** | No | No | `unsupported` | Serve over `https://` or `http://localhost` / `http://127.0.0.1` |

> **Important Mixed Content Note:** Desktop browsers allow an `https://`-hosted WebModder site to connect to the Companion Bridge on loopback `http://127.0.0.1:8765` using Private Network Access (PNA). Mobile browsers visiting an `https://` site cannot connect to `http://<lan-ip>:8765` due to browser Mixed Content restrictions. See [docs/bridge-setup.md](docs/bridge-setup.md) for details.

---

## Prerequisites & Local Setup

- **Node.js**: `>= 22` (tested on Node v24) and `npm`
- Optional host CLI tools for physical USB bridge operations: `adb`, `fastboot`, `dfu-util`, `sunxi-fel`, `rkdeveloptool`

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Environment (Optional)
```bash
cp .env.example .env.local
```
Edit `.env.local` if you want to prefill `VITE_GOOGLE_CLIENT_ID` or customize `VITE_BRIDGE_DEFAULT_URL` (`http://127.0.0.1:8765`).

### 3. Run Locally
- **Start the Web App (Vite dev server):**
  ```bash
  npm run dev
  ```
  Open `http://localhost:5173` (or `http://localhost:5173/?demo=1` to jump directly into the Simulated Device Lab).

- **Build All Workspaces & Start the Companion Bridge:**
  ```bash
  npm run build
  npm run bridge -- --port 8765
  ```
  For hardware-free testing with simulated devices over the real bridge WebSocket/HTTP server:
  ```bash
  node packages/bridge/dist/cli.js --port 8765 --simulate
  ```
  Copy the generated pairing token printed in stdout (or pass `--token <your-token>`) and paste it into the WebModder **Companion Bridge** panel.

### 4. Build, Typecheck & Test Commands
```bash
npm run typecheck   # TypeScript check across core, bridge, and web
npm run build       # Build @web-modder/core, @web-modder/bridge, and @web-modder/web
npm test            # Run Vitest unit & integration suites across all workspaces
npm run test:e2e    # Run Playwright full-stack E2E tests
npm run preview     # Preview the built static web app locally
```

---

## Free Web Hosting Deployment

WebModder builds to a pure static SPA in `apps/web/dist` and ships ready-to-use configurations for GitHub Pages, Netlify, and Vercel.

### GitHub Pages
1. Push this repository to GitHub (`main` branch).
2. In your GitHub repository settings, go to **Settings -> Pages** and set **Source** to **GitHub Actions**.
3. *(Optional)* Add a repository variable `VITE_GOOGLE_CLIENT_ID` under **Settings -> Secrets and variables -> Actions -> Variables** (never put client secrets here).
4. `.github/workflows/deploy-pages.yml` automatically runs `npm ci`, `npm run typecheck`, `npm test`, builds with `VITE_BASE_PATH="/${{ github.event.repository.name }}/"`, and deploys `apps/web/dist`.

### Netlify
1. Connect your repository in Netlify (settings are auto-loaded from `netlify.toml`):
   - **Build command:** `npm run build`
   - **Publish directory:** `apps/web/dist`
2. *(Optional)* Set `VITE_GOOGLE_CLIENT_ID` in **Site configuration -> Environment variables**.
3. `netlify.toml` configures SPA fallback redirects and security/hardware `Permissions-Policy` headers while leaving COOP/COEP unset so Google OAuth popups work.

### Vercel
1. Import your repository in Vercel (settings are auto-loaded from `vercel.json`):
   - **Build Command:** `npm run build`
   - **Output Directory:** `apps/web/dist`
2. *(Optional)* Set `VITE_GOOGLE_CLIENT_ID` in **Project Settings -> Environment Variables**.

When using the local Companion Bridge with a hosted `https://` site, start the bridge with `--allow-origin`:
```bash
node packages/bridge/dist/cli.js --port 8765 --allow-origin https://your-site.example
```

---

## Google Drive Export Setup (Summary)

WebModder uploads backup `.zip` bundles to your personal Google Drive using the Google Identity Services (GIS) browser Token Client and the least-privilege `https://www.googleapis.com/auth/drive.file` scope.

- **Zero hardcoded secrets:** Browser SPAs do not use an OAuth `client_secret`. Only your public OAuth 2.0 Web Client ID is required.
- You can either set `VITE_GOOGLE_CLIENT_ID` at build time or paste your Client ID at runtime inside the **Export Studio** panel.
- Add your deployment origin (e.g., `http://localhost:5173`, `https://<user>.github.io`, `https://<site>.netlify.app`, `https://<app>.vercel.app`) to **Authorized JavaScript origins** in Google Cloud Console.

See [docs/google-drive-setup.md](docs/google-drive-setup.md) for the full step-by-step walkthrough.

---

## Safety Warnings

- **Always capture and verify a full backup before modifying or flashing any partition.** Keep a local `.zip` copy (and optionally a Google Drive copy) off the target device.
- **Never force-flash bootloaders or `protected` partitions** unless you have verified hardware recovery access (e.g., Allwinner FEL, Rockchip MaskROM, DFU jumper, or Fastboot) and an exact uncorrupted backup.
- **`immutable` partitions (BROM / OTP / eFuse) are permanently blocked** and cannot be flashed.
- **Protocol honesty:** `advisory-only` chipsets/modes (such as Qualcomm EDL `0x05C6:0x9008` without an OEM-signed Firehose programmer) display diagnostic guidance and never fabricate captures or writes.

---

## Documentation

- [Architecture, Schemas & Validation Pipeline](docs/architecture.md)
- [Companion Bridge Setup (Windows / macOS / Linux, WinUSB, udev & PNA)](docs/bridge-setup.md)
- [Google Drive OAuth Setup (No Client Secrets)](docs/google-drive-setup.md)
- [Pre-Flash Safety Rules & Device Recovery](docs/safety-and-recovery.md)
