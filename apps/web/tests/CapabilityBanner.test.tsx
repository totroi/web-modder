import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { CapabilityEnvironment } from '@web-modder/core';
import { CapabilityBanner } from '../src/components/CapabilityBanner';

describe('CapabilityBanner', () => {
  it('renders Chromium direct WebUSB/WebSerial support on Linux', () => {
    const env: CapabilityEnvironment = {
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    };

    render(<CapabilityBanner environment={env} bridgeStatus="reachable" />);

    expect(screen.getByTestId('pill-os-browser')).toHaveTextContent('Linux · Chromium');
    expect(screen.getByTestId('pill-webusb')).toHaveTextContent('WebUSB: Available');
    expect(screen.getByTestId('pill-webserial')).toHaveTextContent('WebSerial: Available');
    expect(screen.getByTestId('pill-bridge-status')).toHaveTextContent('Bridge: Reachable');
    expect(screen.getByTestId('guidance-linux-udev-rules')).toBeInTheDocument();
  });

  it('surfaces Windows WinUSB/Zadig and Companion Bridge guidance on Windows Chromium', () => {
    const env: CapabilityEnvironment = {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      platform: 'Win32',
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: true,
      hasWebHid: true
    };

    const onSelectBridge = vi.fn();
    render(
      <CapabilityBanner
        environment={env}
        bridgeStatus="unreachable"
        onSelectBridgeMode={onSelectBridge}
      />
    );

    expect(screen.getByTestId('pill-os-browser')).toHaveTextContent('Windows · Chromium');
    expect(screen.getByTestId('pill-bridge-status')).toHaveTextContent('Bridge: Offline');
    expect(screen.getByTestId('guidance-windows-winusb-bridge')).toHaveTextContent(/Zadig|WinUSB/i);

    fireEvent.click(screen.getByTestId('switch-to-bridge-btn'));
    expect(onSelectBridge).toHaveBeenCalledTimes(1);
  });

  it('renders iOS Safari WebKit restriction notice and fallback options', () => {
    const env: CapabilityEnvironment = {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
      maxTouchPoints: 5,
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    };

    render(<CapabilityBanner environment={env} />);

    expect(screen.getByTestId('pill-os-browser')).toHaveTextContent('iOS / iPadOS · iOS WebKit (Mobile)');
    expect(screen.getByTestId('pill-webusb')).toHaveTextContent('WebUSB: Unavailable');
    expect(screen.getByTestId('guidance-ios-webkit-restriction')).toHaveTextContent(
      /Apple restricts all iOS\/iPadOS browsers/i
    );
  });

  it('renders Firefox bridge fallback instructions and Android Chrome OTG guidance', () => {
    const firefoxEnv: CapabilityEnvironment = {
      userAgent: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:135.0) Gecko/20100101 Firefox/135.0',
      platform: 'Linux x86_64',
      isSecureContext: true,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false
    };

    const { rerender } = render(<CapabilityBanner environment={firefoxEnv} />);
    expect(screen.getByTestId('pill-os-browser')).toHaveTextContent('Linux · Firefox');
    expect(screen.getByTestId('guidance-unsupported-browser-engine')).toHaveTextContent(
      /Companion Bridge/i
    );

    const androidEnv: CapabilityEnvironment = {
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      isSecureContext: true,
      hasWebUsb: true,
      hasWebSerial: false,
      hasWebHid: false
    };

    rerender(<CapabilityBanner environment={androidEnv} />);
    expect(screen.getByTestId('pill-os-browser')).toHaveTextContent('Android · Chromium (Mobile)');
    expect(screen.getByTestId('guidance-android-usb-otg')).toHaveTextContent(/USB OTG/i);
  });
});
