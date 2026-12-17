# Companion Bridge Setup Guide

The WebModder Companion Bridge (`@web-modder/bridge`) is an optional local Node.js HTTP + WebSocket daemon that enables USB device discovery, capture, and flashing when:
- Your browser does not implement WebUSB/WebSerial (Firefox, Desktop Safari, iOS WebKit).
- Host OS kernel drivers block WebUSB from claiming an interface (common on Windows for MTP/CDC/Rockchip/MediaTek devices).
- A device requires host CLI tools (`adb`, `fastboot`, `dfu-util`, `sunxi-fel`, `rkdeveloptool`).

---

## 1. Building & Starting the Bridge

First, install dependencies and build the monorepo from the repository root:

```bash
npm install
npm run build
```

Then start the bridge daemon:

```bash
node packages/bridge/dist/cli.js --port 8765
```

Or via the root npm script:

```bash
npm run bridge -- --port 8765
```

### CLI Flags & Environment Variables

| Flag | Default | Environment Variable | Description |
|---|---|---|---|
| `--port <number>` | `8765` | `WEB_MODDER_BRIDGE_PORT` | TCP port on the local host |
| `--host <string>` | `127.0.0.1` | `WEB_MODDER_BRIDGE_HOST` | Bind address (keep `127.0.0.1` for loopback security) |
| `--allow-origin <origin>` | `localhost` / `127.0.0.1` | — | Allowed browser origin(s); repeatable or comma-separated |
| `--token <string>` | Auto-generated 24-byte hex | — | Pairing token required by `/api/*` and `/ws` |
| `--simulate` | Off | — | Exposes built-in simulated USB devices alongside host probes |

When connecting from a hosted WebModder deployment (GitHub Pages, Netlify, or Vercel), pass `--allow-origin` with your site's exact origin:

```bash
node packages/bridge/dist/cli.js \
  --port 8765 \
  --allow-origin https://your-site.netlify.app
```

Multiple origins can be supplied by repeating `--allow-origin` or separating them with commas:

```bash
node packages/bridge/dist/cli.js \
  --port 8765 \
  --allow-origin https://your-user.github.io,https://your-app.vercel.app
```

---

## 2. Optional `--simulate` Mode

To test the full bridge WebSocket/HTTP flow without physical USB devices attached, start the bridge with `--simulate`:

```bash
node packages/bridge/dist/cli.js --port 8765 --simulate
```

This exposes the three simulated devices (`sim-allwinner-carplay`, `sim-rockchip-px5`, `sim-sunplus-dongle`) over the real Companion Bridge server.

---

## 3. Security: Pairing Token, CORS & Private Network Access (PNA)

Because the bridge runs on your local machine with access to attached USB tools, it enforces three layers of protection:

1. **Loopback Binding (`127.0.0.1`)**
   - By default, the server listens only on `127.0.0.1` so other machines on your Wi-Fi/LAN cannot reach it.
2. **Pairing Token Authentication**
   - If `--token` is omitted, the bridge generates a random 24-byte CSPRNG hex token on startup and prints it to stdout.
   - `GET /health` is unauthenticated and read-only (used by the WebModder UI to detect whether the bridge is running).
   - All `/api/*` HTTP endpoints require the `X-Bridge-Token` header.
   - The `/ws` WebSocket connection requires `{ "type": "auth", "token": "<token>" }` as the very first message; missing or invalid tokens close the socket immediately with code `4001`.
3. **Origin Allowlist, CORS Preflight & Private Network Access (PNA)**
   - Browser requests from origins not matching `http://localhost:*`, `http://127.0.0.1:*`, `https://localhost:*`, or `--allow-origin` are rejected with HTTP `403`.
   - When an `https://` web app (Netlify, Vercel, GitHub Pages) calls `http://127.0.0.1:8765`, Chromium triggers a **Private Network Access (PNA)** `OPTIONS` preflight containing `Access-Control-Request-Private-Network: true`.
   - The bridge answers `OPTIONS` preflights for allowed origins with `204 No Content`, `Access-Control-Allow-Origin`, `Vary: Origin`, `Access-Control-Allow-Headers: Content-Type, X-Bridge-Token`, and `Access-Control-Allow-Private-Network: true`.

---

## 4. Mixed Content Restriction: Mobile/LAN vs Desktop Loopback

**Important browser security rule:**

