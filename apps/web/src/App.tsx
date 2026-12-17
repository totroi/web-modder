import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SimulatedTransport,
  requestGoogleAccessToken,
  uploadBundleToDrive,
  type CapabilityEnvironment,
  type CapturedBundle,
  type DeviceTransport,
  type DiscoveredDevice,
  type HardwareConstraints,
  type SimulatedTransportOptions,
  type TransportLogEntry
} from '@web-modder/core';
import { CapabilityBanner, type BridgeReachabilityState } from './components/CapabilityBanner';
import { CapturePanel } from './components/CapturePanel';
import { DeployPanel } from './components/DeployPanel';
import { DeviceConnector, type ConnectionMode } from './components/DeviceConnector';
import { ExportPanel } from './components/ExportPanel';
import { OperationConsole } from './components/OperationConsole';
import { DebugReportPanel } from './components/guided/DebugReportPanel';
import { GuidedCaptureStep } from './components/guided/GuidedCaptureStep';
import { GuidedConnectStep } from './components/guided/GuidedConnectStep';
import { GuidedDeployStep } from './components/guided/GuidedDeployStep';
import { GuidedExportStep } from './components/guided/GuidedExportStep';
import { GuidedInspectModStep } from './components/guided/GuidedInspectModStep';
import { GuidedStepper } from './components/guided/GuidedStepper';
import {
  buildDiagnosticReport,
  createDiagnosticErrorEvent,
  type DiagnosticErrorEvent
} from './guided/diagnostics';
import { formatFriendlyDeviceTitle } from './guided/plainLanguage';
import type { GuidedStepId, PreparedModState, ViewMode } from './guided/types';
import {
  DEFAULT_BRIDGE_URL,
  parseGuidedQueryParams,
  useEnvironmentAutoDetect
} from './guided/useEnvironmentAutoDetect';

export type WorkbenchStage = 'connect' | 'capture' | 'export' | 'deploy';

export interface AppProps {
  initialMode?: ConnectionMode;
  initialViewMode?: ViewMode;
  capabilityEnvironment?: CapabilityEnvironment;
  simulatedTransportOptions?: SimulatedTransportOptions;
  autoProbeBridge?: boolean;
  defaultGoogleClientId?: string;
  requestGoogleAccessTokenImpl?: typeof requestGoogleAccessToken;
  uploadBundleToDriveImpl?: typeof uploadBundleToDrive;
}

