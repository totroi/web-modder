export type ProtocolKind =
  | 'fastboot'
  | 'adb'
  | 'allwinner-fel'
  | 'usb-dfu'
  | 'cdc-acm'
  | 'rockchip-rockusb'
  | 'mediatek-brom'
  | 'qualcomm-edl'
  | 'sunplus-isp'
  | 'sigmastar-isp'
  | 'mass-storage'
  | 'mtp'
  | 'simulated'
  | 'unknown';

export type ProtocolSupportLevel = 'direct-supported' | 'bridge-supported' | 'advisory-only';

export interface UsbInterfaceDescriptorSummary {
  interfaceNumber: number;
  interfaceClass: number;
  interfaceSubclass: number;
  interfaceProtocol: number;
}

export interface UsbDeviceDescriptorInput {
  vendorId: number;
  productId: number;
  manufacturerName?: string;
  productName?: string;
  serialNumber?: string;
  interfaces?: UsbInterfaceDescriptorSummary[];
}

export interface ChipsetMatch {
  matched: boolean;
  socFamily: string;
  chipsetCandidates: string[];
  deviceCategory:
    | 'car-head-unit'
    | 'carplay-dongle'
    | 'embedded-mcu'
    | 'android-device'
    | 'generic-usb'
    | 'unknown';
  protocol: ProtocolKind;
  supportLevel: ProtocolSupportLevel;
  confidence: 'high' | 'medium' | 'low';
  notes: string;
  driverHints: string[];
}

export interface IdentifyChipsetOptions {
  availableBridgeTools?: string[];
}

function hasInterface(
  interfaces: UsbInterfaceDescriptorSummary[] | undefined,
  cls: number,
  sub?: number,
  proto?: number
): boolean {
  if (!interfaces || interfaces.length === 0) return false;
  return interfaces.some(
    (iface) =>
      iface.interfaceClass === cls &&
      (sub === undefined || iface.interfaceSubclass === sub) &&
      (proto === undefined || iface.interfaceProtocol === proto)
  );
}

