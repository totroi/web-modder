# WebModder Architecture

This document describes the WebModder monorepo architecture, shared schemas, `DeviceTransport` abstraction, chipset/protocol classification, and fail-closed pre-deployment validation pipeline.

---

## 1. Monorepo Layout

WebModder is structured as an npm workspaces monorepo (`"type": "module"`, strict TypeScript, Node.js `>= 22`):

```text
web-modder/
├── packages/
│   ├── core/       # @web-modder/core — Zero-DOM shared schemas, capability detection,
│   │               # chipset DB, protocol helpers, transports, capture, validation, zip & Drive
│   └── bridge/     # @web-modder/bridge — Local Node.js HTTP + WebSocket Companion Bridge daemon
├── apps/
│   └── web/        # @web-modder/web — Vite + React + TypeScript static SPA
├── tests/
│   └── e2e/        # Playwright full-stack E2E tests (web preview + live bridge + simulator)
└── docs/           # Architecture, bridge, Google Drive, and safety documentation
```

### Dependency & Runtime Design
- **`@web-modder/core`**: Zero DOM or Node-only runtime assumptions (`crypto.subtle`, `TextEncoder`, `Uint8Array`, `fetch`, `WebSocket`), plus `fflate` for pure-JS ZIP creation and safe extraction across desktop browsers, iOS Safari, and Node.
- **`@web-modder/bridge`**: Built with Node built-ins (`node:http`, `node:crypto`, `node:child_process`, `node:os`) and `ws`. Zero native C++ `node-gyp` dependencies.
- **`@web-modder/web`**: Static React 19 SPA compiled by Vite into `apps/web/dist`.

---

## 2. Portable Schemas & Bundle Format (`schemaVersion: "1.0.0"`)

Every device capture produces three structured JSON files alongside the raw partition binaries and a human-readable `README.txt` inside a portable `.zip` archive:

```text
<capture-bundle>.zip
├── capture-manifest.json
├── device-profile.json
├── hardware-constraints.json
├── README.txt
└── artifacts/
    └── <safe-file-name>.bin
```

### `hardware-constraints.json` (`HardwareConstraints`)
Captures explicit hardware limitations so external firmware/software modifications respect target boundaries:
- **`identity`**: `vendorId`, `productId`, `manufacturer`, `product`, `serialNumber`, `socFamily`, `boardName`, `architecture` (e.g., `armv7l`, `aarch64`, `riscv64`), `abi` (e.g., `armeabi-v7a`, `arm64-v8a`).
- **`memory`**: `ramBytes`, `usableRamBytes`.
- **`storage`**: `type` (`spi-nor` | `spi-nand` | `emmc` | `ufs` | `sd` | `unknown`), `totalBytes`, `pageSizeBytes`, `eraseBlockBytes`, `requireEraseBlockAlignment`.
- **`display`** *(optional)*: `widthPx`, `heightPx`, `dpi`, `colorFormat` (e.g., `RGB888`, `RGB565`, `ARGB8888`).
- **`bootloader`**: `type`, `protocol`, `locked`.
- **`partitions[]` (`PartitionConstraint`)**:
  - `name`, `kind` (`bootloader` | `kernel` | `rootfs` | `firmware` | `software` | `config` | `nvram` | `full-flash`)
  - `offsetBytes`, `maxBytes`, `eraseBlockBytes`, `pageSizeBytes`
  - `filesystem` (`raw` | `squashfs` | `ext4` | `ubifs` | `fat32` | `android-boot` | `zip` | `unknown`)
  - `expectedMagicHex` (e.g., `68737173` for SquashFS `hsqs`, `414e44524f494421` for `ANDROID!`)
  - `protected` (critical partition requiring explicit override), `immutable` (OTP/BROM/eFuse — never flashable), `readable`, `writable`.

### `device-profile.json` (`DeviceProfile`)
Records how the device was discovered and identified:
- `deviceId`, `transportKind` (`webusb` | `webserial` | `bridge` | `simulated`)
- `usb` descriptor summary (`vendorId`, `productId`, `manufacturerName`, `productName`, `serialNumber`, `interfaces`)
- `chipset` (`ChipsetMatch` classification)
- Optional `firmwareVersion`, `osVersion`, and `capturedAt` timestamp.

