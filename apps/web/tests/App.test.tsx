import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CapabilityEnvironment } from '@web-modder/core';
import { App } from '../src/App';

const LINUX_CHROME_ENV: CapabilityEnvironment = {
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
  platform: 'Linux x86_64',
  isSecureContext: true,
  hasWebUsb: true,
  hasWebSerial: true,
  hasWebHid: true
};

describe('App Workbench & Guided Studio', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/');
  });

  it('defaults to Guided Mode on mount without ?view=advanced and omits operation-console', () => {
    window.history.pushState({}, '', '/');

    render(<App capabilityEnvironment={LINUX_CHROME_ENV} />);

    expect(screen.getByTestId('guided-stepper')).toBeInTheDocument();
    expect(screen.getByTestId('guided-connect-step')).toBeInTheDocument();
    expect(screen.getByTestId('view-mode-guided-btn')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('view-mode-advanced-btn')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('operation-console')).not.toBeInTheDocument();
    expect(screen.queryByTestId('capability-banner')).not.toBeInTheDocument();
  });

  it('auto-enters Practice Mode on ?demo=1 in Guided Mode and lists all 3 virtual devices', async () => {
    window.history.pushState({}, '', '/?demo=1');

    render(<App capabilityEnvironment={LINUX_CHROME_ENV} />);

    expect(screen.getByTestId('guided-stepper')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('guided-device-card-sim-allwinner-carplay')).toBeInTheDocument();
    });
    expect(screen.getByTestId('guided-device-card-sim-rockchip-px5')).toBeInTheDocument();
    expect(screen.getByTestId('guided-device-card-sim-sunplus-dongle')).toBeInTheDocument();
    expect(screen.queryByTestId('operation-console')).not.toBeInTheDocument();
  });

  it('shows insecure-context fallback in Guided Mode when capabilityEnvironment.isSecureContext is false', () => {
    window.history.pushState({}, '', '/');

    render(
      <App
        capabilityEnvironment={{
          ...LINUX_CHROME_ENV,
          isSecureContext: false,
          hasWebUsb: false,
          hasWebSerial: false,
          hasWebHid: false
        }}
      />
    );

    expect(screen.getByTestId('fallback-card-insecure-context')).toBeInTheDocument();
    expect(screen.getByTestId('fallback-card-title')).toHaveTextContent(/secure web address/i);
    expect(screen.getByTestId('fallback-action-try-practice-mode')).toBeInTheDocument();
  });

  it('supports ?demo=1&view=advanced in Advanced Workbench and navigates across all 4 stages', async () => {
    window.history.pushState({}, '', '/?demo=1&view=advanced');

    render(<App capabilityEnvironment={LINUX_CHROME_ENV} />);

    expect(screen.getByTestId('capability-banner')).toBeInTheDocument();
    expect(screen.getByTestId('mode-simulated')).toHaveAttribute('aria-pressed', 'true');

    await waitFor(() => {
      expect(screen.getByTestId('device-card-sim-allwinner-carplay')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('connect-btn-sim-allwinner-carplay'));

    await waitFor(() => {
      expect(screen.getByTestId('header-connected-pill')).toBeInTheDocument();
    });

    // Proceed to Stage 2
    fireEvent.click(screen.getByTestId('proceed-to-capture-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('hardware-constraints-summary')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('capture-selected-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('capture-manifest-summary')).toBeInTheDocument();
    });

    // Proceed to Stage 3
    fireEvent.click(screen.getByTestId('proceed-to-export-btn'));
    expect(screen.getByTestId('export-panel')).toBeInTheDocument();

    // Proceed to Stage 4
    fireEvent.click(screen.getByTestId('proceed-to-deploy-btn'));
    expect(screen.getByTestId('deploy-panel')).toBeInTheDocument();

    // Operation console is visible and recorded events
    expect(screen.getByTestId('operation-console')).toBeInTheDocument();
    expect(screen.getByTestId('console-log-entries')).toHaveTextContent(/Captured/i);
  });

  it('also supports entering Advanced View via initialViewMode="advanced" or toggle button while preserving session state', async () => {
    window.history.pushState({}, '', '/?demo=1');

    render(<App capabilityEnvironment={LINUX_CHROME_ENV} />);

    await waitFor(() => {
      expect(screen.getByTestId('guided-connect-device-sim-allwinner-carplay')).toBeInTheDocument();
    });

    // Connect device and capture backup in Guided Mode
    fireEvent.click(screen.getByTestId('guided-connect-device-sim-allwinner-carplay'));
    await waitFor(() => {
      expect(screen.getByTestId('guided-next-to-capture-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('guided-next-to-capture-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('guided-capture-btn')).toBeEnabled();
    });
    fireEvent.click(screen.getByTestId('guided-capture-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('guided-backup-verified-card')).toBeInTheDocument();
    });
    expect(screen.getByTestId('header-connected-pill')).toBeInTheDocument();
    expect(screen.getByTestId('header-bundle-pill')).toBeInTheDocument();

    // Toggle to Advanced View -> state is preserved
    fireEvent.click(screen.getByTestId('view-mode-advanced-btn'));
    expect(screen.getByTestId('view-mode-advanced-btn')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('capability-banner')).toBeInTheDocument();
    expect(screen.getByTestId('operation-console')).toBeInTheDocument();
    expect(screen.getByTestId('header-connected-pill')).toHaveTextContent('F133/T113 CarPlay Media Unit');
    expect(screen.getByTestId('header-bundle-pill')).toHaveTextContent('Backup: 7 partition(s)');

    // Check Stage 2 & Stage 4 in Advanced View already have constraints & verified backup
    fireEvent.click(screen.getByTestId('stage-tab-deploy'));
    expect(screen.getByTestId('backup-status-pill')).toHaveTextContent('Backup Verified');

    // Toggle back to Guided Mode -> state remains preserved
    fireEvent.click(screen.getByTestId('view-mode-guided-btn'));
    expect(screen.getByTestId('guided-stepper')).toBeInTheDocument();
    expect(screen.getByTestId('header-connected-pill')).toBeInTheDocument();
    expect(screen.getByTestId('header-bundle-pill')).toHaveTextContent('Backup: 7 area(s)');
    expect(screen.queryByTestId('operation-console')).not.toBeInTheDocument();
  });

  it('mounts directly in Advanced View when initialViewMode="advanced" is passed', () => {
    window.history.pushState({}, '', '/');

    render(<App initialViewMode="advanced" capabilityEnvironment={LINUX_CHROME_ENV} />);

    expect(screen.getByTestId('capability-banner')).toBeInTheDocument();
    expect(screen.getByTestId('operation-console')).toBeInTheDocument();
    expect(screen.getByTestId('view-mode-advanced-btn')).toHaveAttribute('aria-pressed', 'true');
  });
});
