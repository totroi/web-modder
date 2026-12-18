import { unzipSync } from 'fflate';
import { sha256Hex } from '../capture/sha256.js';
import type { ChipsetMatch } from '../chipsets/index.js';
import {
  SCHEMA_VERSION,
  type CaptureManifest,
  type CapturedArtifactMeta,
  type HardwareConstraints,
  type PartitionConstraint
} from '../types/index.js';
import {
  TransportError,
  TransportOperationLock,
  throwIfAborted,
  type DeviceTransport,
  type DiscoveredDevice,
  type ProgressEvent,
  type TransportLogEntry
} from './types.js';

export interface LoadedOfflineFirmware {
  device: DiscoveredDevice;
  constraints: HardwareConstraints;
  artifacts: Map<string, { meta: CapturedArtifactMeta; data: Uint8Array }>;
  usbUpdateFileName: string;
}

const textDecoder = new TextDecoder('utf-8', { fatal: false });
const MAX_SCAN_BYTES = 16 * 1024 * 1024; // Bound ASCII/magic scanning on large dumps

function startsWithBytes(bytes: Uint8Array, prefix: number[], offset = 0): boolean {
  if (offset + prefix.length > bytes.byteLength) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function bytesToHexPrefix(bytes: Uint8Array, count = 4): string {
  const len = Math.min(bytes.byteLength, count);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

function containsAsciiToken(bytes: Uint8Array, token: string, maxScan = 512 * 1024): boolean {
  const limit = Math.min(bytes.byteLength, maxScan);
  const sample = textDecoder.decode(bytes.subarray(0, limit));
  return sample.includes(token);
}

function findDisplayHint(bytes: Uint8Array): HardwareConstraints['display'] | undefined {
  const limit = Math.min(bytes.byteLength, MAX_SCAN_BYTES);
  const sample = textDecoder.decode(bytes.subarray(0, limit));
  const match = /\b(1280|1024|800|1920)\s*[xX×]\s*(480|600|720|1080)\b/.exec(sample);
  if (!match) return undefined;
  const widthPx = Number.parseInt(match[1] ?? '0', 10);
  const heightPx = Number.parseInt(match[2] ?? '0', 10);
  if (widthPx > 0 && heightPx > 0) {
    return {
      widthPx,
      heightPx,
      dpi: 160,
      colorFormat: 'RGB565 / ARGB8888'
    };
  }
  return undefined;
}

function alignUp(size: number, align: number): number {
  if (size <= 0) return align;
  return Math.ceil(size / align) * align;
}

function sanitizeSafeFileBase(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_') || 'firmware.bin';
}

function parseIniKeyValues(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('[') || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

export class OfflineFirmwareTransport implements DeviceTransport {
  public readonly kind = 'offline-file' as const;

  private readonly lock = new TransportOperationLock();
  private readonly logs: TransportLogEntry[] = [];
  private entries = new Map<string, LoadedOfflineFirmware>();
  private connectedId: string | null = null;

  private addLog(level: TransportLogEntry['level'], stage: string, message: string): void {
    this.logs.push({
      timestamp: new Date().toISOString(),
      level,
      stage,
      message
    });
  }

  public async loadFirmwareFile(fileName: string, bytes: Uint8Array): Promise<DiscoveredDevice> {
    if (bytes.byteLength === 0) {
      throw new TransportError('VALIDATION_FAILED', `Selected file "${fileName}" is empty (0 bytes).`);
    }

    const safeFileName = sanitizeSafeFileBase(fileName);
    const lowerName = safeFileName.toLowerCase();
    const isZip =
      startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
      startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06]);

    // 1. Check if this is already a WebModder bundle / AI workspace .zip
    if (isZip) {
      try {
        let totalUncompressed = 0;
        const zipEntries = unzipSync(bytes, {
          filter(f) {
            if (f.name.includes('..') || f.name.startsWith('/') || f.name.startsWith('\\')) {
              return false;
            }
            totalUncompressed += f.originalSize;
            return totalUncompressed <= 512 * 1024 * 1024;
          }
        });

        const manifestBuf = zipEntries['capture-manifest.json'];
        const constraintsBuf = zipEntries['hardware-constraints.json'];
        if (manifestBuf && constraintsBuf) {
          const manifest = JSON.parse(textDecoder.decode(manifestBuf)) as CaptureManifest;
          const constraints = JSON.parse(textDecoder.decode(constraintsBuf)) as HardwareConstraints;
          const deviceId = `offline-${sanitizeSafeFileBase(constraints.deviceId || safeFileName)}`;
          const normalizedConstraints: HardwareConstraints = {
            ...constraints,
            deviceId,
            usbUpdateFileName: constraints.usbUpdateFileName || safeFileName
          };

          const artifacts = new Map<string, { meta: CapturedArtifactMeta; data: Uint8Array }>();
          for (const meta of manifest.artifacts) {
            const artBytes = zipEntries[`artifacts/${meta.fileName}`];
            if (!artBytes) continue;
            const sha = await sha256Hex(artBytes);
            artifacts.set(meta.partitionName, {
              meta: {
                ...meta,
                id: `${deviceId}-${meta.partitionName}`,
                sizeBytes: artBytes.byteLength,
                sha256: sha,
                verifiedReadback: true
              },
              data: artBytes
            });
          }

          const chipset: ChipsetMatch = {
            matched: true,
            socFamily: normalizedConstraints.identity.socFamily || 'Embedded SoC',
            chipsetCandidates: [normalizedConstraints.identity.boardName || 'Saved Device Bundle'],
            deviceCategory: 'car-head-unit',
            protocol: normalizedConstraints.bootloader.protocol || 'unknown',
            supportLevel: 'direct-supported',
            confidence: 'high',
            notes: `Loaded offline WebModder bundle "${safeFileName}" (${artifacts.size} area(s)).`,
            driverHints: ['No USB cable needed for inspection; copy prepared update files to a FAT32 USB flash drive if your device updates from USB stick.']
          };

          const device: DiscoveredDevice = {
            id: deviceId,
            transportKind: 'offline-file',
            usb: {
              vendorId: normalizedConstraints.identity.vendorId,
              productId: normalizedConstraints.identity.productId,
              manufacturerName: normalizedConstraints.identity.manufacturer,
              productName: normalizedConstraints.identity.product || safeFileName,
              serialNumber: normalizedConstraints.identity.serialNumber
            },
            chipset,
            osVersion: normalizedConstraints.osVersion,
            connected: false
          };

          this.entries.set(deviceId, {
            device,
            constraints: normalizedConstraints,
            artifacts,
            usbUpdateFileName: normalizedConstraints.usbUpdateFileName || safeFileName
          });
          this.addLog('info', 'discover', `Loaded offline WebModder bundle "${safeFileName}" as ${deviceId}.`);
          return { ...device };
        }

        // 2. APK or ZIP software/update archive
        const isApk = lowerName.endsWith('.apk') || Boolean(zipEntries['AndroidManifest.xml']);
        const partName = isApk ? 'app_package' : 'software_pack';
        const sha = await sha256Hex(bytes);
        const deviceId = `offline-${safeFileName}-${sha.slice(0, 8)}`;
        const maxBytes = Math.max(alignUp(bytes.byteLength * 2, 4096), 16 * 1024 * 1024);

        const chipset: ChipsetMatch = {
          matched: true,
          socFamily: isApk ? 'Android' : 'Embedded Package',
          chipsetCandidates: [isApk ? 'Android Head-Unit App (.apk)' : 'ZIP Software / Resource Pack'],
          deviceCategory: isApk ? 'android-device' : 'car-head-unit',
          protocol: 'unknown',
          supportLevel: 'direct-supported',
          confidence: 'high',
          notes: `Loaded ${isApk ? 'Android APK' : 'ZIP package'} "${safeFileName}" (${bytes.byteLength} bytes).`,
          driverHints: ['Extract & customize inside AI Workspace, then install via ADB or copy to USB flash drive.']
        };

        const constraints: HardwareConstraints = {
          schemaVersion: SCHEMA_VERSION,
          deviceId,
          capturedAt: new Date().toISOString(),
          identity: {
            vendorId: 0x0000,
            productId: 0x0000,
            manufacturer: isApk ? 'Android / Car Unit' : 'USB Firmware Package',
            product: safeFileName,
            serialNumber: sha.slice(0, 12),
            socFamily: chipset.socFamily,
            boardName: isApk ? 'android-apk' : 'zip-package',
            architecture: 'armv7l',
            abi: 'armeabi-v7a'
          },
          memory: { ramBytes: 0, usableRamBytes: 0 },
          storage: {
            type: 'emmc',
            totalBytes: maxBytes,
            pageSizeBytes: 2048,
            eraseBlockBytes: 4096,
            requireEraseBlockAlignment: false
          },
          bootloader: {
            type: isApk ? 'Android Package Installer' : 'USB Update Archive',
            protocol: 'unknown',
            locked: false
          },
          usbUpdateFileName: safeFileName,
          provenance: {
            source: 'stock-image',
            description: `Software package "${safeFileName}" loaded from disk. This is not a live dump of your unit.`
          },
          partitions: [
            {
              name: partName,
              kind: 'software',
              offsetBytes: 0,
              maxBytes,
              eraseBlockBytes: 4096,
              pageSizeBytes: 2048,
              filesystem: isApk ? 'apk' : 'zip',
              expectedMagicHex: '504b0304',
              protected: false,
              immutable: false,
              readable: true,
              writable: true
            }
          ],
          notes: [
            `Loaded ${safeFileName} offline for inspection and AI-assisted modification.`,
            'Original file stays preserved as your safety backup.'
          ]
        };

        const device: DiscoveredDevice = {
          id: deviceId,
          transportKind: 'offline-file',
          usb: {
            vendorId: 0,
            productId: 0,
            manufacturerName: constraints.identity.manufacturer,
            productName: safeFileName
          },
          chipset,
          connected: false
        };

        const artifacts = new Map<string, { meta: CapturedArtifactMeta; data: Uint8Array }>();
        artifacts.set(partName, {
          meta: {
            id: `${deviceId}-${partName}`,
            partitionName: partName,
            fileName: safeFileName,
            kind: 'software',
            offsetBytes: 0,
            sizeBytes: bytes.byteLength,
            sha256: sha,
            capturedAt: new Date().toISOString(),
            verifiedReadback: true
          },
          data: new Uint8Array(bytes)
        });

        this.entries.set(deviceId, {
          device,
          constraints,
          artifacts,
          usbUpdateFileName: safeFileName
        });
        this.addLog('info', 'discover', `Loaded offline ${isApk ? 'APK' : 'ZIP'} "${safeFileName}".`);
        return { ...device };
      } catch {
        // Fall through to raw binary firmware handler if malformed zip
      }
    }

    // 2.5 Exported Text / INI Configuration Files (e.g. Melis config.ini, sys_config.fex, .cfg, .json, .txt)
    const isTextConfigExt =
      lowerName.endsWith('.ini') ||
      lowerName.endsWith('.cfg') ||
      lowerName.endsWith('.fex') ||
      lowerName.endsWith('.json') ||
      lowerName.endsWith('.txt');
    if (!isZip && isTextConfigExt && bytes.byteLength <= 4 * 1024 * 1024) {
      const textContent = textDecoder.decode(bytes);
      const lowerContent = textContent.toLowerCase();
      const ini = parseIniKeyValues(textContent);
      const appUpdateFile = ini['appUpdateFile'] ?? '';
      const mcuUpdateFile = ini['mcuUpdateFile'] ?? '';
      const isF133 =
        lowerContent.includes('f133') ||
        lowerContent.includes('melis') ||
        lowerName.includes('f133') ||
        lowerName.includes('melis') ||
        appUpdateFile.toLowerCase().includes('f133');
      const sha = await sha256Hex(bytes);
      const deviceId = `offline-${safeFileName}-${sha.slice(0, 8)}`;
      const maxBytes = Math.max(alignUp(bytes.byteLength * 4, 4096), 64 * 1024);
      const socFamily = isF133 ? 'Allwinner' : 'Embedded Media Player';
      const boardName = isF133 ? 'allwinner-f133-melis' : 'headunit-config';
      const displayHint = findDisplayHint(bytes);

      const extraNotes: string[] = [];
      if (appUpdateFile) {
        extraNotes.push(`Detected app firmware update filename: ${appUpdateFile}`);
      }
      if (mcuUpdateFile) {
        extraNotes.push(`Detected MCU firmware update filename: ${mcuUpdateFile}`);
      }
      const uiSummary = [
        ini['uiType'] ? `uiType=${ini['uiType']}` : '',
        ini['uiID'] ? `uiID=${ini['uiID']}` : '',
        ini['uiBpp'] ? `uiBpp=${ini['uiBpp']}` : '',
        ini['lvdsBits'] ? `lvdsBits=${ini['lvdsBits']}` : '',
        ini['rotateAngle'] ? `rotateAngle=${ini['rotateAngle']}` : ''
      ]
        .filter(Boolean)
        .join(', ');
      if (uiSummary) {
        extraNotes.push(`UI / Display config: ${uiSummary}`);
      }
      const brandSummary = [
        ini['carplayCarName'] ? `carplayCarName=${ini['carplayCarName']}` : '',
        ini['btLocalName'] ? `btLocalName=${ini['btLocalName']}` : '',
        ini['logoPassword'] ? `logoPassword=${ini['logoPassword']}` : '',
        ini['factoryPaswword'] ? `factoryPaswword=${ini['factoryPaswword']}` : ''
      ]
        .filter(Boolean)
        .join(', ');
      if (brandSummary) {
        extraNotes.push(`Identity & menus: ${brandSummary}`);
      }
      const tuningSummary = [
        ini['maxVolume'] ? `maxVolume=${ini['maxVolume']}` : '',
        ini['startUpDefVolume'] ? `startUpDefVolume=${ini['startUpDefVolume']}` : '',
        ini['backLightDay'] ? `backLightDay=${ini['backLightDay']}` : '',
        ini['backLightNight'] ? `backLightNight=${ini['backLightNight']}` : ''
      ]
        .filter(Boolean)
        .join(', ');
      if (tuningSummary) {
        extraNotes.push(`Audio & backlight: ${tuningSummary}`);
      }

      const chipset: ChipsetMatch = {
        matched: isF133,
        socFamily,
        chipsetCandidates: isF133
          ? ['Allwinner F133 / D1s (Melis)', '1-DIN MP5 CarPlay Unit']
          : ['Head-Unit Configuration File'],
        deviceCategory: 'car-head-unit',
        protocol: 'unknown',
        supportLevel: 'direct-supported',
        confidence: isF133 ? 'high' : 'medium',
        notes: `Loaded head-unit configuration file "${safeFileName}" (${bytes.byteLength} bytes). Ready to customize in AI Workspace and export back to your USB stick.`,
        driverHints: [
          `After editing, copy the updated ${safeFileName} back onto a FAT32 USB flash drive and import it from Settings -> Factory Settings on your car screen.`
        ]
      };

      const constraints: HardwareConstraints = {
        schemaVersion: SCHEMA_VERSION,
        deviceId,
        capturedAt: new Date().toISOString(),
        identity: {
          vendorId: isF133 ? 0x1f3a : 0x0000,
          productId: 0x0000,
          manufacturer: socFamily,
          product: `${fileName} (${socFamily})`,
          serialNumber: sha.slice(0, 12),
          socFamily,
          boardName,
          architecture: isF133 ? 'riscv64' : 'armv7l',
          abi: isF133 ? 'lp64d' : 'armeabi-v7a'
        },
        memory: isF133
          ? { ramBytes: 64 * 1024 * 1024, usableRamBytes: 48 * 1024 * 1024 }
          : { ramBytes: 0, usableRamBytes: 0 },
        storage: {
          type: 'spi-nor',
          totalBytes: maxBytes,
          pageSizeBytes: 1,
          eraseBlockBytes: 4096,
          requireEraseBlockAlignment: false
        },
        ...(displayHint ? { display: displayHint } : {}),
        bootloader: {
          type: 'USB Flash Drive Config Export / Import',
          protocol: 'unknown',
          locked: false
        },
        usbUpdateFileName: safeFileName,
        provenance: {
          source: 'user-export',
          description: `Configuration file "${safeFileName}" exported from the device's factory menu to a FAT32 USB stick by the owner.`
        },
        partitions: [
          {
            name: 'device_config',
            kind: 'config',
            offsetBytes: 0,
            maxBytes,
            eraseBlockBytes: 4096,
            pageSizeBytes: 1,
            filesystem: 'raw',
            protected: false,
            immutable: false,
            readable: true,
            writable: true
          }
        ],
        notes: [
          `Loaded configuration file "${safeFileName}" (${bytes.byteLength} bytes).`,
          ...extraNotes,
          'Original file stays preserved as your safety backup.'
        ]
      };

      const device: DiscoveredDevice = {
        id: deviceId,
        transportKind: 'offline-file',
        usb: {
          vendorId: constraints.identity.vendorId,
          productId: constraints.identity.productId,
          manufacturerName: socFamily,
          productName: fileName
        },
        chipset,
        connected: false
      };

      const artifacts = new Map<string, { meta: CapturedArtifactMeta; data: Uint8Array }>();
      artifacts.set('device_config', {
        meta: {
          id: `${deviceId}-device_config`,
          partitionName: 'device_config',
          fileName: safeFileName,
          kind: 'config',
          offsetBytes: 0,
          sizeBytes: bytes.byteLength,
          sha256: sha,
          capturedAt: new Date().toISOString(),
          verifiedReadback: true
        },
        data: new Uint8Array(bytes)
      });

      this.entries.set(deviceId, {
        device,
        constraints,
        artifacts,
        usbUpdateFileName: safeFileName
      });
      this.addLog('info', 'discover', `Loaded offline config "${safeFileName}" (${socFamily}).`);
      return { ...device };
    }

    // 3. Raw Binary Firmware Images (Sunplus ISPBOOOT.BIN, Allwinner Melis/Imagewty, SquashFS, Rockchip, SPI flash dumps)
    const sha = await sha256Hex(bytes);
    const deviceId = `offline-${safeFileName}-${sha.slice(0, 8)}`;

    const isSunplus =
      lowerName.includes('ispbooot') ||
      containsAsciiToken(bytes, 'ISPBOOOT') ||
      containsAsciiToken(bytes, 'SPHE8368') ||
      containsAsciiToken(bytes, 'SPHE8288');
    const hasMelisToken =
      containsAsciiToken(bytes, 'MELIS', 65536) ||
      containsAsciiToken(bytes, 'Melis-', 65536) ||
      containsAsciiToken(bytes, 'F133', 65536);
    const isAllwinnerImg =
      containsAsciiToken(bytes, 'IMAGEWTY', 256) ||
      containsAsciiToken(bytes, 'eGON.BT0', 256) ||
      hasMelisToken ||
      lowerName.includes('melis') ||
      lowerName.includes('f133') ||
      lowerName.includes('t113');
    const isF133Melis =
      isAllwinnerImg &&
      (lowerName.includes('f133') ||
        lowerName.includes('melis') ||
        containsAsciiToken(bytes, 'F133', 65536) ||
        containsAsciiToken(bytes, 'Melis-', 65536));
    const isRockchipImg =
      startsWithBytes(bytes, [0x52, 0x4b, 0x46, 0x57]) || // RKFW
      startsWithBytes(bytes, [0x52, 0x4b, 0x41, 0x46]);   // RKAF
    const isSquashFs = startsWithBytes(bytes, [0x68, 0x73, 0x71, 0x73]); // hsqs
    const isAndroidBoot = startsWithBytes(bytes, [0x41, 0x4e, 0x44, 0x52, 0x4f, 0x49, 0x44, 0x21]);

    let socFamily = 'Embedded Media Player';
    let boardName = 'usb-firmware-image';
    let filesystem: PartitionConstraint['filesystem'] = 'raw';
    let expectedMagicHex: string | undefined;
    let usbUpdateFileName = safeFileName;
    let storageType: HardwareConstraints['storage']['type'] = 'spi-nor';
    let architecture = 'armv7l';
    let abi = 'armeabi-v7a';
    let memory = { ramBytes: 0, usableRamBytes: 0 };

    if (isSunplus) {
      socFamily = 'Sunplus';
      boardName = 'sphe-mp5-headunit';
      filesystem = 'ispbooot';
      usbUpdateFileName = lowerName.includes('ispbooot') ? fileName : 'ISPBOOOT.BIN';
      storageType = 'spi-nand';
    } else if (isAllwinnerImg) {
      socFamily = 'Allwinner';
      boardName = isF133Melis ? 'allwinner-f133-melis' : 'allwinner-melis-mp5';
      filesystem = 'melis';
      storageType = 'spi-nor';
      if (isF133Melis) {
        architecture = 'riscv64';
        abi = 'lp64d';
        memory = { ramBytes: 64 * 1024 * 1024, usableRamBytes: 48 * 1024 * 1024 };
      }
    } else if (isRockchipImg) {
      socFamily = 'Rockchip';
      boardName = 'rockchip-update-img';
      filesystem = 'rkfw';
      expectedMagicHex = bytesToHexPrefix(bytes, 4);
      storageType = 'emmc';
    } else if (isSquashFs) {
      socFamily = 'Embedded Linux';
      boardName = 'squashfs-rootfs';
      filesystem = 'squashfs';
      expectedMagicHex = '68737173';
      storageType = 'spi-nand';
    } else if (isAndroidBoot) {
      socFamily = 'Android / Linux';
      boardName = 'android-boot-img';
      filesystem = 'android-boot';
      expectedMagicHex = '414e44524f494421';
      storageType = 'emmc';
    }

    const displayHint = findDisplayHint(bytes);
    const eraseBlockBytes = 4096;
    const maxBytes = alignUp(bytes.byteLength, eraseBlockBytes);
    const partName = isSquashFs ? 'rootfs' : 'firmware_image';

    const chipset: ChipsetMatch = {
      matched: isSunplus || isAllwinnerImg || isRockchipImg || isSquashFs || isAndroidBoot,
      socFamily,
      chipsetCandidates: isSunplus
        ? ['Sunplus SPHE8368', 'Sunplus SPHE8288', '1-DIN MP5 CarPlay Unit']
        : isAllwinnerImg
          ? ['Allwinner F133 / D1s (Melis)', 'Allwinner F1C200s (Melis)', 'Allwinner T113']
          : [boardName],
      deviceCategory: 'car-head-unit',
      protocol: 'unknown',
      supportLevel: 'direct-supported',
      confidence: isSunplus || isAllwinnerImg || isRockchipImg ? 'high' : 'medium',
      notes: `Loaded offline firmware image "${safeFileName}" (${bytes.byteLength} bytes). Embedded graphics/configs will be unpacked into editable slots for AI modification.`,
      driverHints: [
        `To install on a USB-stick-updating car unit, copy the final ${usbUpdateFileName} onto a FAT32 USB flash drive.`
      ]
    };

    const constraints: HardwareConstraints = {
      schemaVersion: SCHEMA_VERSION,
      deviceId,
      capturedAt: new Date().toISOString(),
      identity: {
        vendorId: isSunplus ? 0x04fc : isAllwinnerImg ? 0x1f3a : isRockchipImg ? 0x2207 : 0x0000,
        productId: 0x0000,
        manufacturer: socFamily,
        product: `${fileName} (${socFamily})`,
        serialNumber: sha.slice(0, 12),
        socFamily,
        boardName,
        architecture,
        abi
      },
      memory,
      storage: {
        type: storageType,
        totalBytes: maxBytes,
        pageSizeBytes: 2048,
        eraseBlockBytes,
        requireEraseBlockAlignment: false
      },
      ...(displayHint ? { display: displayHint } : {}),
      bootloader: {
        type: 'USB Flash Drive / Offline Firmware Image',
        protocol: 'unknown',
        locked: false
      },
      usbUpdateFileName,
      provenance: {
        source: 'stock-image',
        description: `Firmware image "${fileName}" loaded from disk. Verify it matches your exact board before flashing; this is not a dump of your unit.`
      },
      partitions: [
        {
          name: partName,
          kind: isSquashFs ? 'rootfs' : 'firmware',
          offsetBytes: 0,
          maxBytes,
          eraseBlockBytes,
          pageSizeBytes: 2048,
          filesystem,
          ...(expectedMagicHex ? { expectedMagicHex } : {}),
          protected: false,
          immutable: false,
          readable: true,
          writable: true
        }
      ],
      notes: [
        `Loaded offline firmware file "${fileName}" (${bytes.byteLength} bytes).`,
        `Target USB flash drive update filename: ${usbUpdateFileName}.`
      ]
    };

    const device: DiscoveredDevice = {
      id: deviceId,
      transportKind: 'offline-file',
      usb: {
        vendorId: constraints.identity.vendorId,
        productId: constraints.identity.productId,
        manufacturerName: socFamily,
        productName: fileName
      },
      chipset,
      connected: false
    };

    const artifacts = new Map<string, { meta: CapturedArtifactMeta; data: Uint8Array }>();
    artifacts.set(partName, {
      meta: {
        id: `${deviceId}-${partName}`,
        partitionName: partName,
        fileName: safeFileName,
        kind: isSquashFs ? 'rootfs' : 'firmware',
        offsetBytes: 0,
        sizeBytes: bytes.byteLength,
        sha256: sha,
        capturedAt: new Date().toISOString(),
        verifiedReadback: true
      },
      data: new Uint8Array(bytes)
    });

    this.entries.set(deviceId, {
      device,
      constraints,
      artifacts,
      usbUpdateFileName
    });
    this.addLog('info', 'discover', `Loaded offline firmware "${safeFileName}" (${socFamily}).`);
    return { ...device };
  }

  public async listDevices(): Promise<DiscoveredDevice[]> {
    return Array.from(this.entries.values()).map((e) => ({
      ...e.device,
      connected: this.connectedId === e.device.id
    }));
  }

  public async connect(deviceId: string): Promise<DiscoveredDevice> {
    const entry = this.entries.get(deviceId);
    if (!entry) {
      throw new TransportError('DEVICE_NOT_FOUND', `Offline firmware "${deviceId}" is not loaded.`);
    }
    this.connectedId = deviceId;
    entry.device = { ...entry.device, connected: true };
    this.addLog('info', 'connect', `Opened offline firmware workspace for ${deviceId}.`);
    return { ...entry.device };
  }

  public async disconnect(): Promise<void> {
    if (this.connectedId) {
      const prev = this.entries.get(this.connectedId);
      if (prev) prev.device = { ...prev.device, connected: false };
    }
    this.connectedId = null;
    this.addLog('info', 'disconnect', 'Closed offline firmware file.');
  }

  public isConnected(): boolean {
    return this.connectedId !== null && this.entries.has(this.connectedId);
  }

  public getConnectedDevice(): DiscoveredDevice | null {
    if (!this.connectedId) return null;
    const entry = this.entries.get(this.connectedId);
    return entry ? { ...entry.device, connected: true } : null;
  }

  private requireActive(): LoadedOfflineFirmware {
    if (!this.connectedId) {
      throw new TransportError('NOT_CONNECTED', 'No offline firmware file is loaded.');
    }
    const entry = this.entries.get(this.connectedId);
    if (!entry) {
      throw new TransportError('NOT_CONNECTED', 'Offline firmware entry was cleared.');
    }
    return entry;
  }

  public getUsbUpdateFileName(): string | null {
    if (!this.connectedId) return null;
    return this.entries.get(this.connectedId)?.usbUpdateFileName ?? null;
  }

  public getUpdatedImageBytes(partitionName: string): Uint8Array | null {
    if (!this.connectedId) return null;
    const entry = this.entries.get(this.connectedId);
    const art = entry?.artifacts.get(partitionName);
    return art ? new Uint8Array(art.data) : null;
  }

  public async readHardwareConstraints(): Promise<HardwareConstraints> {
    return this.lock.runExclusive('readHardwareConstraints', async () => {
      const active = this.requireActive();
      return JSON.parse(JSON.stringify(active.constraints)) as HardwareConstraints;
    });
  }

  public async readArtifact(
    partitionName: string,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ meta: CapturedArtifactMeta; data: Uint8Array }> {
    return this.lock.runExclusive(`readArtifact:${partitionName}`, async () => {
      throwIfAborted(signal);
      const active = this.requireActive();
      const art = active.artifacts.get(partitionName);
      if (!art) {
        throw new TransportError('DEVICE_NOT_FOUND', `Partition "${partitionName}" was not found in offline firmware.`);
      }
      onProgress?.({
        stage: 'read',
        artifactName: partitionName,
        bytesProcessed: art.data.byteLength,
        totalBytes: art.data.byteLength,
        percent: 100,
        message: `Loaded ${partitionName} (${art.data.byteLength} bytes)`
      });
      return {
        meta: { ...art.meta },
        data: new Uint8Array(art.data)
      };
    });
  }

  public async writeArtifact(
    partitionName: string,
    data: Uint8Array,
    onProgress?: (ev: ProgressEvent) => void,
    signal?: AbortSignal
  ): Promise<{ bytesWritten: number; readbackSha256?: string }> {
    return this.lock.runExclusive(`writeArtifact:${partitionName}`, async () => {
      throwIfAborted(signal);
      const active = this.requireActive();
      const existing = active.artifacts.get(partitionName);
      if (!existing) {
        throw new TransportError('DEVICE_NOT_FOUND', `Partition "${partitionName}" does not exist.`);
      }
      const copy = new Uint8Array(data);
      const sha = await sha256Hex(copy);
      active.artifacts.set(partitionName, {
        meta: {
          ...existing.meta,
          sizeBytes: copy.byteLength,
          sha256: sha,
          capturedAt: new Date().toISOString()
        },
        data: copy
      });
      onProgress?.({
        stage: 'write',
        artifactName: partitionName,
        bytesProcessed: copy.byteLength,
        totalBytes: copy.byteLength,
        percent: 100,
        message: `Prepared updated ${active.usbUpdateFileName} (${copy.byteLength} bytes)`
      });
      this.addLog('info', 'write', `Staged updated offline image for ${partitionName} (${copy.byteLength} bytes).`);
      return {
        bytesWritten: copy.byteLength,
        readbackSha256: sha
      };
    });
  }

  public async verifyPartition(partitionName: string, expectedSha256: string): Promise<boolean> {
    const active = this.requireActive();
    const art = active.artifacts.get(partitionName);
    if (!art) return false;
    const sha = await sha256Hex(art.data);
    return sha === expectedSha256.toLowerCase();
  }

  public getLog(): TransportLogEntry[] {
    return [...this.logs];
  }
}