### `capture-manifest.json` (`CaptureManifest`)
Tracks integrity metadata for every captured artifact:
- `captureId`, `createdAt`, `deviceId`, `transportKind`
- References to `hardware-constraints.json` and `device-profile.json`
- `artifacts[]` (`CapturedArtifactMeta`): `id`, `partitionName`, `fileName` (validated safe basename under `artifacts/`), `kind`, `offsetBytes`, `sizeBytes`, `sha256` (lowercase 64-char hex), `capturedAt`, `verifiedReadback`
- `totalBytes` and optional `bundleSha256`.

### Zip-Slip & Size Safety
- `exportBundleToZip` rejects filenames containing `..`, `/`, `\`, or NUL bytes.
- `inspectBundleZip` enforces zip-slip path validation, enforces a maximum uncompressed byte cap (`512 MiB` default), parses the three JSON schemas, and recomputes/verifies every artifact's SHA-256 against `capture-manifest.json`.

---

## 3. `DeviceTransport` Abstraction & Protocol Helpers

All device backends implement the unified `DeviceTransport` interface in `packages/core/src/transports/`:

- `listDevices()` / `connect(deviceId)` / `disconnect()` / `isConnected()` / `getConnectedDevice()`
- `readHardwareConstraints(): Promise<HardwareConstraints>`
- `readArtifact(partitionName, onProgress?, signal?): Promise<{ meta, data }>`
- `writeArtifact(partitionName, data, onProgress?, signal?): Promise<{ bytesWritten, readbackSha256? }>`
- `verifyPartition(partitionName, expectedSha256): Promise<boolean>`
- `getLog(): TransportLogEntry[]`

### Key Transport Invariants
1. **Concurrency Lock**: Every `DeviceTransport` serializes active device I/O (`readHardwareConstraints`, `readArtifact`, `writeArtifact`, `verifyPartition`). Concurrent calls while an operation is active fail immediately with `TransportError('BUSY', ...)`.
2. **Structured Errors**: Failures use `TransportError` with explicit `TransportErrorCode` (`NOT_CONNECTED`, `DISCONNECTED`, `PERMISSION_DENIED`, `UNSUPPORTED_PROTOCOL`, `TIMEOUT`, `BUSY`, `ABORTED`, `PROTOCOL_ERROR`, `VALIDATION_FAILED`, `DEVICE_NOT_FOUND`), `recoverable`, and actionable `hint` text.
3. **Cancellation & Progress**: Read and write calls support `AbortSignal` and emit `ProgressEvent` updates (`connect`, `identify`, `read`, `verify`, `validate`, `backup`, `write`, `export`).

### Transport Implementations
- **`WebUsbTransport`**: Uses `navigator.usb` (injectable for tests) with real wire framing for:
  - `fastboot` (`getvar:all` / `getvar:*`, `upload`/`fetch`, `download:<hex>` + `flash:<partition>`)
  - `allwinner-fel` (`AWUC`/`AWUS` framing, `FEL_VERIFY_DEVICE` `0x0001`, `FEL_READ` `0x0103`, `FEL_WRITE` `0x0101` for mapped SRAM/memory regions)
  - `usb-dfu` (DFU 1.1 control transfers `DFU_GETSTATUS`, `DFU_CLRSTATUS`, `DFU_UPLOAD`, `DFU_DNLOAD`)
  - All `advisory-only` or host-driver-blocked modes fail closed with `UNSUPPORTED_PROTOCOL` and driver/bridge guidance.
- **`WebSerialTransport`**: Uses `navigator.serial` (injectable for tests) for bounded read-only `cdc-acm` console probing (`uname -a`, `/proc/cpuinfo`, `/proc/mtd`, `/proc/meminfo` parsed by `serialProbe.ts` with 2500 ms per-command timeout). Binary partition read/write over raw `cdc-acm` fails closed with guidance to use Fastboot/DFU/FEL or the Companion Bridge.
- **`BridgeTransport`**: Connects to the local Companion Bridge over HTTP (`/health`, `/api/devices`) and WebSocket (`/ws`) with token authentication and chunked streaming (`<= 1 MiB` raw payload per chunk).
- **`SimulatedTransport`**: Provides three fast in-memory devices (`sim-allwinner-carplay`, `sim-rockchip-px5`, `sim-sunplus-dongle`) enforcing realistic `maxBytes`, `eraseBlockBytes`, `pageSizeBytes`, `expectedMagicHex`, `protected`, and `immutable` rules, plus fault injection modes for automated testing.

---

## 4. Protocol Classification & Honesty Invariant

`packages/core/src/chipsets/` classifies discovered USB devices by VID/PID first, then USB interface class/subclass/protocol (`0xFF/0x42/0x03` Fastboot, `0xFF/0x42/0x01` ADB, `0xFE/0x01` DFU, `0x02/0x02` CDC-ACM, `0x08` Mass Storage, `0x06/0x01/0x01` MTP):

| Support Level | Meaning | Examples |
|---|---|---|
| `direct-supported` | Supported directly in compatible Chromium browsers via WebUSB or WebSerial (and also via Bridge when host drivers interfere) | Allwinner FEL (`0x1F3A:0xEFE8`), Allwinner Fastboot (`0x1F3A:0x1007`), STM32/GD32 DFU (`0x0483:0xDF11`, `0x28E9:0x0189`), CP210x/CH340/FTDI/SigmaStar CDC-ACM |
| `bridge-supported` | Requires (or is handled most reliably by) the local Companion Bridge wrapping host CLI tools or OS drivers | ADB (`0x18D1:0x4EE7`, `0x1F3A:0x1001`), Rockchip Rockusb (`0x2207:*` with `rkdeveloptool`), Sunplus ISP (`0x04FC:0x8368`), MediaTek Preloader/ADB |
| `advisory-only` | Identified for diagnostics, driver hints, and safety warnings; **never fabricates reads or writes** | Qualcomm EDL 9008 (`0x05C6:0x9008`, requires OEM-signed Firehose programmer), MediaTek BROM (`0x0E8D:0x0003` without external scatter/DA tooling), locked Mass Storage / MTP / unknown vendor modes |

**Strict Honesty Invariant:** WebModder never fabricates partition reads or simulates a successful flash on a real device. Unsupported or `advisory-only` protocols always fail closed with `TransportError('UNSUPPORTED_PROTOCOL', ...)` and actionable instructions.

---

## 5. Capture & Pre-Deployment Validation Pipeline

### Capture Flow (`captureDeviceBundle`)
1. Reads `HardwareConstraints` from the active `DeviceTransport` and builds `DeviceProfile`.
2. Iterates requested `readable` partitions sequentially (respecting `AbortSignal`), computing SHA-256 via `crypto.subtle.digest('SHA-256', data)`.
3. Verifies read integrity and emits `CaptureManifest`, `DeviceProfile`, `HardwareConstraints`, and the artifact byte map.

### Validation Pipeline (`validateDeploymentPackage` & `deployWithSafetyGate`)
Every write passes through `validateDeploymentPackage` (9 checks):
1. `target-identity-match`: Ensures `vendorId`, `productId`, `socFamily`, `architecture`, and `boardName` (when provided in package metadata) match `constraints.identity`.
2. `partition-exists`: Confirms target partition exists in `constraints.partitions`.
3. `partition-writable`: Fails permanently if `partition.immutable === true` or `partition.writable === false`.
4. `protected-partition-guard`: Blocks `partition.protected === true` unless `allowProtectedPartitionWrite === true` (and records an explicit warning when overridden).
5. `size-within-limit`: Rejects empty payloads, invalid `maxBytes <= 0`, or `payload.byteLength > partition.maxBytes`.
6. `alignment-check`: Fails closed if block/page sizes are `<= 0`; requires `payload.byteLength % eraseBlockBytes === 0` when `requireEraseBlockAlignment` is active (or `% pageSizeBytes === 0` otherwise).
7. `checksum-integrity`: If `expectedSha256` is provided, verifies it matches `computedPayloadSha256`.
8. `backup-present-guard`: When `requireVerifiedBackup !== false`, requires a matching verified SHA-256 backup entry in `CaptureManifest` (either from the current session or an imported prior `.zip` backup bundle).
9. `format-magic-check`: When `partition.expectedMagicHex` is defined and `enforceMagicHeader !== false`, verifies the payload starts with the expected magic bytes.

Finally, `deployWithSafetyGate`:
1. Confirms the currently connected transport device still matches `constraints.deviceId`, `vendorId`, and `productId`.
2. Re-runs `validateDeploymentPackage` internally from scratch.
3. Requires exact user confirmation matching `FLASH <partitionName> ON <deviceId>`.
4. Throws `TransportError('VALIDATION_FAILED', ...)` before any USB write if any check fails.
5. Executes `transport.writeArtifact(...)` and checks any returned `readbackSha256` against `computedPayloadSha256`.
