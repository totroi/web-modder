import React, { useMemo } from 'react';
import {
  detectBrowserCapabilities,
  type BrowserCapabilities,
  type CapabilityEnvironment
} from '@web-modder/core';

export type BridgeReachabilityState = 'unchecked' | 'checking' | 'reachable' | 'unreachable';

export interface CapabilityBannerProps {
  environment?: CapabilityEnvironment;
  bridgeStatus?: BridgeReachabilityState;
  bridgeStatusDetail?: string;
  onSelectBridgeMode?: () => void;
  onSelectSimulatedMode?: () => void;
}

function formatOsLabel(os: BrowserCapabilities['os']): string {
  switch (os) {
    case 'windows':
      return 'Windows';
    case 'macos':
      return 'macOS';
    case 'linux':
      return 'Linux';
    case 'android':
      return 'Android';
    case 'ios':
      return 'iOS / iPadOS';
    default:
      return 'Unknown OS';
  }
}

function formatBrowserLabel(browser: BrowserCapabilities['browser']): string {
  switch (browser) {
    case 'chromium':
      return 'Chromium';
    case 'firefox':
      return 'Firefox';
    case 'safari':
      return 'Safari';
    case 'webkit-ios':
      return 'iOS WebKit';
    default:
      return 'Unknown Browser';
  }
}

export const CapabilityBanner: React.FC<CapabilityBannerProps> = ({
  environment,
  bridgeStatus = 'unchecked',
  bridgeStatusDetail,
  onSelectBridgeMode,
  onSelectSimulatedMode
}) => {
  const caps = useMemo(() => detectBrowserCapabilities(environment), [environment]);

  const bridgePillClass =
    bridgeStatus === 'reachable'
      ? 'pill--ok'
      : bridgeStatus === 'unreachable'
        ? 'pill--warn'
        : bridgeStatus === 'checking'
          ? 'pill--info'
          : 'pill--muted';

  const bridgePillLabel =
    bridgeStatus === 'reachable'
      ? 'Bridge: Reachable'
      : bridgeStatus === 'unreachable'
        ? 'Bridge: Offline'
        : bridgeStatus === 'checking'
          ? 'Bridge: Checking...'
          : 'Bridge: Not Tested';

  return (
    <section
      className="panel"
      aria-label="Browser USB Capabilities"
      data-testid="capability-banner"
    >
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Browser &amp; USB Environment Detection</h2>
          <p className="panel-desc" data-testid="capability-summary">
            {caps.summary}
          </p>
        </div>

        <div className="pill-row" aria-label="Detected environment status pills">
          <span className="pill pill--info" data-testid="pill-os-browser">
            {formatOsLabel(caps.os)} · {formatBrowserLabel(caps.browser)}
            {caps.isMobile ? ' (Mobile)' : ''}
          </span>
          <span
            className={`pill ${caps.isSecureContext ? 'pill--ok' : 'pill--err'}`}
            data-testid="pill-secure-context"
          >
            {caps.isSecureContext ? 'Secure Context' : 'Insecure Context'}
          </span>
          <span
            className={`pill ${caps.webUsbSupported ? 'pill--ok' : 'pill--err'}`}
            data-testid="pill-webusb"
          >
            WebUSB: {caps.webUsbSupported ? 'Available' : 'Unavailable'}
          </span>
          <span
            className={`pill ${caps.webSerialSupported ? 'pill--ok' : 'pill--muted'}`}
            data-testid="pill-webserial"
          >
            WebSerial: {caps.webSerialSupported ? 'Available' : 'Unavailable'}
          </span>
          <span
            className={`pill ${caps.webHidSupported ? 'pill--ok' : 'pill--muted'}`}
            data-testid="pill-webhid"
          >
            WebHID: {caps.webHidSupported ? 'Available' : 'Unavailable'}
          </span>
          <span className={`pill ${bridgePillClass}`} data-testid="pill-bridge-status">
            {bridgePillLabel}
          </span>
        </div>
      </div>

      {bridgeStatusDetail && (
        <div className="alert alert--info" data-testid="bridge-status-detail">
          {bridgeStatusDetail}
        </div>
      )}

      {caps.reasons.length > 0 && (
        <ul
          style={{ margin: 0, paddingLeft: '1.2rem', color: 'var(--text-secondary)', fontSize: '0.84rem' }}
          data-testid="capability-reasons"
        >
          {caps.reasons.map((reason, index) => (
            <li key={index}>{reason}</li>
          ))}
        </ul>
      )}

      {caps.guidance.length > 0 && (
        <div className="card-grid" data-testid="capability-guidance-list">
          {caps.guidance.map((item) => {
            const alertClass =
              item.severity === 'action'
                ? 'alert--error'
                : item.severity === 'warning'
                  ? 'alert--warning'
                  : 'alert--info';
            return (
              <div
                key={item.id}
                className={`alert ${alertClass}`}
                data-testid={`guidance-${item.id}`}
              >
                <div className="alert-title">{item.title}</div>
                <div>{item.detail}</div>
              </div>
            );
          })}
        </div>
      )}

      {(caps.bridgeRecommended || !caps.webUsbSupported) && (onSelectBridgeMode || onSelectSimulatedMode) && (
        <div className="btn-row">
          {onSelectBridgeMode && (
            <button
              type="button"
              className="btn btn--sm"
              onClick={onSelectBridgeMode}
              data-testid="switch-to-bridge-btn"
            >
              Use Companion Bridge
            </button>
          )}
          {onSelectSimulatedMode && (
            <button
              type="button"
              className="btn btn--sm"
              onClick={onSelectSimulatedMode}
              data-testid="switch-to-sim-btn"
            >
              Try Simulated Device Lab
            </button>
          )}
        </div>
      )}
    </section>
  );
};
