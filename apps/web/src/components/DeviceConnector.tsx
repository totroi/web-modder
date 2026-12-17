import React, { useEffect, useState } from 'react';
import {
  BridgeTransport,
  SimulatedTransport,
  WebSerialTransport,
  WebUsbTransport,
  type BridgeHealthResponse,
  type DeviceTransport,
  type DiscoveredDevice,
  type ProtocolSupportLevel
} from '@web-modder/core';
import { formatErrorWithHint, formatVidPid } from '../utils/format';
import type { BridgeReachabilityState } from './CapabilityBanner';

export type ConnectionMode = 'direct' | 'bridge' | 'simulated' | 'offline-file';

export interface DeviceConnectorProps {
  mode: ConnectionMode;
  onModeChange: (mode: ConnectionMode) => void;
  bridgeUrl: string;
  onBridgeUrlChange: (url: string) => void;
  bridgeToken: string;
  onBridgeTokenChange: (token: string) => void;
  onBridgeHealthChange: (status: BridgeReachabilityState, detail?: string) => void;
  activeTransport: DeviceTransport | null;
  connectedDevice: DiscoveredDevice | null;
  onDeviceConnected: (transport: DeviceTransport, device: DiscoveredDevice) => void;
  onDeviceDisconnected: () => void;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
  autoScanSimulated?: boolean;
  createSimulatedTransport?: () => SimulatedTransport;
  createBridgeTransport?: (url: string, token: string) => BridgeTransport;
  createWebUsbTransport?: () => WebUsbTransport;
  createWebSerialTransport?: () => WebSerialTransport;
}

function getSupportBadgeClass(level: ProtocolSupportLevel): string {
  switch (level) {
    case 'direct-supported':
      return 'pill--ok';
    case 'bridge-supported':
      return 'pill--info';
    case 'advisory-only':
      return 'pill--warn';
  }
}