export const App: React.FC<AppProps> = ({
  initialMode,
  initialViewMode,
  capabilityEnvironment,
  simulatedTransportOptions,
  autoProbeBridge,
  defaultGoogleClientId,
  requestGoogleAccessTokenImpl,
  uploadBundleToDriveImpl
}) => {
  const initialQuery = useMemo(() => parseGuidedQueryParams(), []);

  const [viewMode, setViewMode] = useState<ViewMode>(
    () => initialViewMode ?? initialQuery.view ?? 'guided'
  );
  const [guidedStep, setGuidedStep] = useState<GuidedStepId>('connect');
  const [stage, setStage] = useState<WorkbenchStage>('connect');
  const [mode, setMode] = useState<ConnectionMode>(() => {
    if (initialMode) return initialMode;
    if (initialQuery.demo) return 'simulated';
    if (initialQuery.bridgeToken) return 'bridge';
    return 'direct';
  });

  const [bridgeUrl, setBridgeUrl] = useState<string>(
    () =>
      initialQuery.bridgeUrl ||
      import.meta.env.VITE_BRIDGE_DEFAULT_URL ||
      DEFAULT_BRIDGE_URL
  );
  const [bridgeToken, setBridgeToken] = useState<string>(() => initialQuery.bridgeToken ?? '');
  const [bridgeStatus, setBridgeStatus] = useState<BridgeReachabilityState>('unchecked');
  const [bridgeDetail, setBridgeDetail] = useState<string | undefined>(undefined);

  const [activeTransport, setActiveTransport] = useState<DeviceTransport | null>(null);
  const [connectedDevice, setConnectedDevice] = useState<DiscoveredDevice | null>(null);
  const [constraints, setConstraints] = useState<HardwareConstraints | null>(null);
  const [capturedBundle, setCapturedBundle] = useState<CapturedBundle | null>(null);
  const [preparedMod, setPreparedMod] = useState<PreparedModState | null>(null);
  const [modCompleted, setModCompleted] = useState<boolean>(false);
  const [exportCompleted, setExportCompleted] = useState<boolean>(false);

  const [logs, setLogs] = useState<TransportLogEntry[]>([]);
  const [discoveredDevices, setDiscoveredDevices] = useState<DiscoveredDevice[]>([]);
  const [diagnosticErrors, setDiagnosticErrors] = useState<DiagnosticErrorEvent[]>([]);
  const [debugReportOpen, setDebugReportOpen] = useState<boolean>(false);
  const [consoleOpen, setConsoleOpen] = useState<boolean>(true);

  const lastConnectedDeviceIdRef = useRef<string | null>(null);

  const autoDetect = useEnvironmentAutoDetect({
    capabilityEnvironment,
    bridgeUrl,
    autoProbeBridge
  });

  useEffect(() => {
    setBridgeStatus(autoDetect.bridgeStatus);
    setBridgeDetail(autoDetect.bridgeStatusDetail);
  }, [autoDetect.bridgeStatus, autoDetect.bridgeStatusDetail]);

  // Scrub #bridgeToken= from URL fragment after capturing it into React state
  useEffect(() => {
    if (
      initialQuery.bridgeToken &&
      typeof window !== 'undefined' &&
      window.location.hash.includes('bridgeToken=')
    ) {
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${window.location.search}`
      );
    }
  }, [initialQuery.bridgeToken]);

  const createSimulatedTransport = useCallback(
    () => new SimulatedTransport(simulatedTransportOptions),
    [simulatedTransportOptions]
  );

  const appendLog = useCallback(
    (level: TransportLogEntry['level'], stageName: string, message: string) => {
      setLogs((prev) => [
        ...prev.slice(-199),
        {
          timestamp: new Date().toISOString(),
          level,
          stage: stageName,
          message
        }
      ]);
    },
    []
  );

  const recordDiagnosticError = useCallback((event: DiagnosticErrorEvent) => {
    setDiagnosticErrors((prev) => [...prev.slice(-99), event]);
  }, []);

  const handleDevicesDiscovered = useCallback((list: DiscoveredDevice[]) => {
    setDiscoveredDevices((prev) => {
      const byId = new Map<string, DiscoveredDevice>();
      for (const item of prev) {
        byId.set(item.id, item);
      }
      for (const item of list) {
        byId.set(item.id, item);
      }
      return Array.from(byId.values());
    });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onWindowError = (ev: ErrorEvent) => {
      recordDiagnosticError(
        createDiagnosticErrorEvent(ev.error ?? new Error(ev.message || 'Window error'), {
          stage: 'runtime'
        })
      );
    };
    const onUnhandledRejection = (ev: PromiseRejectionEvent) => {
      recordDiagnosticError(
        createDiagnosticErrorEvent(ev.reason, {
          stage: 'unhandled-rejection'
        })
      );
    };
    window.addEventListener('error', onWindowError);
    window.addEventListener('unhandledrejection', onUnhandledRejection);
    return () => {
      window.removeEventListener('error', onWindowError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
    };
  }, [recordDiagnosticError]);

  const handleDeviceConnected = useCallback(
    (transport: DeviceTransport, device: DiscoveredDevice) => {
      const isDifferentDevice =
        lastConnectedDeviceIdRef.current !== null &&
        lastConnectedDeviceIdRef.current !== device.id;

      setActiveTransport(transport);
      setConnectedDevice(device);

      if (isDifferentDevice) {
        setConstraints(null);
        setPreparedMod(null);
        setModCompleted(false);
        setExportCompleted(false);
      }

      lastConnectedDeviceIdRef.current = device.id;
    },
    []
  );

  const handleDeviceDisconnected = useCallback(() => {
    setConnectedDevice(null);
    setConstraints(null);
  }, []);

  const handleBundleCaptured = useCallback((bundle: CapturedBundle) => {
    setCapturedBundle(bundle);
    setExportCompleted(false);
  }, []);

  const handleBridgeHealthChange = useCallback(
    (status: BridgeReachabilityState, detail?: string) => {
      setBridgeStatus(status);
      setBridgeDetail(detail);
    },
    []
  );

  const combinedLogs = useMemo(() => {
    const transportLogs = activeTransport ? activeTransport.getLog() : [];
    const seen = new Set<string>();
    const merged: TransportLogEntry[] = [];
    for (const entry of [...logs, ...transportLogs]) {
      const key = `${entry.timestamp}|${entry.stage}|${entry.message}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(entry);
      }
    }
    return merged.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }, [logs, activeTransport]);

  const diagnosticReport = useMemo(
    () =>
      buildDiagnosticReport({
        appContext: {
          origin:
            typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '',
          viewMode,
          guidedStep,
          connectionMode: mode,
          bridgeUrl,
          bridgeStatus,
          bridgeVersion: autoDetect.probeState.bridgeVersion,
          bridgeAvailableTools: autoDetect.probeState.bridgeAvailableTools
        },
        environment: autoDetect.capabilities,
        discoveredDevices,
        connectedDevice,
        constraints,
        capturedBundle,
        errorEvents: diagnosticErrors,
        logs: combinedLogs
      }),
    [
      autoDetect.capabilities,
      autoDetect.probeState.bridgeAvailableTools,
      autoDetect.probeState.bridgeVersion,
      bridgeStatus,
      bridgeUrl,
      capturedBundle,
      combinedLogs,
      connectedDevice,
      constraints,
      diagnosticErrors,
      discoveredDevices,
      guidedStep,
      mode,
      viewMode
    ]
  );

  const hasMatchingBundle = Boolean(
    capturedBundle &&
      (!connectedDevice || capturedBundle.manifest.deviceId === connectedDevice.id)
  );

  const completedSteps = useMemo<GuidedStepId[]>(() => {
    const done: GuidedStepId[] = [];
    if (connectedDevice) done.push('connect');
    if (hasMatchingBundle) done.push('capture');
    if (hasMatchingBundle && (modCompleted || Boolean(preparedMod))) done.push('mod');
    if (hasMatchingBundle && exportCompleted) done.push('export');
    return done;
  }, [connectedDevice, exportCompleted, hasMatchingBundle, modCompleted, preparedMod]);

  const unlockedSteps = useMemo<GuidedStepId[]>(() => {
    const unlocked: GuidedStepId[] = ['connect'];
    if (connectedDevice || capturedBundle) {
      unlocked.push('capture');
    }
    if (hasMatchingBundle) {
      unlocked.push('mod', 'export');
    }
    if (connectedDevice || capturedBundle) {
      unlocked.push('deploy');
    }
    return unlocked;
  }, [capturedBundle, connectedDevice, hasMatchingBundle]);

  const stepSummaries = useMemo<Partial<Record<GuidedStepId, string>>>(() => {
    const summaries: Partial<Record<GuidedStepId, string>> = {};
    if (connectedDevice) {
      summaries.connect = formatFriendlyDeviceTitle(connectedDevice);
    }
    if (hasMatchingBundle && capturedBundle) {
      summaries.capture =
        capturedBundle.manifest.artifacts.length > 0
          ? `${capturedBundle.manifest.artifacts.length} area(s) saved`
          : 'Report saved';
    }
    if (preparedMod?.payload) {
      summaries.mod = preparedMod.fileName;
    } else if (preparedMod?.source === 'none') {
      summaries.mod = 'Keep original';
    }
    if (exportCompleted) {
      summaries.export = 'Ready';
    }
    return summaries;
  }, [capturedBundle, connectedDevice, exportCompleted, hasMatchingBundle, preparedMod]);

  const viewToggleControl = (
    <div className="view-toggle" role="group" aria-label="View mode" data-testid="view-mode-toggle">
      <button
        type="button"
        className="view-toggle-btn"
        aria-pressed={viewMode === 'guided'}
        onClick={() => setViewMode('guided')}
        data-testid="view-mode-guided-btn"
      >
        Guided Mode
      </button>
      <button
        type="button"
        className="view-toggle-btn"
        aria-pressed={viewMode === 'advanced'}
        onClick={() => setViewMode('advanced')}
        data-testid="view-mode-advanced-btn"
      >
        Advanced View
      </button>
    </div>
  );

  if (viewMode === 'guided') {
    return (
      <div className="guided-shell">
        <header className="guided-header">
          <div className="guided-brand">
            <div className="guided-brand-mark" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
                <path
                  d="M12 2.5l7.5 3v5.5c0 4.8-3.1 8.6-7.5 10.5C7.6 19.6 4.5 15.8 4.5 11V5.5L12 2.5z"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinejoin="round"
                />
                <path
                  d="M9 12l2 2 4-4"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <div>
              <h1 className="guided-title">WebModder</h1>
              <p className="guided-subtitle">
                Safe, step-by-step USB backup and customization
              </p>
            </div>
          </div>

          <div className="guided-header-right">
            {connectedDevice ? (
              <span className="pill pill--ok" data-testid="header-connected-pill">
                Connected: {formatFriendlyDeviceTitle(connectedDevice)}
              </span>
            ) : (
              <span className="pill pill--muted" data-testid="header-disconnected-pill">
                No Device Connected
              </span>
            )}

            {capturedBundle && (
              <span className="pill pill--info" data-testid="header-bundle-pill">
                Backup: {capturedBundle.manifest.artifacts.length} area(s)
              </span>
            )}

            <button
              type="button"
              className="btn btn--soft btn--sm"
              onClick={() => setDebugReportOpen((open) => !open)}
              data-testid="header-debug-report-btn"
            >
              {diagnosticErrors.length > 0
                ? `Save Debug Info (${diagnosticErrors.length})`
                : 'Save Debug Info'}
            </button>

            {viewToggleControl}
          </div>
        </header>

        <GuidedStepper
          currentStep={guidedStep}
          completedSteps={completedSteps}
          unlockedSteps={unlockedSteps}
          onSelectStep={setGuidedStep}
          stepSummaries={stepSummaries}
        />

        <main style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <DebugReportPanel
            open={debugReportOpen}
            onClose={() => setDebugReportOpen(false)}
            report={diagnosticReport}
            defaultGoogleClientId={defaultGoogleClientId}
            onLog={appendLog}
            requestAccessTokenImpl={requestGoogleAccessTokenImpl}
            uploadBundleImpl={uploadBundleToDriveImpl}
          />

          {guidedStep === 'connect' && (
            <GuidedConnectStep
              mode={mode}
              onModeChange={setMode}
              probeState={autoDetect.probeState}
              bridgeUrl={bridgeUrl}
              onBridgeUrlChange={setBridgeUrl}
              bridgeToken={bridgeToken}
              onBridgeTokenChange={setBridgeToken}
              bridgeStatus={autoDetect.bridgeStatus}
              onProbeBridge={autoDetect.probeBridgeNow}
              activeTransport={activeTransport}
              connectedDevice={connectedDevice}
              onDeviceConnected={handleDeviceConnected}
              onDeviceDisconnected={handleDeviceDisconnected}
              onProceedToCapture={() => setGuidedStep('capture')}
              onOpenAdvancedView={() => setViewMode('advanced')}
              onDevicesDiscovered={handleDevicesDiscovered}
              onRecordError={recordDiagnosticError}
              onOpenDebugReport={() => setDebugReportOpen(true)}
              onLog={appendLog}
              autoScanSimulated={initialQuery.demo || mode === 'simulated'}
              createSimulatedTransport={createSimulatedTransport}
            />
          )}

          {guidedStep === 'capture' && (
            <GuidedCaptureStep
              transport={activeTransport}
              connectedDevice={connectedDevice}
              constraints={constraints}
              capturedBundle={capturedBundle}
              probeState={autoDetect.probeState}
              onConstraintsLoaded={setConstraints}
              onBundleCaptured={handleBundleCaptured}
              onBackToConnect={() => setGuidedStep('connect')}
              onProceedToMod={() => setGuidedStep('mod')}
              onProceedToExport={() => setGuidedStep('export')}
              onSwitchToBridge={() => {
                setMode('bridge');
                setGuidedStep('connect');
              }}
              onSwitchToPracticeMode={() => {
                setMode('simulated');
                setGuidedStep('connect');
              }}
              onRecordError={recordDiagnosticError}
              onOpenDebugReport={() => setDebugReportOpen(true)}
              onLog={appendLog}
            />
          )}

          {guidedStep === 'mod' && (
            <GuidedInspectModStep
              connectedDevice={connectedDevice}
              constraints={constraints}
              capturedBundle={capturedBundle}
              preparedMod={preparedMod}
              onPreparedModChange={setPreparedMod}
              onBackToCapture={() => setGuidedStep('capture')}
              onProceedToExport={() => {
                setModCompleted(true);
                setGuidedStep('export');
              }}
              onRecordError={recordDiagnosticError}
              onOpenDebugReport={() => setDebugReportOpen(true)}
              onLog={appendLog}
            />
          )}

          {guidedStep === 'export' && (
            <GuidedExportStep
              capturedBundle={capturedBundle}
              defaultGoogleClientId={defaultGoogleClientId}
              onBackToCapture={() => setGuidedStep('capture')}
              onProceedToDeploy={() => {
                setExportCompleted(true);
                setGuidedStep('deploy');
              }}
              onLog={appendLog}
            />
          )}

          {guidedStep === 'deploy' && (
            <GuidedDeployStep
              transport={activeTransport}
              connectedDevice={connectedDevice}
              constraints={constraints}
              capturedBundle={capturedBundle}
              preparedMod={preparedMod}
              probeState={autoDetect.probeState}
              onPreparedModChange={setPreparedMod}
              onBackToConnect={() => setGuidedStep('connect')}
              onBackToCapture={() => setGuidedStep('capture')}
              onBackToMod={() => setGuidedStep('mod')}
              onRecordError={recordDiagnosticError}
              onOpenDebugReport={() => setDebugReportOpen(true)}
              onLog={appendLog}
            />
          )}
        </main>
      </div>
    );
  }

  return (
    <div className="studio-shell">
      <header className="studio-header">
        <div className="studio-brand">
          <div className="brand-mark" aria-hidden="true">
            WM
          </div>
          <div>
            <h1 className="studio-title">WebModder USB Hardware Studio</h1>
            <p className="studio-subtitle">
              Capture firmware &amp; hardware limits, export portable bundles, and flash safely over USB
            </p>
          </div>
        </div>

        <div className="header-actions">
          {connectedDevice ? (
            <span className="pill pill--ok" data-testid="header-connected-pill">
              Connected: {connectedDevice.usb.productName || connectedDevice.id}
            </span>
          ) : (
            <span className="pill pill--muted" data-testid="header-disconnected-pill">
              No Device Connected
            </span>
          )}
          {capturedBundle && (
            <span className="pill pill--info" data-testid="header-bundle-pill">
              Backup: {capturedBundle.manifest.artifacts.length} partition(s)
            </span>
          )}
          <button
            type="button"
            className="btn btn--soft btn--sm"
            onClick={() => setDebugReportOpen((open) => !open)}
            data-testid="header-debug-report-btn"
          >
            {diagnosticErrors.length > 0
              ? `Save Debug Info (${diagnosticErrors.length})`
              : 'Save Debug Info'}
          </button>
          {viewToggleControl}
        </div>
      </header>

      <DebugReportPanel
        open={debugReportOpen}
        onClose={() => setDebugReportOpen(false)}
        report={diagnosticReport}
        defaultGoogleClientId={defaultGoogleClientId}
        onLog={appendLog}
        requestAccessTokenImpl={requestGoogleAccessTokenImpl}
        uploadBundleImpl={uploadBundleToDriveImpl}
      />

      <nav className="stage-nav" role="tablist" aria-label="WebModder Workbench Stages">
        <button
          type="button"
          role="tab"
          aria-selected={stage === 'connect'}
          className="stage-tab"
          onClick={() => setStage('connect')}
          data-testid="stage-tab-connect"
        >
          <span className="stage-num">1</span>
          <span className="stage-label">
            <span className="stage-name">Environment &amp; Connect</span>
            <span className="stage-meta">
              {connectedDevice ? connectedDevice.chipset.socFamily : 'Capabilities & USB'}
            </span>
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={stage === 'capture'}
          className="stage-tab"
          onClick={() => setStage('capture')}
          data-testid="stage-tab-capture"
        >
          <span className="stage-num">2</span>
          <span className="stage-label">
            <span className="stage-name">Capture &amp; Hardware Limits</span>
            <span className="stage-meta">
              {constraints ? `${constraints.partitions.length} partitions` : 'Inspect & SHA-256'}
            </span>
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={stage === 'export'}
          className="stage-tab"
          onClick={() => setStage('export')}
          data-testid="stage-tab-export"
        >
          <span className="stage-num">3</span>
          <span className="stage-label">
            <span className="stage-name">Export Studio</span>
            <span className="stage-meta">Portable .zip &amp; Drive</span>
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={stage === 'deploy'}
          className="stage-tab"
          onClick={() => setStage('deploy')}
          data-testid="stage-tab-deploy"
        >
          <span className="stage-num">4</span>
          <span className="stage-label">
            <span className="stage-name">Validate &amp; Flash</span>
            <span className="stage-meta">Safety-gated USB write</span>
          </span>
        </button>
      </nav>

      <main style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {stage === 'connect' && (
          <>
            <CapabilityBanner
              environment={capabilityEnvironment}
              bridgeStatus={bridgeStatus}
              bridgeStatusDetail={bridgeDetail}
              onSelectBridgeMode={() => setMode('bridge')}
              onSelectSimulatedMode={() => setMode('simulated')}
            />
            <DeviceConnector
              mode={mode}
              onModeChange={setMode}
              bridgeUrl={bridgeUrl}
              onBridgeUrlChange={setBridgeUrl}
              bridgeToken={bridgeToken}
              onBridgeTokenChange={setBridgeToken}
              onBridgeHealthChange={handleBridgeHealthChange}
              activeTransport={activeTransport}
              connectedDevice={connectedDevice}
              onDeviceConnected={handleDeviceConnected}
              onDeviceDisconnected={handleDeviceDisconnected}
              onLog={appendLog}
              autoScanSimulated={initialQuery.demo || mode === 'simulated'}
              createSimulatedTransport={createSimulatedTransport}
            />
            {connectedDevice && (
              <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => setStage('capture')}
                  data-testid="proceed-to-capture-btn"
                >
                  Continue to Stage 2: Capture &amp; Hardware Limits →
                </button>
              </div>
            )}
          </>
        )}

        {stage === 'capture' && (
          <CapturePanel
            transport={activeTransport}
            connectedDevice={connectedDevice}
            constraints={constraints}
            capturedBundle={capturedBundle}
            onConstraintsLoaded={setConstraints}
            onBundleCaptured={handleBundleCaptured}
            onLog={appendLog}
            onProceedToExport={() => setStage('export')}
          />
        )}

        {stage === 'export' && (
          <ExportPanel
            capturedBundle={capturedBundle}
            constraints={constraints}
            defaultGoogleClientId={defaultGoogleClientId}
            onLog={appendLog}
            onProceedToDeploy={() => setStage('deploy')}
          />
        )}

        {stage === 'deploy' && (
          <DeployPanel
            transport={activeTransport}
            connectedDevice={connectedDevice}
            constraints={constraints}
            capturedBundle={capturedBundle}
            onLog={appendLog}
          />
        )}
      </main>

      <OperationConsole
        logs={combinedLogs}
        open={consoleOpen}
        onToggle={() => setConsoleOpen((o) => !o)}
        onClear={() => setLogs([])}
      />
    </div>
  );
};

export default App;
