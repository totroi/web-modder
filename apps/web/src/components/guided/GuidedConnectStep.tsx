import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BridgeTransport,
  classifyTransportFailure,
  OfflineFirmwareTransport,
  SimulatedTransport,
  WebUsbTransport,
  type BridgeHealthResponse,
  type DeviceTransport,
  type DiscoveredDevice
} from '@web-modder/core';
import { resolveFallbackGuidance } from '../../guided/fallbackMatrix';
import {
  createDiagnosticErrorEvent,
  type DiagnosticErrorEvent
} from '../../guided/diagnostics';
import { buildHelperLauncherScript } from '../../guided/helperLauncher';
import {
  formatFriendlyDeviceDescription,
  formatFriendlyDeviceTitle,
  partitionDiscoveredDevices
} from '../../guided/plainLanguage';
import type {
  EnvironmentProbeState,
  FallbackAction,
  FallbackScenarioId
} from '../../guided/types';
import type { BridgeProbeStatus } from '../../guided/useEnvironmentAutoDetect';
import { triggerDelayedBlobDownload } from '../../utils/format';
import type { ConnectionMode } from '../DeviceConnector';
import { FallbackGuidanceCard } from './FallbackGuidanceCard';
import { HeadUnitWizard } from './HeadUnitWizard';

export interface GuidedConnectStepProps {
  mode: ConnectionMode;
  onModeChange: (mode: ConnectionMode) => void;
  probeState: EnvironmentProbeState;
  bridgeUrl: string;
  onBridgeUrlChange: (url: string) => void;
  bridgeToken: string;
  onBridgeTokenChange: (token: string) => void;
  bridgeStatus: BridgeProbeStatus;
  onProbeBridge: (overrideUrl?: string) => Promise<BridgeHealthResponse | null>;
  activeTransport: DeviceTransport | null;
  connectedDevice: DiscoveredDevice | null;
  onDeviceConnected: (transport: DeviceTransport, device: DiscoveredDevice) => void;
  onDeviceDisconnected: () => void;
  onProceedToCapture: () => void;
  onOpenAdvancedView?: () => void;
  onDevicesDiscovered?: (devices: DiscoveredDevice[]) => void;
  onRecordError?: (event: DiagnosticErrorEvent) => void;
  onOpenDebugReport?: () => void;
  onLog: (level: 'info' | 'warn' | 'error', stage: string, message: string) => void;
  autoScanSimulated?: boolean;
  createSimulatedTransport?: () => SimulatedTransport;
  createBridgeTransport?: (url: string, token: string) => BridgeTransport;
  createWebUsbTransport?: () => WebUsbTransport;
}

interface ActiveFallbackState {
  scenarioId: FallbackScenarioId;
  deviceLabel?: string;
  chipsetName?: string;
  errorDetail?: string;
}

