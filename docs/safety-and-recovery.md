# Pre-Flash Safety Rules & Device Recovery

Flashing modified software or firmware to embedded USB hardware carries real bricking risk if partition boundaries, headers, or backups are ignored. WebModder enforces fail-closed safety checks before every USB write.

---

## 1. Mandatory Pre-Flash Backup & Cross-Session Bundle Import

1. **Always Capture & Export Before Modifying Anything**
   - Connect your device, inspect its `hardware-constraints.json`, capture all readable partitions, and download the `.zip` bundle locally (and optionally upload to Google Drive).
   - Keep an unmodified copy of the original `.zip` archive in safe off-device storage.
2. **Verified Backup Gate (`requireVerifiedBackup`)**
   - By default, `validateDeploymentPackage` refuses to flash a partition unless a matching verified SHA-256 entry exists in `CaptureManifest` for that partition.
3. **Importing a Prior `.zip` Backup Bundle**
   - When returning in a new browser session with a modified image you edited externally:
     1. Open **4. Validate & Flash**.
     2. Use **Import Prior Backup Bundle (`.zip`)** to load your original backup archive.
     3. WebModder validates the archive with `inspectBundleZip` (checking zip-slip safety and recomputing every artifact's SHA-256 against `capture-manifest.json`), restoring `hardware-constraints.json` and the verified backup SHA-256 for the target partition.

---

## 2. Partition Safety Classes & Guardrails

### `immutable` Partitions (Never Flashable)
- Partitions marked `immutable: true` (such as on-chip `brom`, OTP, or eFuse regions) **always fail validation** (`partition-writable`) and cannot be overridden in the UI or API.

### `protected` Partitions (Bootloaders / SPL)
- Partitions marked `protected: true` (`boot0`, `spl`, `uboot`, bootloader stages) are blocked by default (`protected-partition-guard`).
- Flashing a `protected` partition requires:
  1. Explicitly toggling **Allow protected partition overwrite** (which raises an explicit warning).
  2. Verified backup presence for that partition.
  3. Typing the exact confirmation phrase: `FLASH <partitionName> ON <deviceId>`.
- **Rule of thumb:** Modify userland/application partitions (`app_carplay`, `oem_car_apk`, `rootfs`, `config`) whenever possible instead of touching `boot0` or `uboot`.

---

## 3. Size, Alignment, Identity & Magic Header Checks

Before any write occurs, `deployWithSafetyGate` verifies:

1. **Live Target Identity Match (`target-identity-match` & Connected Device Check)**
   - Confirms the connected device matches `constraints.deviceId`, `vendorId`, and `productId`, and rejects package metadata targeting a different `socFamily`, `architecture`, or `boardName`.
2. **Max Byte Limit (`size-within-limit`)**
   - Rejects empty images (`0` bytes) and images exceeding `partition.maxBytes`. Never truncate an image blindly to make it fit.
3. **Erase-Block & Page Alignment (`alignment-check`)**
   - SPI NOR/NAND and eMMC flashes erase in fixed `eraseBlockBytes` sectors (commonly `4 KiB`, `64 KiB`, or `128 KiB`).
   - When `requireEraseBlockAlignment` is enabled, payload size must be an exact multiple of `partition.eraseBlockBytes` (and always positive; invalid `<= 0` block sizes fail closed).
   - If your modified filesystem image is slightly smaller than the aligned block boundary, pad with `0xFF` (for raw NOR/NAND) or `0x00` (check filesystem requirements) up to the next `eraseBlockBytes` multiple without exceeding `maxBytes`.
4. **Magic Header Verification (`format-magic-check`)**
   - When `partition.expectedMagicHex` is defined (for example `68737173` = `hsqs` for SquashFS, or `414e44524f494421` = `ANDROID!` for Android boot images), WebModder rejects payloads missing the expected header bytes.
5. **Checksum Integrity & Read-Back Verification**
   - Validates `expectedSha256` if provided, and compares `readbackSha256` after flashing when the transport supports read-back.

---

## 4. Recovery Procedures by Bootloader / SoC Mode

If a bad image prevents normal OS boot, use the SoC's low-level recovery mode and restore the unmodified partition from your `.zip` backup (`artifacts/<fileName>`):

### Allwinner FEL (`0x1F3A:0xEFE8`)
- **Entering FEL:** Hold the hardware `FEL` / `Recovery` / `UBOOT` button while powering on via USB, or boot without an SD card / with a blank/corrupted SPL so BROM falls back to USB FEL.
- **Inspect & Restore:**
  ```bash
  sunxi-fel ver
  # Example: restore SPL/U-Boot or load recovery U-Boot into SRAM/DRAM
  sunxi-fel uboot artifacts/uboot.bin
  ```
  On Windows, ensure WinUSB is bound to `1F3A:EFE8` via Zadig (see [docs/bridge-setup.md](bridge-setup.md)).

### Rockchip MaskROM / Rockusb (`0x2207:*`)
- **Entering MaskROM:** Hold the `Recovery` button for Loader mode (`Rockusb`), or short the eMMC clock/MaskROM test point on the PCB during power-on if the bootloader itself is corrupted.
- **Restore via `rkdeveloptool`:**
  ```bash
  rkdeveloptool ld
  rkdeveloptool db <your-soc-loader.bin>
  rkdeveloptool wl <sector-offset> artifacts/<partition>.bin
  rkdeveloptool rd
  ```

### Fastboot (`fastboot`)
- **Entering Fastboot:** Use the unit's key/button boot combo, `adb reboot bootloader`, or a recovery U-Boot prompt (`fastboot 0`).
- **Restore backed-up partition:**
  ```bash
  fastboot devices
  fastboot getvar all
  fastboot flash <partitionName> artifacts/<fileName>
  fastboot reboot
  ```

### USB DFU (`0x0483:0xDF11` / `0x28E9:0x0189`)
- **Entering DFU:** Pull `BOOT0` high (jumper/button) and reset/power-cycle the MCU.
- **Restore via `dfu-util`:**
  ```bash
  dfu-util -l
  dfu-util -a 0 -s 0x08000000:leave -D artifacts/<firmware>.bin
  ```

### Qualcomm EDL (`0x05C6:0x9008`) & MediaTek BROM (`0x0E8D:0x0003`)
- WebModder intentionally classifies Qualcomm EDL 9008 as **`advisory-only`**: flashing or dumping EDL requires an OEM-signed Firehose programmer (`prog_emmc_firehose_*.mbn` / `.elf`) matched to your board's root-of-trust key. WebModder will report the device identity and hints cleanly without pretending to flash.