export const DeviceConnector: React.FC<DeviceConnectorProps> = ({
  mode,
  onModeChange,
  bridgeUrl,
  onBridgeUrlChange,
  bridgeToken,
  onBridgeTokenChange,
  onBridgeHealthChange,
  activeTransport,
  connectedDevice,
  onDeviceConnected,
  onDeviceDisconnected,
  onLog,
  autoScanSimulated = false,
  createSimulatedTransport,
  createBridgeTransport,
  createWebUsbTransport,
  createWebSerialTransport
}) => {
  const [devices, setDevices] = useState<DiscoveredDevice[]>([]);
  const [deviceTransports, setDeviceTransports] = useState<Map<string, DeviceTransport>>(new Map());
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [healthResult, setHealthResult] = useState<BridgeHealthResponse | null>(null);

  const [simTransport] = useState<SimulatedTransport>(() =>
    createSimulatedTransport ? createSimulatedTransport() : new SimulatedTransport()
  );
  const [usbTransport] = useState<WebUsbTransport>(() =>
    createWebUsbTransport ? createWebUsbTransport() : new WebUsbTransport()
  );
  const [serialTransport] = useState<WebSerialTransport>(() =>
    createWebSerialTransport ? createWebSerialTransport() : new WebSerialTransport()
  );

  const scanSimulated = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const list = await simTransport.listDevices();
      const map = new Map<string, DeviceTransport>();
      list.forEach((d) => map.set(d.id, simTransport));
      setDeviceTransports(map);
      setDevices(list);
      onLog('info', 'discover', `Simulated lab listed ${list.length} device(s).`);
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setErrorMsg(msg);
      onLog('error', 'discover', msg);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (mode === 'simulated' && autoScanSimulated && devices.length === 0) {
      void scanSimulated();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, autoScanSimulated]);

  const handleModeSwitch = (nextMode: ConnectionMode) => {
    setErrorMsg(null);
    setDevices([]);
    setDeviceTransports(new Map());
    onModeChange(nextMode);
  };

  const handleTestBridge = async () => {
    setBusy(true);
    setErrorMsg(null);
    onBridgeHealthChange('checking');
    try {
      const health = await BridgeTransport.pingHealth(bridgeUrl);
      setHealthResult(health);
      const detail = `Bridge v${health.version} (${health.mode} on ${health.os}) — adapters: ${health.adapters.join(', ') || 'none'}`;
      onBridgeHealthChange('reachable', detail);
      onLog('info', 'bridge', `Bridge health OK: ${detail}`);
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setHealthResult(null);
      onBridgeHealthChange('unreachable', msg);
      setErrorMsg(msg);
      onLog('error', 'bridge', `Bridge health check failed: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const handleScanBridge = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const transport = createBridgeTransport
        ? createBridgeTransport(bridgeUrl, bridgeToken)
        : new BridgeTransport({ baseUrl: bridgeUrl, token: bridgeToken });
      const list = await transport.listDevices();
      const map = new Map<string, DeviceTransport>();
      list.forEach((d) => map.set(d.id, transport));
      setDeviceTransports(map);
      setDevices(list);
      onLog('info', 'discover', `Bridge discovered ${list.length} device(s).`);
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setErrorMsg(msg);
      onLog('error', 'discover', msg);
    } finally {
      setBusy(false);
    }
  };

  const handlePairWebUsb = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const dev = await usbTransport.requestDevice();
      const list = await usbTransport.listDevices();
      const merged = list.some((d) => d.id === dev.id) ? list : [dev, ...list];
      const map = new Map(deviceTransports);
      merged.forEach((d) => map.set(d.id, usbTransport));
      setDeviceTransports(map);
      setDevices((prev) => {
        const serialOnly = prev.filter((p) => p.transportKind === 'webserial');
        return [...merged, ...serialOnly];
      });
      onLog('info', 'discover', `Paired WebUSB device ${dev.id} (${dev.chipset.socFamily}).`);
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setErrorMsg(msg);
      onLog('warn', 'discover', msg);
    } finally {
      setBusy(false);
    }
  };

  const handlePairWebSerial = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const dev = await serialTransport.requestPort();
      const map = new Map(deviceTransports);
      map.set(dev.id, serialTransport);
      setDeviceTransports(map);
      setDevices((prev) => [dev, ...prev.filter((d) => d.id !== dev.id)]);
      onLog('info', 'discover', `Paired WebSerial port ${dev.id}.`);
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setErrorMsg(msg);
      onLog('warn', 'discover', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshDirectDevices = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const found: DiscoveredDevice[] = [];
      const map = new Map<string, DeviceTransport>();

      if (typeof navigator !== 'undefined' && 'usb' in navigator) {
        const usbList = await usbTransport.listDevices();
        usbList.forEach((d) => {
          found.push(d);
          map.set(d.id, usbTransport);
        });
      }
      if (typeof navigator !== 'undefined' && 'serial' in navigator) {
        const serialList = await serialTransport.listDevices();
        serialList.forEach((d) => {
          found.push(d);
          map.set(d.id, serialTransport);
        });
      }

      setDeviceTransports(map);
      setDevices(found);
      onLog('info', 'discover', `Refreshed direct browser USB/serial list: ${found.length} device(s).`);
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setErrorMsg(msg);
      onLog('error', 'discover', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async (device: DiscoveredDevice) => {
    const transport = deviceTransports.get(device.id);
    if (!transport) {
      setErrorMsg(`No transport handle found for device "${device.id}".`);
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    try {
      if (activeTransport && activeTransport !== transport && activeTransport.isConnected()) {
        await activeTransport.disconnect();
      }
      const connected = await transport.connect(device.id);
      setDevices((prev) =>
        prev.map((d) => ({
          ...d,
          connected: d.id === connected.id
        }))
      );
      onDeviceConnected(transport, connected);
      onLog(
        'info',
        'connect',
        `Connected to ${connected.usb.productName || connected.id} (${formatVidPid(connected.usb.vendorId, connected.usb.productId)}) via ${transport.kind}.`
      );
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setErrorMsg(msg);
      onLog('error', 'connect', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    if (!activeTransport) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await activeTransport.disconnect();
      setDevices((prev) => prev.map((d) => ({ ...d, connected: false })));
      onDeviceDisconnected();
      onLog('info', 'disconnect', 'Disconnected from USB device.');
    } catch (err) {
      const msg = formatErrorWithHint(err);
      setErrorMsg(msg);
      onLog('error', 'disconnect', msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="panel"
      aria-label="Device Discovery and Connection"
      data-testid="device-connector"
    >
      <div className="panel-header">
        <div>
          <h2 className="panel-title">USB Transport &amp; Device Connection</h2>
          <p className="panel-desc">
            Choose direct browser WebUSB/WebSerial, the local Companion Bridge, or the built-in
            Simulated Device Lab.
          </p>
        </div>

        <div className="mode-tabs" role="group" aria-label="Transport Mode">
          <button
            type="button"
            className="mode-tab"
            aria-pressed={mode === 'direct'}
            onClick={() => handleModeSwitch('direct')}
            data-testid="mode-direct"
          >
            Direct Browser USB
          </button>
          <button
            type="button"
            className="mode-tab"
            aria-pressed={mode === 'bridge'}
            onClick={() => handleModeSwitch('bridge')}
            data-testid="mode-bridge"
          >
            Companion Bridge
          </button>
          <button
            type="button"
            className="mode-tab"
            aria-pressed={mode === 'simulated'}
            onClick={() => handleModeSwitch('simulated')}
            data-testid="mode-simulated"
          >
            Simulated Device Lab
          </button>
        </div>
      </div>

      {mode === 'direct' && (
        <div className="card" data-testid="direct-controls">
          <div className="btn-row">
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy}
              onClick={handlePairWebUsb}
              data-testid="pair-webusb-btn"
            >
              Pair WebUSB Device
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={handlePairWebSerial}
              data-testid="pair-webserial-btn"
            >
              Pair WebSerial Port
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={handleRefreshDirectDevices}
              data-testid="refresh-direct-btn"
            >
              Refresh Paired Devices
            </button>
          </div>
          <p className="panel-desc" style={{ margin: 0 }}>
            Direct WebUSB supports Fastboot, Allwinner FEL, and USB DFU 1.1. Devices using
            vendor-locked protocols (Rockusb, MTK BROM, Qualcomm EDL) or claimed by host drivers
            require the Companion Bridge.
          </p>
        </div>
      )}

      {mode === 'bridge' && (
        <div className="card" data-testid="bridge-controls">
          <div className="form-grid">
            <label className="field">
              <span className="field-label">Companion Bridge URL</span>
              <input
                type="url"
                className="input input--mono"
                value={bridgeUrl}
                onChange={(e) => onBridgeUrlChange(e.target.value)}
                placeholder="http://127.0.0.1:8765"
                data-testid="bridge-url-input"
              />
            </label>

            <label className="field">
              <span className="field-label">Pairing Token (from bridge CLI)</span>
              <input
                type="password"
                className="input input--mono"
                value={bridgeToken}
                onChange={(e) => onBridgeTokenChange(e.target.value)}
                placeholder="Paste 48-char pairing token"
                data-testid="bridge-token-input"
              />
            </label>
          </div>

          <div className="btn-row">
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={handleTestBridge}
              data-testid="test-bridge-btn"
            >
              Test Connection
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy}
              onClick={handleScanBridge}
              data-testid="scan-bridge-btn"
            >
              Scan Bridge Devices
            </button>
          </div>

          {healthResult && (
            <div className="alert alert--success" data-testid="bridge-health-result">
              Bridge healthy: <strong>{healthResult.mode}</strong> mode on{' '}
              <strong>{healthResult.os}</strong> (adapters: {healthResult.adapters.join(', ')})
            </div>
          )}
        </div>
      )}

      {mode === 'simulated' && (
        <div className="card" data-testid="simulated-controls">
          <div className="btn-row">
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy}
              onClick={scanSimulated}
              data-testid="scan-simulated-btn"
            >
              Scan Simulated Devices
            </button>
          </div>
          <p className="panel-desc" style={{ margin: 0 }}>
            Simulated Device Lab provides realistic CarPlay/Android Auto head-units and dongles
            with full SHA-256 capture, hardware constraints, and safety-gated flash testing.
          </p>
        </div>
      )}

      {errorMsg && (
        <div className="alert alert--error" role="alert" data-testid="connector-error">
          {errorMsg}
        </div>
      )}

      {devices.length > 0 && (
        <div className="card-grid" data-testid="discovered-device-list">
          {devices.map((dev) => {
            const isActive = connectedDevice?.id === dev.id;
            return (
              <article
                key={dev.id}
                className={`card ${isActive ? 'card--active' : ''}`}
                data-testid={`device-card-${dev.id}`}
              >
                <div className="panel-header" style={{ gap: '8px' }}>
                  <div>
                    <h3 className="card-title">
                      {dev.usb.productName || dev.chipset.socFamily || dev.id}
                    </h3>
                    <div className="mono" style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                      {formatVidPid(dev.usb.vendorId, dev.usb.productId)} · {dev.usb.manufacturerName || 'Unknown Vendor'}
                    </div>
                  </div>

                  <span
                    className={`pill ${getSupportBadgeClass(dev.chipset.supportLevel)}`}
                    data-testid={`support-badge-${dev.id}`}
                  >
                    {dev.chipset.supportLevel}
                  </span>
                </div>

                <div className="pill-row">
                  <span className="pill pill--muted" data-testid={`soc-badge-${dev.id}`}>
                    SoC: {dev.chipset.socFamily}
                  </span>
                  <span className="pill pill--muted" data-testid={`protocol-badge-${dev.id}`}>
                    Protocol: {dev.chipset.protocol}
                  </span>
                  <span className="pill pill--muted">
                    {dev.transportKind}
                  </span>
                </div>

                <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                  {dev.chipset.chipsetCandidates.length > 0 && (
                    <div>Candidates: {dev.chipset.chipsetCandidates.join(', ')}</div>
                  )}
                  <div>{dev.chipset.notes}</div>
                  {dev.chipset.driverHints.length > 0 && (
                    <div style={{ marginTop: '4px', color: 'var(--warn)' }}>
                      Hint: {dev.chipset.driverHints.join(' ')}
                    </div>
                  )}
                </div>

                <div className="btn-row" style={{ marginTop: 'auto' }}>
                  {isActive ? (
                    <button
                      type="button"
                      className="btn btn--danger btn--sm"
                      disabled={busy}
                      onClick={handleDisconnect}
                      data-testid={`disconnect-btn-${dev.id}`}
                    >
                      Disconnect
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      disabled={busy}
                      onClick={() => handleConnect(dev)}
                      data-testid={`connect-btn-${dev.id}`}
                    >
                      Connect
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