export const GuidedConnectStep: React.FC<GuidedConnectStepProps> = ({
  mode,
  onModeChange,
  probeState,
  bridgeUrl,
  onBridgeUrlChange,
  bridgeToken,
  onBridgeTokenChange,
  bridgeStatus,
  onProbeBridge,
  activeTransport,
  connectedDevice,
  onDeviceConnected,
  onDeviceDisconnected,
  onProceedToCapture,
  onOpenAdvancedView,
  onDevicesDiscovered,
  onRecordError,
  onOpenDebugReport,
  onLog,
  autoScanSimulated = false,
  createSimulatedTransport,
  createBridgeTransport,
  createWebUsbTransport
}) => {
  const [devices, setDevices] = useState<DiscoveredDevice[]>([]);
  const [deviceTransports, setDeviceTransports] = useState<Map<string, DeviceTransport>>(new Map());
  const [busy, setBusy] = useState(false);
  const [fallback, setFallback] = useState<ActiveFallbackState | null>(null);
  const [helperDownloadedMsg, setHelperDownloadedMsg] = useState<string | null>(null);
  const [wifiAddress, setWifiAddress] = useState<string>('');
  const [offlineError, setOfflineError] = useState<string | null>(null);

  const tokenInputRef = useRef<HTMLInputElement | null>(null);
  const practiceScanAttemptedRef = useRef(false);

  const [simTransport] = useState<SimulatedTransport>(() =>
    createSimulatedTransport ? createSimulatedTransport() : new SimulatedTransport()
  );
  const [usbTransport] = useState<WebUsbTransport>(() =>
    createWebUsbTransport ? createWebUsbTransport() : new WebUsbTransport()
  );
  const [offlineTransport] = useState<OfflineFirmwareTransport>(() => new OfflineFirmwareTransport());

  const buckets = useMemo(() => partitionDiscoveredDevices(devices), [devices]);

  const actionableDevices = useMemo(
    () =>
      buckets.targetDevices.filter(
        (dev) => dev.transportKind === 'simulated' || dev.chipset.supportLevel !== 'advisory-only'
      ),
    [buckets.targetDevices]
  );

  const nonActionableAdvisoryDevice = useMemo(
    () =>
      buckets.targetDevices.find(
        (dev) => dev.transportKind !== 'simulated' && dev.chipset.supportLevel === 'advisory-only'
      ) ?? null,
    [buckets.targetDevices]
  );

  // Reflect initial environment fallback (insecure-context, ios-unsupported, unsupported-browser)
  // or advisory-only real devices while before a device is connected.
  const effectiveFallback: ActiveFallbackState | null = useMemo(() => {
    if (fallback) return fallback;
    if (mode === 'direct' && !connectedDevice && probeState.initialFallbackScenario) {
      return { scenarioId: probeState.initialFallbackScenario };
    }
    if (
      mode !== 'simulated' &&
      !connectedDevice &&
      actionableDevices.length === 0 &&
      nonActionableAdvisoryDevice
    ) {
      return {
        scenarioId: 'advisory-only-device',
        deviceLabel: formatFriendlyDeviceTitle(nonActionableAdvisoryDevice),
        chipsetName: nonActionableAdvisoryDevice.chipset.socFamily,
        errorDetail: nonActionableAdvisoryDevice.chipset.notes
      };
    }
    return null;
  }, [
    actionableDevices.length,
    connectedDevice,
    fallback,
    mode,
    nonActionableAdvisoryDevice,
    probeState.initialFallbackScenario
  ]);

  const fallbackCard = useMemo(() => {
    if (!effectiveFallback) return null;
    const origin =
      typeof window !== 'undefined' && window.location?.origin ? window.location.origin : undefined;
    return resolveFallbackGuidance(effectiveFallback.scenarioId, {
      osBrand: probeState.osBrand,
      browserBrand: probeState.browserBrand,
      origin,
      bridgeUrl,
      deviceLabel: effectiveFallback.deviceLabel,
      chipsetName: effectiveFallback.chipsetName,
      errorDetail: effectiveFallback.errorDetail
    });
  }, [bridgeUrl, effectiveFallback, probeState.browserBrand, probeState.osBrand]);

  const connectDiscoveredDevice = useCallback(
    async (transport: DeviceTransport, device: DiscoveredDevice) => {
      if (device.transportKind !== 'simulated' && device.chipset.supportLevel === 'advisory-only') {
        const friendlyTitle = formatFriendlyDeviceTitle(device);
        setFallback({
          scenarioId: 'advisory-only-device',
          deviceLabel: friendlyTitle,
          chipsetName: device.chipset.socFamily,
          errorDetail: device.chipset.notes
        });
        onRecordError?.(
          createDiagnosticErrorEvent(new Error(device.chipset.notes), {
            stage: 'connect',
            scenarioId: 'advisory-only-device',
            transportKind: device.transportKind,
            deviceId: device.id
          })
        );
        onLog(
          'warn',
          'connect',
          `Guided safety check blocked advisory-only device "${friendlyTitle}".`
        );
        return;
      }

      setBusy(true);
      setFallback(null);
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
          `Guided mode connected to ${formatFriendlyDeviceTitle(connected)} via ${transport.kind}.`
        );
      } catch (err) {
        const classified = classifyTransportFailure(err, {
          osBrand: probeState.osBrand,
          transportKind: transport.kind,
          stage: 'connect',
          supportLevel: device.chipset.supportLevel,
          protocol: device.chipset.protocol
        });
        setFallback({
          scenarioId: classified.scenarioId,
          deviceLabel: formatFriendlyDeviceTitle(device),
          chipsetName: device.chipset.socFamily,
          errorDetail: err instanceof Error ? err.message : String(err)
        });
        onRecordError?.(
          createDiagnosticErrorEvent(err, {
            stage: 'connect',
            scenarioId: classified.scenarioId,
            transportKind: transport.kind,
            deviceId: device.id
          })
        );
        onLog('error', 'connect', classified.plainSummary);
      } finally {
        setBusy(false);
      }
    },
    [activeTransport, onDeviceConnected, onLog, probeState.osBrand]
  );

  const scanPracticeDevices = useCallback(async () => {
    setBusy(true);
    setFallback(null);
    try {
      const list = await simTransport.listDevices();
      const map = new Map<string, DeviceTransport>();
      list.forEach((d) => map.set(d.id, simTransport));
      setDeviceTransports(map);
      setDevices(list);
      onDevicesDiscovered?.(list);
      onLog('info', 'discover', `Practice Mode loaded ${list.length} virtual device(s).`);
    } catch (err) {
      const classified = classifyTransportFailure(err, {
        osBrand: probeState.osBrand,
        transportKind: 'simulated',
        stage: 'connect'
      });
      setFallback({
        scenarioId: classified.scenarioId,
        errorDetail: err instanceof Error ? err.message : String(err)
      });
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'discover',
          scenarioId: classified.scenarioId,
          transportKind: 'simulated'
        })
      );
      onLog('error', 'discover', classified.plainSummary);
    } finally {
      setBusy(false);
    }
  }, [onLog, probeState.osBrand, simTransport]);

  // Auto-scan Practice Mode devices when entering simulated mode or returning disconnected
  useEffect(() => {
    if (mode !== 'simulated') {
      practiceScanAttemptedRef.current = false;
      return;
    }
    if (connectedDevice) {
      practiceScanAttemptedRef.current = false;
      return;
    }
    if (devices.length === 0 && !busy && (!practiceScanAttemptedRef.current || autoScanSimulated)) {
      practiceScanAttemptedRef.current = true;
      void scanPracticeDevices();
    }
  }, [autoScanSimulated, busy, connectedDevice, devices.length, mode, scanPracticeDevices]);

  // Load already-paired WebUSB devices in direct mode if available
  useEffect(() => {
    if (
      mode !== 'direct' ||
      !probeState.capabilities.webUsbSupported ||
      probeState.pairedDeviceCount === 0 ||
      connectedDevice ||
      devices.length > 0
    ) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const list = await usbTransport.listDevices();
        if (cancelled || list.length === 0) return;
        const map = new Map<string, DeviceTransport>();
        list.forEach((d) => map.set(d.id, usbTransport));
        setDeviceTransports(map);
        setDevices(list);
        onDevicesDiscovered?.(list);
      } catch {
        // Ignore silent paired-device probe failure
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    connectedDevice,
    devices.length,
    mode,
    probeState.capabilities.webUsbSupported,
    probeState.pairedDeviceCount,
    usbTransport
  ]);

  const handleFindDirectUsb = async (unfiltered = false) => {
    if (probeState.initialFallbackScenario) {
      setFallback({ scenarioId: probeState.initialFallbackScenario });
      return;
    }

    setBusy(true);
    setFallback(null);
    try {
      const picked = await usbTransport.requestDevice(unfiltered ? [] : undefined);
      const list = await usbTransport.listDevices();
      const merged = list.some((d) => d.id === picked.id) ? list : [picked, ...list];
      const map = new Map<string, DeviceTransport>();
      merged.forEach((d) => map.set(d.id, usbTransport));
      setDeviceTransports(map);
      setDevices(merged);
      onDevicesDiscovered?.(merged);

      await connectDiscoveredDevice(usbTransport, picked);
    } catch (err) {
      const classified = classifyTransportFailure(err, {
        osBrand: probeState.osBrand,
        transportKind: 'webusb',
        stage: 'connect'
      });
      setFallback({
        scenarioId: classified.scenarioId,
        errorDetail: err instanceof Error ? err.message : String(err)
      });
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'discover',
          scenarioId: classified.scenarioId,
          transportKind: 'webusb'
        })
      );
      onLog('warn', 'discover', classified.plainSummary);
    } finally {
      setBusy(false);
    }
  };

  const handleCheckAndConnectBridge = async () => {
    setBusy(true);
    setFallback(null);
    try {
      const health = await onProbeBridge(bridgeUrl);
      if (!health) {
        setFallback({ scenarioId: 'bridge-unreachable' });
        onRecordError?.(
          createDiagnosticErrorEvent(new Error('Companion Helper was not reachable.'), {
            stage: 'bridge',
            scenarioId: 'bridge-unreachable',
            transportKind: 'bridge'
          })
        );
        onLog('warn', 'bridge', 'Companion Helper was not reachable.');
        return;
      }

      const transport = createBridgeTransport
        ? createBridgeTransport(bridgeUrl, bridgeToken)
        : new BridgeTransport({ baseUrl: bridgeUrl, token: bridgeToken });

      let list: DiscoveredDevice[];
      try {
        list = await transport.listDevices();
      } catch (err) {
        const classified = classifyTransportFailure(err, {
          osBrand: probeState.osBrand,
          transportKind: 'bridge',
          stage: 'bridge-auth'
        });
        setFallback({
          scenarioId: classified.scenarioId,
          errorDetail: err instanceof Error ? err.message : String(err)
        });
        onRecordError?.(
          createDiagnosticErrorEvent(err, {
            stage: 'bridge-auth',
            scenarioId: classified.scenarioId,
            transportKind: 'bridge'
          })
        );
        onLog('warn', 'bridge', classified.plainSummary);
        return;
      }

      const map = new Map<string, DeviceTransport>();
      list.forEach((d) => map.set(d.id, transport));
      setDeviceTransports(map);
      setDevices(list);
      onDevicesDiscovered?.(list);

      const partitioned = partitionDiscoveredDevices(list);
      if (partitioned.targetDevices.length === 0) {
        setFallback({ scenarioId: 'no-device-found' });
        onRecordError?.(
          createDiagnosticErrorEvent(
            new Error(`Companion Helper found ${list.length} USB item(s), none flashable.`),
            {
              stage: 'discover',
              scenarioId: 'no-device-found',
              transportKind: 'bridge'
            }
          )
        );
        onLog('info', 'discover', 'Companion Helper found no target devices.');
        return;
      }

      if (partitioned.targetDevices.length === 1) {
        const single = partitioned.targetDevices[0]!;
        await connectDiscoveredDevice(transport, single);
      } else {
        onLog(
          'info',
          'discover',
          `Companion Helper found ${partitioned.targetDevices.length} target devices.`
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchMode = (nextMode: ConnectionMode) => {
    setFallback(null);
    setOfflineError(null);
    setDevices([]);
    setDeviceTransports(new Map());
    onModeChange(nextMode);
  };

  const handleDownloadHelperScript = () => {
    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'http://localhost:5173';
    const script = buildHelperLauncherScript(probeState.osBrand, { webOrigin: origin });
    const blob = new Blob([script.content], { type: script.mimeType });
    triggerDelayedBlobDownload(blob, script.fileName, 10_000);
    setHelperDownloadedMsg(
      `Downloaded "${script.fileName}". ${script.runInstructions[1] ?? script.runInstructions[0] ?? ''}`
    );
    onLog('info', 'bridge', `Downloaded 1-click helper launcher "${script.fileName}".`);
  };

  const handleConnectAdbWifi = async () => {
    const addr = wifiAddress.trim();
    if (!addr) return;
    setBusy(true);
    setFallback(null);
    try {
      const health = await onProbeBridge(bridgeUrl);
      if (!health) {
        setFallback({ scenarioId: 'bridge-unreachable' });
        return;
      }
      const transport = createBridgeTransport
        ? createBridgeTransport(bridgeUrl, bridgeToken)
        : new BridgeTransport({ baseUrl: bridgeUrl, token: bridgeToken });

      const list = await transport.connectAdbWifi(addr);
      const map = new Map<string, DeviceTransport>();
      list.forEach((d) => map.set(d.id, transport));
      setDeviceTransports(map);
      setDevices(list);
      onDevicesDiscovered?.(list);

      const partitioned = partitionDiscoveredDevices(list);
      if (partitioned.targetDevices.length === 1) {
        await connectDiscoveredDevice(transport, partitioned.targetDevices[0]!);
      }
    } catch (err) {
      const classified = classifyTransportFailure(err, {
        osBrand: probeState.osBrand,
        transportKind: 'bridge',
        stage: 'connect'
      });
      setFallback({
        scenarioId: classified.scenarioId,
        errorDetail: err instanceof Error ? err.message : String(err)
      });
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'bridge-wifi',
          scenarioId: classified.scenarioId,
          transportKind: 'bridge'
        })
      );
      onLog('warn', 'bridge', classified.plainSummary);
    } finally {
      setBusy(false);
    }
  };

  const handleLoadOfflineFirmware = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setOfflineError(null);
    setFallback(null);
    try {
      const bytes =
        typeof file.arrayBuffer === 'function'
          ? new Uint8Array(await file.arrayBuffer())
          : await new Promise<Uint8Array>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => {
                if (reader.result instanceof ArrayBuffer) {
                  resolve(new Uint8Array(reader.result));
                } else {
                  reject(new Error('Could not read file bytes.'));
                }
              };
              reader.onerror = () => reject(reader.error ?? new Error('File read error.'));
              reader.readAsArrayBuffer(file);
            });

      const discovered = await offlineTransport.loadFirmwareFile(file.name, bytes);
      const map = new Map<string, DeviceTransport>();
      map.set(discovered.id, offlineTransport);
      setDeviceTransports(map);
      setDevices([discovered]);
      onDevicesDiscovered?.([discovered]);
      await connectDiscoveredDevice(offlineTransport, discovered);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOfflineError(msg);
      onRecordError?.(
        createDiagnosticErrorEvent(err, {
          stage: 'offline-file',
          transportKind: 'offline-file'
        })
      );
      onLog('error', 'discover', `Could not open firmware file "${file.name}": ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    if (!activeTransport) {
      onDeviceDisconnected();
      if (mode === 'simulated') {
        practiceScanAttemptedRef.current = true;
        void scanPracticeDevices();
      }
      return;
    }
    setBusy(true);
    try {
      await activeTransport.disconnect();
      setDevices((prev) => prev.map((d) => ({ ...d, connected: false })));
      onDeviceDisconnected();
      onLog('info', 'disconnect', 'Disconnected device.');
      if (mode === 'simulated') {
        practiceScanAttemptedRef.current = true;
        await scanPracticeDevices();
      }
    } catch (err) {
      onLog('warn', 'disconnect', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleFallbackAction = (action: FallbackAction) => {
    switch (action.kind) {
      case 'try-practice-mode':
        handleSwitchMode('simulated');
        break;
      case 'switch-to-bridge':
        handleSwitchMode('bridge');
        break;
      case 'switch-to-offline':
        handleSwitchMode('offline-file');
        break;
      case 'check-bridge':
        if (mode !== 'bridge') {
          handleSwitchMode('bridge');
        } else {
          void handleCheckAndConnectBridge();
        }
        break;
      case 'download-helper':
        handleDownloadHelperScript();
        break;
      case 'scan-all-usb':
        void handleFindDirectUsb(true);
        break;
      case 'retry-scan':
      case 'retry-operation':
        if (mode === 'simulated') {
          void scanPracticeDevices();
        } else if (mode === 'bridge') {
          void handleCheckAndConnectBridge();
        } else {
          void handleFindDirectUsb();
        }
        break;
      case 'focus-bridge-token':
        if (mode !== 'bridge') {
          handleSwitchMode('bridge');
        }
        setTimeout(() => tokenInputRef.current?.focus(), 0);
        break;
      case 'open-advanced-view':
        onOpenAdvancedView?.();
        break;
      case 'dismiss':
        setFallback(null);
        break;
      default:
        break;
    }
  };

  const bridgeUrlIsCustom = bridgeUrl.trim() !== '' && bridgeUrl.trim() !== 'http://127.0.0.1:8765';

  return (
    <section className="guided-panel" aria-label="Step 1: Connect Your Device" data-testid="guided-connect-step">
      {/* Hero with friendly USB + shield SVG */}
      <div className="guided-hero">
        <div className="guided-hero-copy">
          <span className="guided-step-kicker">Step 1 of 5</span>
          <h2 className="guided-h2">Connect Your Device</h2>
          <p className="guided-lead">
            Plug a USB data cable between your computer and your device, or try Practice Mode with
            virtual devices right here.
          </p>
        </div>
        <div className="guided-hero-art" aria-hidden="true">
          <svg width="112" height="76" viewBox="0 0 112 76" fill="none">
            <rect x="6" y="18" width="38" height="40" rx="8" fill="#17253b" stroke="#38bdf8" strokeWidth="2" />
            <rect x="13" y="25" width="24" height="16" rx="3" fill="#0d1727" stroke="#2dd4bf" strokeWidth="1.5" />
            <circle cx="25" cy="49" r="3" fill="#34d399" />
            <path d="M44 38h24" stroke="#2dd4bf" strokeWidth="3" strokeLinecap="round" strokeDasharray="4 4" />
            <rect x="68" y="14" width="38" height="48" rx="9" fill="#152436" stroke="#34d399" strokeWidth="2" />
            <path
              d="M87 26l9 4v7c0 6-4 10-9 12-5-2-9-6-9-12v-7l9-4z"
              fill="rgba(16, 185, 129, 0.18)"
              stroke="#34d399"
              strokeWidth="1.8"
            />
            <path
              d="M83.5 37.5l2.5 2.5 5-5"
              stroke="#6ee7b7"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </div>

      {/* Auto-detected Environment Bar */}
      <div className="guided-env-bar" data-testid="guided-env-bar">
        <div className="pill-row">
          <span className="pill pill--info" data-testid="guided-env-os-browser">
            {probeState.osLabel} · {probeState.browserLabel}
          </span>
          {mode === 'simulated' ? (
            <span className="pill pill--ok">Practice Mode Active</span>
          ) : mode === 'offline-file' ? (
            <span className="pill pill--ok">USB Stick / Firmware File Mode</span>
          ) : mode === 'bridge' ? (
            <span className={`pill ${bridgeStatus === 'reachable' ? 'pill--ok' : 'pill--warn'}`}>
              {bridgeStatus === 'reachable'
                ? 'Companion Helper Ready'
                : bridgeStatus === 'checking'
                  ? 'Checking Companion Helper...'
                  : 'Companion Helper Mode'}
            </span>
          ) : probeState.capabilities.webUsbSupported && probeState.capabilities.isSecureContext ? (
            <span className="pill pill--ok">Direct USB Ready</span>
          ) : (
            <span className="pill pill--warn">Needs Helper or Practice Mode</span>
          )}
        </div>

        <div className="guided-action-stack">
          {mode !== 'simulated' && (
            <button
              type="button"
              className="btn btn--soft btn--sm"
              disabled={busy}
              onClick={() => handleSwitchMode('simulated')}
              data-testid="guided-practice-mode-btn"
            >
              Try Practice Mode (No Cable Needed)
            </button>
          )}
          {mode !== 'offline-file' && (
            <button
              type="button"
              className="btn btn--soft btn--sm"
              disabled={busy}
              onClick={() => handleSwitchMode('offline-file')}
              data-testid="guided-offline-mode-btn"
            >
              Load Firmware File / USB Stick
            </button>
          )}
          {mode !== 'bridge' && probeState.osBrand !== 'ios' && (
            <button
              type="button"
              className="btn btn--soft btn--sm"
              disabled={busy}
              onClick={() => handleSwitchMode('bridge')}
              data-testid="guided-switch-bridge-btn"
            >
              Use Companion Helper
            </button>
          )}
          {mode !== 'direct' && (
            <button
              type="button"
              className="btn btn--soft btn--sm"
              disabled={busy}
              onClick={() => handleSwitchMode('direct')}
              data-testid="guided-switch-direct-btn"
            >
              Back to Direct USB
            </button>
          )}
        </div>
      </div>

      {/* 60-Second Unknown Car Media Player Helper */}
      {!connectedDevice && (
        <HeadUnitWizard
          onChooseOfflineFile={() => handleSwitchMode('offline-file')}
          onChooseBridge={() => handleSwitchMode('bridge')}
          onChooseDirectUsb={() => handleSwitchMode('direct')}
          onChoosePractice={() => handleSwitchMode('simulated')}
        />
      )}

      {/* Tailored Fallback Guidance Card */}
      {fallbackCard && (
        <FallbackGuidanceCard
          card={fallbackCard}
          onAction={handleFallbackAction}
          onSaveDebugReport={onOpenDebugReport}
          busy={busy}
        />
      )}

      {/* Mode Controls (when not yet connected) */}
      {!connectedDevice && mode === 'direct' && !probeState.initialFallbackScenario && (
        <div className="guided-card" data-testid="guided-direct-box">
          <h3 className="guided-card-title">Ready to Find Your USB Device</h3>
          <p className="guided-body-text">
            Click the button below, then pick your device from the small popup near the top of your
            browser window.
          </p>
          <div className="guided-action-stack">
            <button
              type="button"
              className={fallbackCard ? 'btn btn--soft' : 'btn--cta-primary'}
              disabled={busy}
              onClick={() => void handleFindDirectUsb(false)}
              data-testid="guided-connect-primary-btn"
            >
              {busy ? 'Looking for Device...' : 'Find & Connect My Device'}
            </button>
            <button
              type="button"
              className="btn btn--soft"
              disabled={busy}
              onClick={() => void handleFindDirectUsb(true)}
              data-testid="guided-connect-all-usb-btn"
            >
              Show ALL USB Devices (Any Brand)
            </button>
          </div>
        </div>
      )}

      {!connectedDevice && mode === 'offline-file' && (
        <div className="guided-card" data-testid="guided-offline-box">
          <h3 className="guided-card-title">Open Firmware File or USB Flash Drive</h3>
          <p className="guided-body-text">
            Have a car radio firmware, backup, or settings file (such as{' '}
            <span className="pill pill--muted">config.ini</span>,{' '}
            <span className="pill pill--muted">LTTF133.img</span>,{' '}
            <span className="pill pill--muted">ISPBOOOT.BIN</span>, raw flash{' '}
            <span className="pill pill--muted">.bin</span>, Android{' '}
            <span className="pill pill--muted">.apk</span>, or WebModder{' '}
            <span className="pill pill--muted">.zip</span>)? Open it here — WebModder reads its specs,
            unpacks editable graphics and settings for your AI, and gets your updated file ready for a USB flash drive.
          </p>

          <label className="field">
            <span className="field-label">
              Choose a firmware, config, app, or backup file (.bin, .img, .ini, .zip, .apk)
            </span>
            <input
              type="file"
              accept=".bin,.img,.zip,.apk,.ini,.cfg,.fex,.json,.txt,.squashfs,.sqsh,application/zip,application/octet-stream"
              className="guided-file-input"
              disabled={busy}
              onChange={(e) => void handleLoadOfflineFirmware(e)}
              data-testid="guided-offline-file-input"
            />
          </label>

          <details className="guided-details" data-testid="guided-offline-config-howto">
            <summary>
              <span>How to get Config.ini from your car radio onto a USB stick (1 minute)</span>
              <span className="pill pill--info">113266 Guide</span>
            </summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '10px' }}>
              <p className="guided-muted-text">
                Standard laptops have Host-only USB hardware and cannot emulate a FAT32 USB thumb
                drive for your car radio, so exporting onto a USB stick is the fastest way:
              </p>
              <ol className="guided-steps-list">
                <li>Plug an empty FAT32 USB flash drive into your car radio’s front USB port.</li>
                <li>
                  Open <strong>Settings -&gt; Factory Settings</strong> (<em>Configuração de
                  fábrica</em>) on your car screen.
                </li>
                <li>
                  Enter factory code <span className="pill pill--muted">113266</span> (or try{' '}
                  <span className="pill pill--muted">112345</span>).
                </li>
                <li>
                  Tap <strong>Export config file</strong> (<em>exportar arquivo de configuração</em>)
                  — this saves <span className="pill pill--muted">Config.ini</span> to your USB
                  stick.
                </li>
                <li>Plug that USB stick into your computer and select <span className="pill pill--muted">Config.ini</span> above.</li>
              </ol>
            </div>
          </details>

          {offlineError && (
            <div className="alert alert--error" role="alert" data-testid="guided-offline-error">
              <div>{offlineError}</div>
              {onOpenDebugReport && (
                <div style={{ marginTop: '8px' }}>
                  <button
                    type="button"
                    className="btn btn--soft btn--sm"
                    onClick={onOpenDebugReport}
                  >
                    Save Error Report to Drive
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!connectedDevice && mode === 'bridge' && (
        <div className="guided-card" data-testid="guided-bridge-box">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
            <h3 className="guided-card-title">Connect with WebModder Companion Helper</h3>
            <button
              type="button"
              className="btn btn--soft btn--sm"
              disabled={busy}
              onClick={handleDownloadHelperScript}
              data-testid="guided-download-helper-btn"
            >
              Download 1-Click Helper Script
            </button>
          </div>

          <p className="guided-body-text">
            Run the 1-Click Helper Script on your computer (it automatically opens WebModder
            already paired), or paste the pairing code from your Helper window below.
          </p>

          {helperDownloadedMsg && (
            <div className="alert alert--success" data-testid="guided-helper-downloaded-alert">
              {helperDownloadedMsg}
            </div>
          )}

          {bridgeStatus === 'reachable' && probeState.bridgeAvailableTools.length > 0 && (
            <div className="pill-row" data-testid="guided-bridge-tools-pills">
              {probeState.bridgeAvailableTools.includes('adb') && (
                <span className="pill pill--ok">Android App Ready</span>
              )}
              {probeState.bridgeAvailableTools.includes('fastboot') && (
                <span className="pill pill--ok">Fastboot Ready</span>
              )}
              {(probeState.bridgeAvailableTools.includes('sunxi-fel') ||
                probeState.bridgeAvailableTools.includes('xfel')) && (
                <span className="pill pill--ok">Allwinner Recovery Ready</span>
              )}
              {probeState.bridgeAvailableTools.includes('dfu-util') && (
                <span className="pill pill--ok">USB Update Mode Ready</span>
              )}
            </div>
          )}

          <label className="field">
            <span className="field-label">Pairing Code</span>
            <input
              ref={tokenInputRef}
              type="password"
              className="guided-input guided-input--mono"
              value={bridgeToken}
              onChange={(e) => onBridgeTokenChange(e.target.value)}
              placeholder="Paste the Pairing Token from your Companion Helper window"
              data-testid="guided-bridge-token-input"
            />
          </label>

          <details className="guided-details">
            <summary data-testid="guided-adb-wifi-toggle">
              <span>Or connect an Android car screen over Wi-Fi (no cable)</span>
              <span className="pill pill--info">Optional</span>
            </summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '10px' }}>
              <p className="guided-muted-text">
                If your car media player and laptop are on the same Wi-Fi and Wireless Debugging is
                turned on, type the IP address and port (for example 192.168.1.50:5555).
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                <input
                  type="text"
                  className="guided-input guided-input--mono"
                  style={{ flex: 1, minWidth: '200px' }}
                  value={wifiAddress}
                  onChange={(e) => setWifiAddress(e.target.value)}
                  placeholder="192.168.1.50:5555"
                  data-testid="guided-adb-wifi-input"
                />
                <button
                  type="button"
                  className="btn btn--soft"
                  disabled={busy || !wifiAddress.trim()}
                  onClick={() => void handleConnectAdbWifi()}
                  data-testid="guided-adb-wifi-btn"
                >
                  Connect over Wi-Fi
                </button>
              </div>
            </div>
          </details>

          <details className="guided-details" open={bridgeUrlIsCustom}>
            <summary data-testid="guided-bridge-url-toggle">
              <span>Helper address (optional)</span>
              <span className="pill pill--muted">{bridgeUrl}</span>
            </summary>
            <div style={{ marginTop: '10px' }}>
              <label className="field">
                <span className="field-label">Companion Helper Address</span>
                <input
                  type="url"
                  className="guided-input guided-input--mono"
                  value={bridgeUrl}
                  onChange={(e) => onBridgeUrlChange(e.target.value)}
                  placeholder="http://127.0.0.1:8765"
                  data-testid="guided-bridge-url-input"
                />
              </label>
            </div>
          </details>

          <div className="guided-action-stack">
            <button
              type="button"
              className={fallbackCard ? 'btn btn--soft' : 'btn--cta-primary'}
              disabled={busy}
              onClick={() => void handleCheckAndConnectBridge()}
              data-testid="guided-bridge-connect-btn"
            >
              {busy ? 'Checking Companion Helper...' : 'Check & Connect Companion Helper'}
            </button>
          </div>
        </div>
      )}

      {/* Practice Mode fallback action if list is ever empty */}
      {!connectedDevice &&
        mode === 'simulated' &&
        !fallbackCard &&
        actionableDevices.length === 0 && (
          <div className="guided-card" data-testid="guided-practice-empty-box">
            <h3 className="guided-card-title">Practice Mode Devices</h3>
            <p className="guided-body-text">
              Load our built-in virtual devices to practice every step safely without a USB cable.
            </p>
            <div>
              <button
                type="button"
                className="btn--cta-primary"
                disabled={busy}
                onClick={() => void scanPracticeDevices()}
                data-testid="guided-show-practice-devices-btn"
              >
                {busy ? 'Loading Practice Devices...' : 'Show Practice Devices'}
              </button>
            </div>
          </div>
        )}

      {/* Multi-device Cards (hidden when a fallback instruction card is active) */}
      {!connectedDevice && !fallbackCard && actionableDevices.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }} data-testid="guided-device-list">
          <h3 className="guided-card-title">
            {mode === 'simulated'
              ? 'Choose a Practice Device'
              : 'Devices Ready to Connect'}
          </h3>

          <div className="guided-grid-cards">
            {actionableDevices.map((dev) => {
              const summary = buckets.summaries[dev.id]!;
              const pillClass =
                summary.supportTone === 'ok'
                  ? 'pill--ok'
                  : summary.supportTone === 'info'
                    ? 'pill--info'
                    : 'pill--warn';
              return (
                <article
                  key={dev.id}
                  className="guided-card"
                  data-testid={`guided-device-card-${dev.id}`}
                >
                  <div className="guided-device-card__top">
                    <div style={{ minWidth: 0 }}>
                      <h4 className="guided-card-title" style={{ fontSize: '1rem' }}>
                        {summary.title}
                      </h4>
                      <p className="guided-muted-text">{summary.categoryLabel}</p>
                    </div>
                    <span className={`pill ${pillClass}`}>{summary.supportLabel}</span>
                  </div>

                  <p className="guided-muted-text">
                    {summary.description || formatFriendlyDeviceDescription(dev)}
                  </p>

                  <div style={{ marginTop: 'auto' }}>
                    <button
                      type="button"
                      className="btn--cta-primary"
                      style={{ width: '100%' }}
                      disabled={busy}
                      onClick={() => {
                        const t = deviceTransports.get(dev.id);
                        if (t) void connectDiscoveredDevice(t, dev);
                      }}
                      data-testid={`guided-connect-device-${dev.id}`}
                    >
                      Connect
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      )}

      {/* Collapsed disclosure for non-target host USB items */}
      {!connectedDevice && buckets.otherUsbItems.length > 0 && (
        <details className="guided-details" data-testid="guided-other-usb-details">
          <summary>
            <span>Other USB items (not flashable)</span>
            <span className="pill pill--muted">{buckets.otherUsbItems.length}</span>
          </summary>
          <p className="guided-muted-text" style={{ marginTop: '8px' }}>
            These are everyday computer accessories (such as keyboards, mice, or hubs) that
            WebModder safely ignores.
          </p>
          <ul className="guided-steps-list" style={{ marginTop: '8px', listStyle: 'disc' }}>
            {buckets.otherUsbItems.map((item) => (
              <li key={item.id}>{formatFriendlyDeviceTitle(item)}</li>
            ))}
          </ul>
        </details>
      )}

      {/* Connected Confirmation & Primary Next Action */}
      {connectedDevice && (
        <div className="guided-card guided-card--ok" data-testid="guided-connected-summary">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
            <div>
              <span className="pill pill--ok">Connected Safely</span>
              <h3 className="guided-card-title" style={{ marginTop: '8px' }}>
                {formatFriendlyDeviceTitle(connectedDevice)}
              </h3>
              <p className="guided-body-text">
                {connectedDevice.transportKind === 'simulated'
                  ? 'Practice device is ready. Next, let’s save a full safety backup before making any changes.'
                  : 'Your device is connected and ready. Next, let’s save a full safety backup before making any changes.'}
              </p>
            </div>
          </div>

          <div className="guided-cta-bar">
            <button
              type="button"
              className="btn btn--soft"
              disabled={busy}
              onClick={() => void handleDisconnect()}
              data-testid="guided-disconnect-btn"
            >
              Switch / Disconnect Device
            </button>

            <button
              type="button"
              className="btn--cta-primary"
              disabled={busy}
              onClick={onProceedToCapture}
              data-testid="guided-next-to-capture-btn"
            >
              Continue to Step 2: Save Backup
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
