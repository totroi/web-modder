import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BridgeTransport,
  detectBrowserCapabilities,
  type BridgeHealthResponse,
  type BrowserCapabilities,
  type CapabilityEnvironment
} from '@web-modder/core';
import { detectInitialEnvironmentFallback } from './fallbackMatrix';
import { formatBrowserLabel, formatOsLabel } from './plainLanguage';
import type {
  EnvironmentProbeState,
  EnvironmentRecommendation,
  GuidedQueryParams,
  ViewMode
} from './types';

export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8765';
export const BRIDGE_HEALTH_TIMEOUT_MS = 1500;

export function parseGuidedQueryParams(search?: string, hash?: string): GuidedQueryParams {
  const rawSearch =
    search !== undefined
      ? search
      : typeof window !== 'undefined'
        ? window.location.search
        : '';
  const rawHash =
    hash !== undefined
      ? hash
      : typeof window !== 'undefined'
        ? window.location.hash
        : '';

  let bridgeToken: string | undefined;
  if (rawHash) {
    try {
      const cleanHash = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
      const hashParams = new URLSearchParams(cleanHash);
      const tokenVal = hashParams.get('bridgeToken')?.trim() ?? '';
      if (tokenVal) {
        bridgeToken = tokenVal;
      }
    } catch {
      bridgeToken = undefined;
    }
  }

  if (!rawSearch) {
    return {
      demo: false,
      view: null,
      bridgeUrl: null,
      ...(bridgeToken ? { bridgeToken } : {}),
      autoProbeBridge: false,
      simInsecure: false
    };
  }

  try {
    const params = new URLSearchParams(rawSearch);
    const rawView = params.get('view')?.trim().toLowerCase();
    const view: ViewMode | null =
      rawView === 'advanced' ? 'advanced' : rawView === 'guided' ? 'guided' : null;
    const rawBridgeUrl = params.get('bridgeUrl')?.trim() ?? '';

    return {
      demo: params.get('demo') === '1',
      view,
      bridgeUrl: rawBridgeUrl ? rawBridgeUrl : null,
      ...(bridgeToken ? { bridgeToken } : {}),
      autoProbeBridge: params.get('autoProbeBridge') === '1',
      simInsecure: params.get('simInsecure') === '1'
    };
  } catch {
    return {
      demo: false,
      view: null,
      bridgeUrl: null,
      ...(bridgeToken ? { bridgeToken } : {}),
      autoProbeBridge: false,
      simInsecure: false
    };
  }
}

function buildTightenedEnvironment(
  baseEnv: CapabilityEnvironment | undefined,
  simInsecure: boolean
): CapabilityEnvironment | undefined {
  if (!simInsecure) {
    return baseEnv;
  }

  if (baseEnv) {
    return {
      ...baseEnv,
      isSecureContext: false
    };
  }

  const nav = (globalThis as { navigator?: Partial<Navigator> }).navigator;
  if (!nav) {
    return {
      userAgent: '',
      platform: '',
      maxTouchPoints: 0,
      isSecureContext: false,
      hasWebUsb: false,
      hasWebSerial: false,
      hasWebHid: false,
      hasBrave: false
    };
  }

  return {
    userAgent: nav.userAgent ?? '',
    platform: nav.platform ?? '',
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    isSecureContext: false,
    hasWebUsb: 'usb' in nav && Boolean((nav as { usb?: unknown }).usb),
    hasWebSerial: 'serial' in nav && Boolean((nav as { serial?: unknown }).serial),
    hasWebHid: 'hid' in nav && Boolean((nav as { hid?: unknown }).hid),
    hasBrave: 'brave' in nav && Boolean((nav as { brave?: unknown }).brave)
  };
}

function computeRecommendedAction(
  caps: BrowserCapabilities,
  bridgeReachable: boolean | null
): EnvironmentRecommendation {
  if (!caps.isSecureContext) {
    return 'fix-https';
  }
  if (caps.osBrand === 'ios') {
    return 'practice-mode';
  }
  if (bridgeReachable === true && (!caps.webUsbSupported || caps.osBrand === 'windows')) {
    return 'companion-bridge';
  }
  if (caps.webUsbSupported) {
    return 'direct-usb';
  }
  return 'companion-bridge';
}

export type BridgeProbeStatus = 'unchecked' | 'checking' | 'reachable' | 'unreachable';

export interface UseEnvironmentAutoDetectOptions {
  capabilityEnvironment?: CapabilityEnvironment;
  bridgeUrl?: string;
  autoProbeBridge?: boolean;
  querySearch?: string;
  fetchImpl?: typeof fetch;
  usbNavigator?: { getDevices?: () => Promise<unknown[]> };
}

export interface UseEnvironmentAutoDetectResult {
  queryParams: GuidedQueryParams;
  capabilities: BrowserCapabilities;
  probeState: EnvironmentProbeState;
  bridgeStatus: BridgeProbeStatus;
  bridgeStatusDetail?: string;
  isProbingBridge: boolean;
  probeBridgeNow: (overrideUrl?: string) => Promise<BridgeHealthResponse | null>;
  refreshPairedDevices: () => Promise<number>;
}