export function identifyChipset(
  descriptor: UsbDeviceDescriptorInput,
  options?: IdentifyChipsetOptions
): ChipsetMatch {
  const vid = descriptor.vendorId & 0xffff;
  const pid = descriptor.productId & 0xffff;
  const interfaces = descriptor.interfaces ?? [];
  const tools = new Set(options?.availableBridgeTools ?? []);

  // 1. Allwinner (0x1F3A) and Google Android Fastboot/ADB (0x18D1)
  if (vid === 0x1f3a) {
    if (pid === 0xefe8) {
      return {
        matched: true,
        socFamily: 'Allwinner',
        chipsetCandidates: ['Allwinner F133', 'Allwinner T113', 'Allwinner V851', 'Allwinner H616', 'Allwinner A133'],
        deviceCategory: 'car-head-unit',
        protocol: 'allwinner-fel',
        supportLevel: 'direct-supported',
        confidence: 'high',
        notes: 'Allwinner USB FEL bootloader mode detected. Supports direct SRAM/device ID reads via WebUSB or full SPI flash dump/flash via Companion Bridge (xfel recommended for F133/D1s RISC-V, or sunxi-fel).',
        driverHints: [
          'On Windows, bind WinUSB to USB VID_1F3A&PID_EFE8 using Zadig.',
          'For full SPI NOR/NAND dumps on F133 / D1s RISC-V or ARM Allwinner units, use Companion Bridge with `xfel` (recommended) or `sunxi-fel`.'
        ]
      };
    }
    if (pid === 0x1007) {
      return {
        matched: true,
        socFamily: 'Allwinner',
        chipsetCandidates: ['Allwinner T113', 'Allwinner F133', 'Allwinner A133', 'Allwinner H616'],
        deviceCategory: 'car-head-unit',
        protocol: 'fastboot',
        supportLevel: 'direct-supported',
        confidence: 'high',
        notes: 'Allwinner Fastboot bootloader interface detected. Supports direct WebUSB Fastboot variable readout and flashing.',
        driverHints: ['On Windows, ensure WinUSB / Android Bootloader Interface driver is bound.']
      };
    }
    if (pid === 0x1001) {
      return {
        matched: true,
        socFamily: 'Allwinner',
        chipsetCandidates: ['Allwinner A133', 'Allwinner T507', 'Allwinner H616'],
        deviceCategory: 'car-head-unit',
        protocol: 'adb',
        supportLevel: 'bridge-supported',
        confidence: 'high',
        notes: 'Allwinner ADB debug mode detected. Direct WebUSB ADB is blocked by host/daemon locking; use Companion Bridge with adb.',
        driverHints: ['Start Companion Bridge with `adb` in PATH.', 'Accept the RSA USB debugging prompt on the head-unit screen if shown.']
      };
    }
    if (pid === 0x1010) {
      return {
        matched: true,
        socFamily: 'Allwinner',
        chipsetCandidates: ['Allwinner F133', 'Allwinner T113', 'Allwinner V851'],
        deviceCategory: 'car-head-unit',
        protocol: 'mass-storage',
        supportLevel: 'advisory-only',
        confidence: 'high',
        notes: 'Allwinner USB Mass Storage mode detected. OS claims mass-storage interfaces exclusively; switch device to FEL or Fastboot mode to read/flash raw partitions.',
        driverHints: ['Hold recovery/FEL button or reboot into Fastboot (`reboot bootloader`) before connecting.']
      };
    }
    return {
      matched: true,
      socFamily: 'Allwinner',
      chipsetCandidates: ['Allwinner SoC (Unspecified PID)'],
      deviceCategory: 'car-head-unit',
      protocol: hasInterface(interfaces, 0xff, 0x42, 0x03) ? 'fastboot' : 'unknown',
      supportLevel: hasInterface(interfaces, 0xff, 0x42, 0x03) ? 'direct-supported' : 'advisory-only',
      confidence: 'medium',
      notes: `Allwinner USB device (PID 0x${pid.toString(16).padStart(4, '0')}) detected.`,
      driverHints: ['Inspect USB interface descriptors or boot device into FEL (0xEFE8) / Fastboot (0x1007).']
    };
  }

  if (vid === 0x18d1 && pid === 0x4ee7) {
    return {
      matched: true,
      socFamily: 'Android / Allwinner',
      chipsetCandidates: ['Allwinner Car Head-Unit', 'Generic Android Device'],
      deviceCategory: 'android-device',
      protocol: 'adb',
      supportLevel: 'bridge-supported',
      confidence: 'high',
      notes: 'Google/Android ADB composite interface detected. Use Companion Bridge with `adb` for safe readout and file pulls.',
      driverHints: ['Install Google USB Driver on Windows or use Companion Bridge with `adb` installed.']
    };
  }

  // 2. Rockchip (0x2207)
  if (vid === 0x2207) {
    const knownRockusbPids = new Set([0x320c, 0x330c, 0x350a, 0x300a, 0x310b]);
    if (knownRockusbPids.has(pid)) {
      const hasRkTool = tools.has('rkdeveloptool');
      return {
        matched: true,
        socFamily: 'Rockchip',
        chipsetCandidates: ['Rockchip PX5 (RK3368)', 'Rockchip PX6 (RK3399)', 'Rockchip RK3326', 'Rockchip RK3566'],
        deviceCategory: 'car-head-unit',
        protocol: 'rockchip-rockusb',
        supportLevel: hasRkTool ? 'bridge-supported' : 'advisory-only',
        confidence: 'high',
        notes: hasRkTool
          ? 'Rockchip MaskROM / Loader (Rockusb) detected with `rkdeveloptool` ready on Companion Bridge for partition table readout (`ppt`), capture (`rl`), and flashing (`wl`).'
          : 'Rockchip MaskROM / Loader (Rockusb) detected. Direct browser WebUSB does not implement proprietary Rockusb loader downloads; install `rkdeveloptool` for Companion Bridge or reboot to Fastboot/ADB.',
        driverHints: [
          'Install Rockchip DriverAssistant (Windows) or udev rule for VID 0x2207 (Linux).',
          hasRkTool
            ? 'Connect via Companion Bridge (`rkdeveloptool`) to read partitions and flash safely.'
            : 'Install `rkdeveloptool` for Companion Bridge MaskROM/Loader access, or reboot the head-unit to Fastboot/ADB.'
        ]
      };
    }
  }

  // 3. MediaTek (0x0E8D)
  if (vid === 0x0e8d) {
    if (pid === 0x0003 || pid === 0x2000) {
      const modeName = pid === 0x0003 ? 'BROM VCOM' : 'Preloader';
      return {
        matched: true,
        socFamily: 'MediaTek',
        chipsetCandidates: ['MT8127', 'MT8321', 'MT6765', 'MT8666'],
        deviceCategory: 'car-head-unit',
        protocol: 'mediatek-brom',
        supportLevel: 'advisory-only',
        confidence: 'high',
        notes: `MediaTek ${modeName} mode detected. BROM/Preloader enumerates briefly and requires a Download Agent (DA) handshake; WebModder will not fabricate flash reads/writes.`,
        driverHints: [
          'Use mtkclient or MediaTek SP Flash Tool with the matching scatter/DA file for your head-unit.',
          'On Windows, install MediaTek VCOM USB drivers.'
        ]
      };
    }
    if (pid === 0x201c) {
      const isMtpOnly = hasInterface(interfaces, 0x06, 0x01, 0x01) && !hasInterface(interfaces, 0xff, 0x42, 0x01);
      return {
        matched: true,
        socFamily: 'MediaTek',
        chipsetCandidates: ['MT8127', 'MT8321', 'MT6765', 'MT8666'],
        deviceCategory: 'car-head-unit',
        protocol: isMtpOnly ? 'mtp' : 'adb',
        supportLevel: isMtpOnly ? 'advisory-only' : 'bridge-supported',
        confidence: 'high',
        notes: isMtpOnly
          ? 'MediaTek MTP file transfer mode detected. Switch the head-unit to USB Debugging (ADB) or Fastboot to inspect partitions.'
          : 'MediaTek ADB debug interface detected. Connect via Companion Bridge with `adb` installed.',
        driverHints: ['Enable Developer Options -> USB Debugging on the head-unit, or reboot to Fastboot.']
      };
    }
  }

  // 4. Qualcomm EDL 9008 (0x05C6:0x9008)
  if (vid === 0x05c6 && pid === 0x9008) {
    return {
      matched: true,
      socFamily: 'Qualcomm Snapdragon',
      chipsetCandidates: ['Snapdragon 450', 'Snapdragon 625', 'Snapdragon 662', 'Snapdragon 665'],
      deviceCategory: 'car-head-unit',
      protocol: 'qualcomm-edl',
      supportLevel: 'advisory-only',
      confidence: 'high',
      notes: 'Qualcomm HS-USB QDLoader 9008 (EDL Sahara/Firehose) detected. Requires a device-signed Firehose programmer (.elf/.mbn); marked advisory-only to prevent unsafe or fabricated operations.',
      driverHints: [
        'Use QFIL / `edl` CLI with your exact board-signed `prog_firehose_*.elf` programmer.',
        'For safer software-level capture, boot the head-unit normally and connect via ADB or Fastboot.'
      ]
    };
  }

  // 5. Sunplus CarPlay Dongles (0x04FC:0x8368 / 0x04FC:0xFFFF)
  if (vid === 0x04fc && (pid === 0x8368 || pid === 0xffff)) {
    if (hasInterface(interfaces, 0xfe, 0x01)) {
      return {
        matched: true,
        socFamily: 'Sunplus',
        chipsetCandidates: ['Sunplus SPHE8368', 'Sunplus SPHE8388'],
        deviceCategory: 'carplay-dongle',
        protocol: 'usb-dfu',
        supportLevel: 'direct-supported',
        confidence: 'high',
        notes: 'Sunplus CarPlay dongle exposing USB DFU interface. Direct WebUSB DFU capture and flashing supported.',
        driverHints: ['On Windows, bind WinUSB with Zadig if DFU interface is blocked.']
      };
    }
    if (hasInterface(interfaces, 0x02, 0x02)) {
      return {
        matched: true,
        socFamily: 'Sunplus',
        chipsetCandidates: ['Sunplus SPHE8368', 'Sunplus SPHE8388'],
        deviceCategory: 'carplay-dongle',
        protocol: 'cdc-acm',
        supportLevel: 'direct-supported',
        confidence: 'high',
        notes: 'Sunplus CarPlay dongle exposing CDC-ACM console. Read-only hardware probing supported via WebSerial.',
        driverHints: ['Use WebSerial at 115200 baud for read-only console telemetry; switch to DFU or ISP for binary firmware.']
      };
    }
    return {
      matched: true,
      socFamily: 'Sunplus',
      chipsetCandidates: ['Sunplus SPHE8368', 'Sunplus SPHE8388'],
      deviceCategory: 'carplay-dongle',
      protocol: 'sunplus-isp',
      supportLevel: 'advisory-only',
      confidence: 'high',
      notes: 'Sunplus SPHE8368/8388 CarPlay dongle in proprietary ISP mode. Expose CDC-ACM or DFU mode or use vendor ISP programmer.',
      driverHints: ['Check if dongle enters DFU or CDC-ACM console when power-cycled with update button held.']
    };
  }

  // 6. SigmaStar & Common USB-UART Bridges -> cdc-acm (direct-supported)
  if (vid === 0x1b20 && pid === 0x0201) {
    return {
      matched: true,
      socFamily: 'SigmaStar',
      chipsetCandidates: ['SigmaStar SSD201', 'SigmaStar SSD202D'],
      deviceCategory: 'carplay-dongle',
      protocol: 'cdc-acm',
      supportLevel: 'direct-supported',
      confidence: 'high',
      notes: 'SigmaStar SSD201/SSD202D CDC-ACM interface detected. Read-only hardware telemetry probing supported via WebSerial.',
      driverHints: ['Connect via WebSerial (115200 8N1) to read /proc/cpuinfo, /proc/mtd, and /proc/meminfo.']
    };
  }

  if (
    (vid === 0x10c4 && pid === 0xea60) ||
    (vid === 0x1a86 && pid === 0x7523) ||
    (vid === 0x0403 && pid === 0x6001)
  ) {
    const adapterName =
      vid === 0x10c4 ? 'Silicon Labs CP210x' : vid === 0x1a86 ? 'WCH CH340' : 'FTDI FT232R';
    return {
      matched: true,
      socFamily: `USB-UART (${adapterName})`,
      chipsetCandidates: ['SigmaStar SSD201/SSD202D UART', 'Allwinner/U-Boot Serial Console', 'Embedded Linux UART'],
      deviceCategory: 'embedded-mcu',
      protocol: 'cdc-acm',
      supportLevel: 'direct-supported',
      confidence: 'high',
      notes: `${adapterName} USB-UART bridge detected. Supports non-destructive U-Boot / Linux serial hardware constraint probing via WebSerial.`,
      driverHints: ['Select the COM/ttyUSB port in WebSerial at 115200 baud.', 'Binary partition dumps require Fastboot/DFU/FEL or Companion Bridge.']
    };
  }

  // 7. STM32 / GD32 DFU
  if (vid === 0x0483 && pid === 0xdf11) {
    return {
      matched: true,
      socFamily: 'STMicroelectronics STM32',
      chipsetCandidates: ['STM32F1/F4/F7/H7 MCU'],
      deviceCategory: 'embedded-mcu',
      protocol: 'usb-dfu',
      supportLevel: 'direct-supported',
      confidence: 'high',
      notes: 'STM32 internal DFU bootloader detected. Direct WebUSB DFU 1.1 capture and flashing supported.',
      driverHints: ['On Windows, replace STTub30 with WinUSB via Zadig for WebUSB DFU access.']
    };
  }
  if (vid === 0x28e9 && pid === 0x0189) {
    return {
      matched: true,
      socFamily: 'GigaDevice GD32',
      chipsetCandidates: ['GD32F1/F3/F4 MCU'],
      deviceCategory: 'embedded-mcu',
      protocol: 'usb-dfu',
      supportLevel: 'direct-supported',
      confidence: 'high',
      notes: 'GigaDevice GD32 USB DFU bootloader detected. Direct WebUSB DFU 1.1 capture and flashing supported.',
      driverHints: ['On Windows, bind WinUSB via Zadig for direct WebUSB DFU access.']
    };
  }

  // 8. Class-based fallbacks
  if (hasInterface(interfaces, 0xff, 0x42, 0x03)) {
    return {
      matched: true,
      socFamily: descriptor.manufacturerName || 'Generic Fastboot Device',
      chipsetCandidates: [descriptor.productName || 'Fastboot Bootloader'],
      deviceCategory: 'android-device',
      protocol: 'fastboot',
      supportLevel: 'direct-supported',
      confidence: 'medium',
      notes: 'USB interface matches Android Fastboot class (0xFF/0x42/0x03). Direct WebUSB Fastboot supported.',
      driverHints: ['On Windows, bind WinUSB via Zadig if the Android Bootloader Interface is claimed by another driver.']
    };
  }

  if (hasInterface(interfaces, 0xff, 0x42, 0x01)) {
    return {
      matched: true,
      socFamily: descriptor.manufacturerName || 'Generic ADB Device',
      chipsetCandidates: [descriptor.productName || 'Android Debug Bridge Target'],
      deviceCategory: 'android-device',
      protocol: 'adb',
      supportLevel: 'bridge-supported',
      confidence: 'medium',
      notes: 'USB interface matches ADB class (0xFF/0x42/0x01). Use Companion Bridge with `adb` in PATH.',
      driverHints: ['Direct browser ADB is blocked when host adb server runs; connect through Companion Bridge.']
    };
  }

  if (hasInterface(interfaces, 0xfe, 0x01)) {
    return {
      matched: true,
      socFamily: descriptor.manufacturerName || 'Generic USB DFU Device',
      chipsetCandidates: [descriptor.productName || 'USB DFU 1.1 Target'],
      deviceCategory: 'embedded-mcu',
      protocol: 'usb-dfu',
      supportLevel: 'direct-supported',
      confidence: 'medium',
      notes: 'USB interface matches USB DFU class (0xFE/0x01). Direct WebUSB DFU supported.',
      driverHints: ['Ensure WinUSB is bound on Windows if WebUSB reports permission/claim errors.']
    };
  }

  if (hasInterface(interfaces, 0x02, 0x02)) {
    return {
      matched: true,
      socFamily: descriptor.manufacturerName || 'Generic CDC-ACM Serial',
      chipsetCandidates: [descriptor.productName || 'USB CDC-ACM Console'],
      deviceCategory: 'generic-usb',
      protocol: 'cdc-acm',
      supportLevel: 'direct-supported',
      confidence: 'medium',
      notes: 'USB interface matches CDC-ACM serial class (0x02/0x02). Read-only probing supported over WebSerial.',
      driverHints: ['Open via WebSerial at 115200 baud to capture hardware telemetry.']
    };
  }

  if (hasInterface(interfaces, 0x08)) {
    return {
      matched: true,
      socFamily: descriptor.manufacturerName || 'USB Mass Storage Device',
      chipsetCandidates: [descriptor.productName || 'MSC Storage Mode'],
      deviceCategory: 'generic-usb',
      protocol: 'mass-storage',
      supportLevel: 'advisory-only',
      confidence: 'medium',
      notes: 'USB Mass Storage class (0x08) is protected by host OS drivers. Switch device into Fastboot, FEL, or DFU mode for partition-level access.',
      driverHints: ['Browsers block WebUSB access to Mass Storage interfaces by specification.']
    };
  }

  if (hasInterface(interfaces, 0x06, 0x01, 0x01)) {
    return {
      matched: true,
      socFamily: descriptor.manufacturerName || 'USB MTP Device',
      chipsetCandidates: [descriptor.productName || 'Media Transfer Protocol Device'],
      deviceCategory: 'generic-usb',
      protocol: 'mtp',
      supportLevel: 'advisory-only',
      confidence: 'medium',
      notes: 'MTP mode only exposes user media folders, not firmware partitions. Enable ADB or boot into Fastboot/FEL/DFU.',
      driverHints: ['Reboot device to bootloader or enable USB Debugging for Companion Bridge access.']
    };
  }

  return {
    matched: false,
    socFamily: 'Unknown',
    chipsetCandidates: [],
    deviceCategory: 'unknown',
    protocol: 'unknown',
    supportLevel: 'advisory-only',
    confidence: 'low',
    notes: `Unrecognized USB device (VID 0x${vid.toString(16).padStart(4, '0')}, PID 0x${pid.toString(16).padStart(4, '0')}). Marked advisory-only; no unverified read/write operations will be attempted.`,
    driverHints: ['Inspect the device PCB/bootloader markings or reboot into Fastboot/FEL/DFU/CDC-ACM mode.']
  };
}
