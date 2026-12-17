import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  TransportError,
  type CapturedBundle,
  type DeviceTransport,
  type DiscoveredDevice,
  type HardwareConstraints
} from '@web-modder/core';
import { CapturePanel } from '../src/components/CapturePanel';
import { DeviceConnector, type ConnectionMode } from '../src/components/DeviceConnector';

function ConnectorAndCaptureHarness() {
  const [mode, setMode] = useState<ConnectionMode>('direct');
  const [bridgeUrl, setBridgeUrl] = useState('http://127.0.0.1:8765');
  const [bridgeToken, setBridgeToken] = useState('');
  const [transport, setTransport] = useState<DeviceTransport | null>(null);
  const [device, setDevice] = useState<DiscoveredDevice | null>(null);
  const [constraints, setConstraints] = useState<HardwareConstraints | null>(null);
  const [bundle, setBundle] = useState<CapturedBundle | null>(null);

  return (
    <div>
      <DeviceConnector
        mode={mode}
        onModeChange={setMode}
        bridgeUrl={bridgeUrl}
        onBridgeUrlChange={setBridgeUrl}
        bridgeToken={bridgeToken}
        onBridgeTokenChange={setBridgeToken}
        onBridgeHealthChange={vi.fn()}
        activeTransport={transport}
        connectedDevice={device}
        onDeviceConnected={(t, d) => {
          setTransport(t);
          setDevice(d);
        }}
        onDeviceDisconnected={() => setDevice(null)}
        onLog={vi.fn()}
      />
      <CapturePanel
        transport={transport}
        connectedDevice={device}
        constraints={constraints}
        capturedBundle={bundle}
        onConstraintsLoaded={setConstraints}
        onBundleCaptured={setBundle}
        onLog={vi.fn()}
      />
    </div>
  );
}

describe('DeviceConnector & CapturePanel', () => {
  it('scans simulated devices, connects to Allwinner CarPlay unit, reads HardwareConstraints, and captures SHA-256 verified manifest', async () => {
    render(<ConnectorAndCaptureHarness />);

    fireEvent.click(screen.getByTestId('mode-simulated'));
    fireEvent.click(screen.getByTestId('scan-simulated-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('device-card-sim-allwinner-carplay')).toBeInTheDocument();
    });

    expect(screen.getByTestId('device-card-sim-allwinner-carplay')).toHaveTextContent('0x1f3a:0x1007');
    expect(screen.getByTestId('soc-badge-sim-allwinner-carplay')).toHaveTextContent('SoC: Allwinner');
    expect(screen.getByTestId('protocol-badge-sim-allwinner-carplay')).toHaveTextContent('Protocol: fastboot');
    expect(screen.getByTestId('support-badge-sim-allwinner-carplay')).toHaveTextContent('direct-supported');

    fireEvent.click(screen.getByTestId('connect-btn-sim-allwinner-carplay'));

    await waitFor(() => {
      expect(screen.getByTestId('hardware-constraints-summary')).toBeInTheDocument();
    });

    expect(screen.getByTestId('hardware-constraints-summary')).toHaveTextContent('Allwinner');
    expect(screen.getByTestId('hardware-constraints-summary')).toHaveTextContent('armv7l');
    expect(screen.getByTestId('hardware-constraints-summary')).toHaveTextContent('1024×600');
    expect(screen.getByTestId('badge-immutable-brom')).toHaveTextContent('immutable');
    expect(screen.getByTestId('badge-protected-boot0')).toHaveTextContent('protected');

    fireEvent.click(screen.getByTestId('capture-selected-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('capture-manifest-summary')).toBeInTheDocument();
    });

    expect(screen.getByTestId('manifest-artifact-app_carplay')).toHaveTextContent('SHA-256 Verified');
    expect(screen.getByTestId('manifest-artifact-rootfs')).toHaveTextContent('rootfs.squashfs');
  });

  it('tests Companion Bridge health using BridgeTransport.pingHealth', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'ok',
          version: '1.0.0',
          mode: 'simulate',
          os: 'win32',
          pairingRequired: true,
          adapters: ['SimulatedAdapter']
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    render(<ConnectorAndCaptureHarness />);

    fireEvent.click(screen.getByTestId('mode-bridge'));
    fireEvent.change(screen.getByTestId('bridge-url-input'), {
      target: { value: 'http://127.0.0.1:8765' }
    });
    fireEvent.change(screen.getByTestId('bridge-token-input'), {
      target: { value: 'test-token-123' }
    });
    fireEvent.click(screen.getByTestId('test-bridge-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('bridge-health-result')).toBeInTheDocument();
    });

    expect(screen.getByTestId('bridge-health-result')).toHaveTextContent('simulate');
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://127.0.0.1:8765/health',
      expect.objectContaining({ method: 'GET' })
    );

    fetchSpy.mockRestore();
  });

  it('surfaces TransportError.hint in error banners when transport fails with hint', async () => {
    const failingTransport = {
      kind: 'simulated',
      listDevices: vi.fn().mockRejectedValue(
        new TransportError(
          'UNSUPPORTED_PROTOCOL',
          'Bootloader rejected Fastboot fetch.',
          true,
          'Use FEL/DFU or Companion Bridge instead.'
        )
      ),
      getLog: vi.fn().mockReturnValue([])
    } as unknown as import('@web-modder/core').SimulatedTransport;

    render(
      <DeviceConnector
        mode="simulated"
        onModeChange={vi.fn()}
        bridgeUrl="http://127.0.0.1:8765"
        bridgeToken=""
        onBridgeUrlChange={vi.fn()}
        onBridgeTokenChange={vi.fn()}
        onBridgeHealthChange={vi.fn()}
        activeTransport={null}
        connectedDevice={null}
        onDeviceConnected={vi.fn()}
        onDeviceDisconnected={vi.fn()}
        onLog={vi.fn()}
        createSimulatedTransport={() => failingTransport}
      />
    );

    fireEvent.click(screen.getByTestId('scan-simulated-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('connector-error')).toBeInTheDocument();
    });

    expect(screen.getByTestId('connector-error')).toHaveTextContent(
      'Bootloader rejected Fastboot fetch.'
    );
    expect(screen.getByTestId('connector-error')).toHaveTextContent(
      'Use FEL/DFU or Companion Bridge instead.'
    );
  });
});
