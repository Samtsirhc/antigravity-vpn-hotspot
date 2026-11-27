export type SsidMode = "fixed" | "region";
export type HotspotBand = "Auto" | "2.4G" | "5G";
export type RoutingMode = "hotspot-split" | "global-lock";

export interface PluginSettings {
  ssidMode: SsidMode;
  fixedSsid: string;
  ssidPrefix: string;
  passphrase: string;
  band: HotspotBand;
  routingMode: RoutingMode;
  autoCloseConnectionsOnSwitch: boolean;
  autoRestoreOnStop: boolean;
  preferredNodeByRegion: Record<string, string>;
  deviceAliases: Record<string, string>;
}

export interface TrafficPoint {
  ts: number;
  up: number;
  down: number;
}

export interface NodeInfo {
  name: string;
  type: string;
  regionCode: string;
  delayMs: number | null;
  udp?: boolean;
  alive?: boolean;
}

export interface RegionGroup {
  code: string;
  nameZh: string;
  nameEn: string;
  flag: string;
  nodes: NodeInfo[];
  fastestNode: string | null;
  bestDelayMs: number | null;
  isActive: boolean;
}

export interface HotspotStatus {
  ok: boolean;
  state: string;
  isOn: boolean;
  clientCount: number;
  maxClientCount: number;
  ssid: string;
  passphrase: string;
  band: HotspotBand;
  error?: string;
}

export interface ConnectedDevice {
  ip: string;
  mac: string;
  alias: string;
  arpState: string;
  activeConnections: number;
  uploadBytes: number;
  downloadBytes: number;
  directLeaks: number;
  lastHosts: string[];
}

export interface SubscriptionQuota {
  profileName: string;
  uploadBytes: number;
  downloadBytes: number;
  totalBytes: number;
  usedBytes: number;
  remainingBytes: number;
  usedPercent: number;
  expireTimestamp: number | null;
  expireDate: string | null;
  daysRemaining: number | null;
}

export interface ExitIpInfo {
  ok: boolean;
  ip?: string;
  city?: string;
  region?: string;
  country?: string;
  org?: string;
  timezone?: string;
  rttMs?: number;
  isDatacenter?: boolean;
  probeVia?: string;
  error?: string;
}

export interface AuditCheckItem {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
  fixHint?: string;
}

export interface AuditReport {
  timestamp: string;
  score: number;
  grade: "A" | "B" | "C" | "D";
  expectedRegion: string | null;
  activeNode: string | null;
  routingMode: RoutingMode;
  exitInfo: ExitIpInfo;
  checks: AuditCheckItem[];
  directLeakCount: number;
  needsAdminRepair: boolean;
  recommendations: string[];
}

export interface MihomoConnectionItem {
  id: string;
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
  rulePayload: string;
  isHotspotClient: boolean;
  isDirectLeak: boolean;
  metadata: {
    network: string;
    type: string;
    sourceIP: string;
    sourcePort: string;
    destinationIP: string;
    destinationPort: string;
    host: string;
    process: string;
  };
}

export interface ConnectionsResponse {
  total: number;
  hotspotTotal: number;
  leakTotal: number;
  uploadTotal: number;
  downloadTotal: number;
  connections: MihomoConnectionItem[];
}

export interface DashboardPayload {
  timestamp: string;
  hotspot: HotspotStatus;
  clash: {
    online: boolean;
    version: string | null;
    controllerUrl: string;
    mode: string;
    allowLan: boolean;
    ipv6: boolean;
    tunEnabled: boolean;
    tunStack: string;
    hasHotspotGroup: boolean;
    activeGroup: string;
    activeNode: string | null;
    activeRegionCode: string | null;
    globalNode: string | null;
    primaryNode: string | null;
    error?: string;
  };
  regions: RegionGroup[];
  traffic: {
    currentUp: number;
    currentDown: number;
    sessionUp: number;
    sessionDown: number;
    sessionStartedAt: string | null;
    history: TrafficPoint[];
    totalConnections: number;
    hotspotConnections: number;
    directLeakCount: number;
  };
  devices: ConnectedDevice[];
  subscription: SubscriptionQuota | null;
  network: {
    mihomoUp: boolean;
    mihomoCategory: string;
    hotspotAdapterName: string | null;
    hotspotIp: string | null;
    hotspotIpv6Disabled: boolean | null;
    hotspotForwarding: string;
    icssvcStatus: string;
    sharedAccessStatus: string;
    firewallRulePresent: boolean;
    needsAdminRepair: boolean;
  };
  exitInfo: ExitIpInfo | null;
  lastAudit: AuditReport | null;
  settings: PluginSettings;
}