export function useEnvironmentAutoDetect(
  options: UseEnvironmentAutoDetectOptions = {}
): UseEnvironmentAutoDetectResult {
  const queryParams = useMemo(
    () => parseGuidedQueryParams(options.querySearch),
    [options.querySearch]
  );

  const capabilities = useMemo(() => {
    const effectiveEnv = buildTightenedEnvironment(
      options.capabilityEnvironment,
      queryParams.simInsecure
    );
    return detectBrowserCapabilities(effectiveEnv);
  }, [options.capabilityEnvironment, queryParams.simInsecure]);

  const effectiveBridgeUrl =
    queryParams.bridgeUrl ?? options.bridgeUrl ?? DEFAULT_BRIDGE_URL;

  const [pairedDeviceCount, setPairedDeviceCount] = useState<number>(0);
  const [bridgeStatus, setBridgeStatus] = useState<BridgeProbeStatus>('unchecked');
  const [bridgeStatusDetail, setBridgeStatusDetail] = useState<string | undefined>(undefined);
  const [bridgeReachable, setBridgeReachable] = useState<boolean | null>(null);
  const [bridgeVersion, setBridgeVersion] = useState<string | undefined>(undefined);
  const [bridgeAvailableTools, setBridgeAvailableTools] = useState<string[]>([]);

  const usbNavigatorRef = useRef(options.usbNavigator);
  usbNavigatorRef.current = options.usbNavigator;

  const fetchImplRef = useRef(options.fetchImpl);
  fetchImplRef.current = options.fetchImpl;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshPairedDevices = useCallback(async (): Promise<number> => {
    if (!capabilities.webUsbSupported || queryParams.demo) {
      if (mountedRef.current) {
        setPairedDeviceCount(0);
      }
      return 0;
    }

    const usbApi =
      usbNavigatorRef.current ??
      (typeof navigator !== 'undefined'
        ? (navigator as { usb?: { getDevices?: () => Promise<unknown[]> } }).usb
        : undefined);

    if (!usbApi || typeof usbApi.getDevices !== 'function') {
      if (mountedRef.current) {
        setPairedDeviceCount(0);
      }
      return 0;
    }

    try {
      const devices = await usbApi.getDevices();
      const count = Array.isArray(devices) ? devices.length : 0;
      if (mountedRef.current) {
        setPairedDeviceCount(count);
      }
      return count;
    } catch {
      if (mountedRef.current) {
        setPairedDeviceCount(0);
      }
      return 0;
    }
  }, [capabilities.webUsbSupported, queryParams.demo]);

  const probeBridgeNow = useCallback(
    async (overrideUrl?: string): Promise<BridgeHealthResponse | null> => {
      const targetUrl = (overrideUrl ?? effectiveBridgeUrl).trim() || DEFAULT_BRIDGE_URL;
      if (mountedRef.current) {
        setBridgeStatus('checking');
      }

      try {
        const health = await BridgeTransport.pingHealth(
          targetUrl,
          fetchImplRef.current,
          { timeoutMs: BRIDGE_HEALTH_TIMEOUT_MS }
        );
        if (mountedRef.current) {
          setBridgeReachable(true);
          setBridgeVersion(health.version);
          setBridgeAvailableTools(health.availableTools ?? []);
          setBridgeStatus('reachable');
          setBridgeStatusDetail(
            `Helper v${health.version} ready (${health.adapters.join(', ') || 'USB mode'})`
          );
        }
        return health;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (mountedRef.current) {
          setBridgeReachable(false);
          setBridgeVersion(undefined);
          setBridgeAvailableTools([]);
          setBridgeStatus('unreachable');
          setBridgeStatusDetail(message);
        }
        return null;
      }
    },
    [effectiveBridgeUrl]
  );

  // Paired WebUSB check on mount / capability change
  useEffect(() => {
    void refreshPairedDevices();
  }, [refreshPairedDevices]);

  // Mount-time Bridge probing gate:
  // Probes ONLY when explicitly requested via ?bridgeUrl=, ?autoProbeBridge=1, or options.autoProbeBridge
  // AND the device is non-mobile and not in ?demo=1 mode.
  const shouldProbeBridgeOnMount =
    !queryParams.demo &&
    !capabilities.isMobile &&
    (Boolean(queryParams.bridgeUrl) ||
      queryParams.autoProbeBridge ||
      Boolean(options.autoProbeBridge));

  useEffect(() => {
    if (!shouldProbeBridgeOnMount) {
      return;
    }
    void probeBridgeNow(effectiveBridgeUrl);
  }, [effectiveBridgeUrl, probeBridgeNow, shouldProbeBridgeOnMount]);

  const probeState: EnvironmentProbeState = useMemo(() => {
    const initialFallbackScenario = detectInitialEnvironmentFallback(capabilities) ?? undefined;
    return {
      capabilities,
      osBrand: capabilities.osBrand,
      browserBrand: capabilities.browserBrand,
      browserLabel: formatBrowserLabel(capabilities.browserBrand),
      osLabel: formatOsLabel(capabilities.osBrand),
      pairedDeviceCount,
      bridgeReachable,
      bridgeVersion,
      bridgeAvailableTools,
      recommendedAction: computeRecommendedAction(capabilities, bridgeReachable),
      initialFallbackScenario
    };
  }, [bridgeAvailableTools, bridgeReachable, bridgeVersion, capabilities, pairedDeviceCount]);

  return {
    queryParams,
    capabilities,
    probeState,
    bridgeStatus,
    bridgeStatusDetail,
    isProbingBridge: bridgeStatus === 'checking',
    probeBridgeNow,
    refreshPairedDevices
  };
}
