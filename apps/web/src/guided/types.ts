import type {
  ArtifactKind,
  ArtifactSafetyClass,
  BrowserBrand,
  BrowserCapabilities,
  ChipsetMatch,
  DiscoveredDevice,
  FailureScenarioId,
  OsBrand,
  PartitionConstraint
} from '@web-modder/core';

export type ViewMode = 'guided' | 'advanced';

export type GuidedStepId = 'connect' | 'capture' | 'mod' | 'export' | 'deploy';

export type FallbackScenarioId =
  | FailureScenarioId
  | 'insecure-context'
  | 'ios-unsupported'
  | 'unsupported-browser'
  | 'bridge-unreachable'
  | 'no-device-found'
  | 'no-readable-partitions';

export type FallbackSeverity = 'info' | 'warning' | 'error' | 'action';

export type FallbackActionKind =
  | 'retry-scan'
  | 'scan-all-usb'
  | 'retry-operation'
  | 'switch-to-bridge'
  | 'switch-to-offline'
  | 'check-bridge'
  | 'download-helper'
  | 'try-practice-mode'
  | 'copy-command'
  | 'copy-link'
  | 'focus-bridge-token'
  | 'open-advanced-view'
  | 'restore-backup'
  | 'export-report'
  | 'dismiss';

export interface FallbackAction {
  id: string;
  kind: FallbackActionKind;
  label: string;
  primary?: boolean;
  copyText?: string;
}

export interface TailoredInstructionCard {
  scenarioId: FallbackScenarioId;
  severity: FallbackSeverity;
  title: string;
  summary: string;
  steps: string[];
  commandSnippet?: string;
  secondaryTip?: string;
  actions: FallbackAction[];
}

export interface PlainSafetyCheck {
  id: string;
  passed: boolean;
  severity: 'error' | 'warning' | 'info';
  label: string;
  explanation: string;
  fixAction?: string;
}

export type PreparedModSource = 'guided-builder' | 'uploaded-file' | 'backup-restore' | 'none';

export interface PreparedModState {
  partitionName: string;
  source: PreparedModSource;
  fileName: string;
  payload: Uint8Array | null;
  sha256: string;
  modType?: 'zip-repack' | 'config-update' | 'simulated-pattern';
  summary?: string;
  error?: string;
}

export type EnvironmentRecommendation =
  | 'direct-usb'
  | 'companion-bridge'
  | 'practice-mode'
  | 'fix-https';

export interface EnvironmentProbeState {
  capabilities: BrowserCapabilities;
  osBrand: OsBrand;
  browserBrand: BrowserBrand;
  browserLabel: string;
  osLabel: string;
  pairedDeviceCount: number;
  bridgeReachable: boolean | null;
  bridgeVersion?: string;
  bridgeAvailableTools: string[];
  recommendedAction: EnvironmentRecommendation;
  initialFallbackScenario?: FallbackScenarioId;
}

export interface FriendlySafetyBadge {
  safetyClass: ArtifactSafetyClass;
  label: string;
  tone: 'ok' | 'warn' | 'muted';
  description: string;
}

export interface FriendlyDeviceSpecs {
  deviceTitle: string;
  deviceTypeLabel: string;
  screenSize: string;
  storageSpace: string;
  memorySize: string;
  safetyStatus: string;
  bootloaderStatus: string;
}

export interface FriendlyPartitionSummary {
  name: string;
  friendlyName: string;
  kind: ArtifactKind;
  safetyClass: ArtifactSafetyClass;
  safetyBadge: FriendlySafetyBadge;
  readable: boolean;
  writable: boolean;
  maxBytes: number;
}

export interface PartitionGroup {
  id: 'customizable' | 'read-only' | 'protected';
  title: string;
  description: string;
  partitions: PartitionConstraint[];
}

export interface FriendlyDeviceSummary {
  deviceId: string;
  title: string;
  categoryLabel: string;
  description: string;
  supportTone: 'ok' | 'info' | 'warn';
  supportLabel: string;
  isPracticeDevice: boolean;
  isHostPeripheral: boolean;
  chipset: ChipsetMatch;
}

export interface GuidedDeviceBuckets {
  targetDevices: DiscoveredDevice[];
  otherUsbItems: DiscoveredDevice[];
  summaries: Record<string, FriendlyDeviceSummary>;
}

export interface GuidedQueryParams {
  demo: boolean;
  view: ViewMode | null;
  bridgeUrl: string | null;
  bridgeToken?: string;
  autoProbeBridge: boolean;
  simInsecure: boolean;
}