- **Desktop `https://` -> `http://127.0.0.1:8765` (Works):** Modern desktop browsers treat `127.0.0.1` / `localhost` as a potentially trustworthy loopback origin. Combined with the bridge's Private Network Access (`PNA`) headers, an `https://` hosted WebModder app on your PC or Mac can communicate with your local Companion Bridge on `127.0.0.1`.
- **Mobile/LAN `https://` -> `http://<lan-ip>:8765` (Blocked by Mixed Content):** If you open an `https://` WebModder URL on an iPhone, iPad, or Android device and try to point it at `http://192.168.x.x:8765` on another PC, the mobile browser will block the HTTP/WS request as **Mixed Content** (non-loopback `http://` from an `https://` page).

### Recommended Workflows for Mobile Devices
- **Android (Chrome):** Connect the device directly to your Android phone with a USB OTG adapter and use WebModder's **Direct Browser USB** mode (`WebUSB` supports `fastboot`, `allwinner-fel`, and `usb-dfu`).
- **iOS / iPadOS (Safari / WebKit):** Apple blocks WebUSB/WebSerial on all iOS browsers. Run WebModder + the Companion Bridge on a Windows/macOS/Linux computer for USB capture/flashing, export the `.zip` bundle (locally or to Google Drive), and use your iPhone/iPad to inspect or store the backup bundle.

---

## 5. OS-Specific Driver & Tool Setup

The bridge probes `PATH` for standard host CLI utilities (`adb`, `fastboot`, `dfu-util`, `sunxi-fel`, `rkdeveloptool`) and invokes them directly with `execFile` (no shell interpolation).

### Windows (WinUSB / Zadig & CLI Tools)
1. Install platform tools (`adb`, `fastboot`) and/or `dfu-util` / `sunxi-fel` and ensure they are on your Windows `PATH`.
2. If Windows binds a proprietary vendor driver (or no driver) to an Allwinner FEL (`1F3A:EFE8`), Fastboot, or STM32 DFU (`0483:DF11`) interface so neither WebUSB nor `dfu-util`/`sunxi-fel` can open it:
   - Download **Zadig** (`https://zadig.akeo.ie/`).
   - Enable **Options -> List All Devices**.
   - Select your target bootloader device (verify the USB VID:PID carefully!).
   - Choose **WinUSB** as the target driver and click **Replace Driver** / **Install Driver**.
   - *Caution:* Do not replace the driver for your keyboard, mouse, or USB hubs.

### Linux (`udev` Rules)
Create `/etc/udev/rules.d/99-webmodder-usb.rules` so non-root users (and Chromium WebUSB) can access embedded bootloaders:

```udev
# Allwinner (FEL, Fastboot, ADB)
SUBSYSTEM=="usb", ATTR{idVendor}=="1f3a", MODE="0666", GROUP="plugdev"
# Rockchip (MaskROM / Rockusb)
SUBSYSTEM=="usb", ATTR{idVendor}=="2207", MODE="0666", GROUP="plugdev"
# MediaTek (BROM / Preloader / ADB)
SUBSYSTEM=="usb", ATTR{idVendor}=="0e8d", MODE="0666", GROUP="plugdev"
# Google / Android Fastboot & ADB
SUBSYSTEM=="usb", ATTR{idVendor}=="18d1", MODE="0666", GROUP="plugdev"
# STM32 / GD32 DFU
SUBSYSTEM=="usb", ATTR{idVendor}=="0483", ATTR{idProduct}=="df11", MODE="0666", GROUP="plugdev"
SUBSYSTEM=="usb", ATTR{idVendor}=="28e9", ATTR{idProduct}=="0189", MODE="0666", GROUP="plugdev"
# Sunplus CarPlay / ISP
SUBSYSTEM=="usb", ATTR{idVendor}=="04fc", MODE="0666", GROUP="plugdev"
```

Reload `udev` and replug your USB cable:

```bash
sudo udevadm control --reload-rules
sudo udevadm trigger
```

Also ensure your user belongs to `plugdev` (and `dialout` or `uucp` for WebSerial `/dev/ttyUSB*` / `/dev/ttyACM*` access).

### macOS
- Install tools via Homebrew as needed:
  ```bash
  brew install android-platform-tools dfu-util sunxi-tools
  ```
- macOS uses `ioreg` / `system_profiler` automatically in the bridge's USB probe adapter. Note that if macOS's kernel mass-storage or CDC driver claims an interface, the Companion Bridge CLI tools (`adb`, `fastboot`, `dfu-util`) are usually more reliable than direct WebUSB.
