import { describe, expect, it } from 'vitest';
import { identifyChipset } from '../src/chipsets/index.js';

describe('identifyChipset', () => {
  it('identifies Allwinner FEL, Fastboot, ADB, and Mass Storage modes', () => {
    const fel = identifyChipset({ vendorId: 0x1f3a, productId: 0xefe8 });
    expect(fel.matched).toBe(true);
    expect(fel.socFamily).toBe('Allwinner');
    expect(fel.protocol).toBe('allwinner-fel');
    expect(fel.supportLevel).toBe('direct-supported');

    const fb = identifyChipset({ vendorId: 0x1f3a, productId: 0x1007 });
    expect(fb.protocol).toBe('fastboot');
    expect(fb.supportLevel).toBe('direct-supported');

    const adb = identifyChipset({ vendorId: 0x1f3a, productId: 0x1001 });
    expect(adb.protocol).toBe('adb');
    expect(adb.supportLevel).toBe('bridge-supported');

    const msc = identifyChipset({ vendorId: 0x1f3a, productId: 0x1010 });
    expect(msc.protocol).toBe('mass-storage');
    expect(msc.supportLevel).toBe('advisory-only');
  });

  it('marks Rockchip MaskROM/Rockusb advisory-only without rkdeveloptool and bridge-supported with rkdeveloptool', () => {
    const withoutTool = identifyChipset({ vendorId: 0x2207, productId: 0x330c });
    expect(withoutTool.socFamily).toBe('Rockchip');
    expect(withoutTool.protocol).toBe('rockchip-rockusb');
    expect(withoutTool.supportLevel).toBe('advisory-only');

    const withTool = identifyChipset(
      { vendorId: 0x2207, productId: 0x330c },
      { availableBridgeTools: ['rkdeveloptool'] }
    );
    expect(withTool.supportLevel).toBe('bridge-supported');
    expect(withTool.notes).toContain('rkdeveloptool');
  });

  it('marks Qualcomm EDL 9008 and MediaTek BROM/Preloader strictly as advisory-only', () => {
    const edl = identifyChipset({ vendorId: 0x05c6, productId: 0x9008 });
    expect(edl.protocol).toBe('qualcomm-edl');
    expect(edl.supportLevel).toBe('advisory-only');

    const brom = identifyChipset({ vendorId: 0x0e8d, productId: 0x0003 });
    expect(brom.protocol).toBe('mediatek-brom');
    expect(brom.supportLevel).toBe('advisory-only');

    const preloader = identifyChipset({ vendorId: 0x0e8d, productId: 0x2000 });
    expect(preloader.protocol).toBe('mediatek-brom');
    expect(preloader.supportLevel).toBe('advisory-only');
  });

  it('identifies Sunplus, SigmaStar, USB-UART bridges, and STM32/GD32 DFU', () => {
    const sunplusCdc = identifyChipset({
      vendorId: 0x04fc,
      productId: 0x8368,
      interfaces: [{ interfaceNumber: 0, interfaceClass: 0x02, interfaceSubclass: 0x02, interfaceProtocol: 0x01 }]
    });
    expect(sunplusCdc.socFamily).toBe('Sunplus');
    expect(sunplusCdc.protocol).toBe('cdc-acm');
    expect(sunplusCdc.supportLevel).toBe('direct-supported');

    const sunplusIsp = identifyChipset({ vendorId: 0x04fc, productId: 0x8368 });
    expect(sunplusIsp.protocol).toBe('sunplus-isp');
    expect(sunplusIsp.supportLevel).toBe('advisory-only');

    const sigmastar = identifyChipset({ vendorId: 0x1b20, productId: 0x0201 });
    expect(sigmastar.protocol).toBe('cdc-acm');
    expect(sigmastar.supportLevel).toBe('direct-supported');

    for (const [vid, pid] of [
      [0x10c4, 0xea60],
      [0x1a86, 0x7523],
      [0x0403, 0x6001]
    ] as const) {
      const uart = identifyChipset({ vendorId: vid, productId: pid });
      expect(uart.protocol).toBe('cdc-acm');
      expect(uart.supportLevel).toBe('direct-supported');
    }

    expect(identifyChipset({ vendorId: 0x0483, productId: 0xdf11 }).protocol).toBe('usb-dfu');
    expect(identifyChipset({ vendorId: 0x28e9, productId: 0x0189 }).protocol).toBe('usb-dfu');
  });

  it('falls back to USB interface class/subclass/protocol and marks unknown devices advisory-only', () => {
    const fbClass = identifyChipset({
      vendorId: 0x1234,
      productId: 0x5678,
      interfaces: [{ interfaceNumber: 0, interfaceClass: 0xff, interfaceSubclass: 0x42, interfaceProtocol: 0x03 }]
    });
    expect(fbClass.protocol).toBe('fastboot');
    expect(fbClass.supportLevel).toBe('direct-supported');

    const dfuClass = identifyChipset({
      vendorId: 0x1234,
      productId: 0x5679,
      interfaces: [{ interfaceNumber: 0, interfaceClass: 0xfe, interfaceSubclass: 0x01, interfaceProtocol: 0x02 }]
    });
    expect(dfuClass.protocol).toBe('usb-dfu');

    const mtpClass = identifyChipset({
      vendorId: 0x1234,
      productId: 0x567a,
      interfaces: [{ interfaceNumber: 0, interfaceClass: 0x06, interfaceSubclass: 0x01, interfaceProtocol: 0x01 }]
    });
    expect(mtpClass.protocol).toBe('mtp');
    expect(mtpClass.supportLevel).toBe('advisory-only');

    const unknown = identifyChipset({ vendorId: 0x9999, productId: 0x0001 });
    expect(unknown.matched).toBe(false);
    expect(unknown.protocol).toBe('unknown');
    expect(unknown.supportLevel).toBe('advisory-only');
  });
});
