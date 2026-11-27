import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readClashLocalConfig, readSubscriptionQuota } from "./clash-config.js";
import { HotspotBridge } from "./hotspot-bridge.js";
import { evaluateAuditReport, probeExitIp } from "./leak-auditor.js";
import { MihomoClient, TrafficStreamMonitor } from "./mihomo-client.js";
import {
  buildRegionGroups,
  classifyNodeRegion,
  computeHotspotSsid,
  getRegionMeta,
  resolveRegionCode,
} from "./regions.js";
import { StateStore } from "./store.js";
import type {
  AuditReport,
  ConnectedDevice,
  DashboardPayload,
  ExitIpInfo,
  HotspotBand,
  HotspotStatus,
  MihomoConnectionItem,
  NodeInfo,
  RoutingMode,
  SsidMode,
} from "./types.js";

const APP_URI = "ui://vpn-hotspot/app.html";

function parseCliArgs(argv: string[]): { dataDir: string; pluginRoot: string } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let pluginRoot = process.env.VPN_HOTSPOT_PLUGIN_ROOT || path.resolve(here, "..", "..");
  let dataDir = path.join(pluginRoot, ".data");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--plugin-root" && argv[i + 1]) {
      pluginRoot = argv[++i];
    } else if (arg.startsWith("--plugin-root=")) {
      pluginRoot = arg.slice("--plugin-root=".length);
    }
  }

  return { dataDir: path.resolve(dataDir), pluginRoot: path.resolve(pluginRoot) };
}

const { dataDir, pluginRoot } = parseCliArgs(process.argv.slice(2));
const store = new StateStore(dataDir);
const bridge = new HotspotBridge(pluginRoot, dataDir);

let localCfg = readClashLocalConfig();
const mihomo = new MihomoClient(localCfg.controllerUrl, localCfg.secret);

let cachedHotspotOn = false;
let lastClashOnline: boolean | null = null;
let lastExitInfo: ExitIpInfo | null = null;
let lastAuditReport: AuditReport | null = null;
const delayCache = new Map<string, number | null>();

const trafficMonitor = new TrafficStreamMonitor(
  () => {
    const c = readClashLocalConfig();
    return { baseUrl: c.controllerUrl, secret: c.secret };
  },
  (up, down) => {
    if (cachedHotspotOn) {
      store.addSessionTraffic(up, down);
    }
  }
);
trafficMonitor.start();

function refreshLocalConfig(): void {
  localCfg = readClashLocalConfig();
  mihomo.updateEndpoint(localCfg.controllerUrl, localCfg.secret);
}

function getProbeProxy(routingMode: RoutingMode, hasHotspotGroup: boolean): { url: string; label: string } {
  if (routingMode === "hotspot-split" && hasHotspotGroup) {
    return {
      url: `http://127.0.0.1:${localCfg.probeProxyPort}`,
      label: `Hotspot 独立探测口 (127.0.0.1:${localCfg.probeProxyPort})`,
    };
  }
  return {
    url: `http://127.0.0.1:${localCfg.mixedPort}`,
    label: `Clash 混合代理口 (127.0.0.1:${localCfg.mixedPort})`,
  };
}

function mergeDelayCache(nodes: NodeInfo[]): NodeInfo[] {
  return nodes.map((n) => {
    if (n.delayMs !== null && n.delayMs > 0) {
      delayCache.set(n.name, n.delayMs);
      return n;
    }
    if (delayCache.has(n.name)) {
      return { ...n, delayMs: delayCache.get(n.name) ?? null };
    }
    return n;
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function collectDashboard(options?: {
  refreshExitIp?: boolean;
  forceInspect?: boolean;
  hotspotOverride?: HotspotStatus;
}): Promise<DashboardPayload> {
  refreshLocalConfig();
  const settings = store.getSettings();

  const [netInspect, versionRes, configsRes, proxiesRes, connsRes] = await Promise.all([
    bridge.inspectNetwork({ force: Boolean(options?.forceInspect) }),
    mihomo.getVersion().catch(() => null),
    mihomo.getConfigs().catch(() => null),
    mihomo.getProxies().catch(() => null),
    mihomo.getConnections().catch(() => null),
  ]);

  let hotspot: HotspotStatus;
  if (options?.hotspotOverride) {
    hotspot = options.hotspotOverride;
  } else if (netInspect.tethering) {
    hotspot = {
      ok: true,
      state: netInspect.tethering.state,
      isOn: netInspect.tethering.isOn,
      clientCount: netInspect.tethering.clientCount,
      maxClientCount: netInspect.tethering.maxClientCount,
      ssid: netInspect.tethering.ssid,
      passphrase: netInspect.tethering.passphrase,
      band: netInspect.tethering.band,
    };
  } else {
    hotspot = await bridge.getStatus();
  }

  cachedHotspotOn = hotspot.isOn;
  if (hotspot.isOn && !store.getState().session.startedAt) {
    store.startSession(null, null);
  }

  const clashOnline = Boolean(versionRes && configsRes);
  const clashRecovered = clashOnline && lastClashOnline === false;
  lastClashOnline = clashOnline;

  if (clashRecovered) {
    trafficMonitor.reconnectNow();
    if (lastAuditReport?.checks.some((c) => c.id === "clash-api" && c.status === "fail")) {
      lastAuditReport = null;
    }
  }
  let hasHotspotGroup = false;
  let activeGroup = "GLOBAL";
  let activeNode: string | null = null;
  let globalNode: string | null = null;
  let primaryNode: string | null = null;
  let nodes: NodeInfo[] = [];

  if (proxiesRes) {
    const extracted = mihomo.extractSelectableNodes(proxiesRes);
    hasHotspotGroup = extracted.hasHotspotGroup;
    globalNode = extracted.globalNow;
    primaryNode = extracted.primaryNow;
    nodes = mergeDelayCache(extracted.nodes);

    if (settings.routingMode === "hotspot-split" && hasHotspotGroup) {
      activeGroup = "Hotspot";
      activeNode = extracted.hotspotNow;
    } else if (configsRes?.mode === "global") {
      activeGroup = "GLOBAL";
      activeNode = extracted.globalNow;
    } else {
      activeGroup = hasHotspotGroup ? "Hotspot" : "GLOBAL";
      activeNode = hasHotspotGroup ? extracted.hotspotNow : extracted.globalNow;
    }
  } else {
    // Offline fallback from clash-verge.yaml
    nodes = localCfg.fallbackProxyNames
      .filter((name) => !/(剩余流量|套餐到期|过期时间)/i.test(name))
      .map((name) => ({
        name,
        type: "unknown",
        regionCode: classifyNodeRegion(name).code,
        delayMs: delayCache.get(name) ?? null,
      }));
  }

  const activeRegionCode = activeNode ? classifyNodeRegion(activeNode).code : null;
  const regions = buildRegionGroups(nodes, activeNode);

  const shouldProbeExitIp = Boolean(
    clashOnline && (options?.refreshExitIp || (clashRecovered && (!lastExitInfo || !lastExitInfo.ok)))
  );
  if (shouldProbeExitIp) {
    const probe = getProbeProxy(settings.routingMode, hasHotspotGroup);
    lastExitInfo = await probeExitIp(probe.url, probe.label);
  }

  const allConnections: MihomoConnectionItem[] = connsRes?.connections ?? [];
  const hotspotConnections = allConnections.filter((c) => c.isHotspotClient);
  const directLeakCount = hotspotConnections.filter((c) => c.isDirectLeak).length;

  // Aggregate connected devices from ARP + Mihomo connections
  const deviceMap = new Map<string, ConnectedDevice>();
  for (const arp of netInspect.clients) {
    deviceMap.set(arp.ip, {
      ip: arp.ip,
      mac: arp.mac,
      alias: settings.deviceAliases[arp.mac] || "",
      arpState: arp.state,
      activeConnections: 0,
      uploadBytes: 0,
      downloadBytes: 0,
      directLeaks: 0,
      lastHosts: [],
    });
  }
  for (const conn of hotspotConnections) {
    const ip = conn.metadata.sourceIP;
    let dev = deviceMap.get(ip);
    if (!dev) {
      dev = {
        ip,
        mac: "-",
        alias: "",
        arpState: "Active",
        activeConnections: 0,
        uploadBytes: 0,
        downloadBytes: 0,
        directLeaks: 0,
        lastHosts: [],
      };
      deviceMap.set(ip, dev);
    }
    dev.activeConnections += 1;
    dev.uploadBytes += conn.upload;
    dev.downloadBytes += conn.download;
    if (conn.isDirectLeak) dev.directLeaks += 1;
    const hostLabel = conn.metadata.host || conn.metadata.destinationIP;
    if (hostLabel && !dev.lastHosts.includes(hostLabel) && dev.lastHosts.length < 4) {
      dev.lastHosts.push(hostLabel);
    }
  }

  const trafficSnap = trafficMonitor.getSnapshot();
  const session = store.getState().session;
  const subscription = readSubscriptionQuota();

  const sharedStatus = netInspect.services.SharedAccess?.status ?? "Unknown";
  const icsStatus = netInspect.services.icssvc?.status ?? "Unknown";
  const hotspotIpv6Disabled =
    netInspect.hotspotAdapter?.ipv6Enabled === undefined || netInspect.hotspotAdapter?.ipv6Enabled === null
      ? null
      : !netInspect.hotspotAdapter.ipv6Enabled;
  const hotspotForwarding = netInspect.hotspotAdapter?.forwarding ?? "Unknown";
  const mihomoCategory = netInspect.mihomoAdapter?.networkCategory ?? "Unknown";

  const mihomoTrusted = mihomoCategory === "Private" || mihomoCategory === "DomainAuthenticated";

  const needsAdminRepair =
    hotspot.isOn &&
    (hotspotIpv6Disabled === false ||
      sharedStatus !== "Running" ||
      icsStatus !== "Running" ||
      !mihomoTrusted ||
      (settings.routingMode === "hotspot-split" && hotspotForwarding !== "Enabled"));

  return {
    timestamp: new Date().toISOString(),
    hotspot,
    clash: {
      online: clashOnline,
      version: versionRes?.version ?? null,
      controllerUrl: localCfg.controllerUrl,
      mode: configsRes?.mode ?? "unknown",
      allowLan: Boolean(configsRes?.["allow-lan"]),
      ipv6: Boolean(configsRes?.ipv6),
      tunEnabled: Boolean(configsRes?.tun?.enable),
      tunStack: String(configsRes?.tun?.stack ?? localCfg.tunConfig?.stack ?? "unknown"),
      hasHotspotGroup,
      activeGroup,
      activeNode,
      activeRegionCode,
      globalNode,
      primaryNode,
      error: clashOnline ? undefined : "无法连接 Clash Verge 外部控制接口，请确认已开启外部控制",
    },
    regions,
    traffic: {
      currentUp: trafficSnap.currentUp,
      currentDown: trafficSnap.currentDown,
      sessionUp: session.uploadBytes,
      sessionDown: session.downloadBytes,
      sessionStartedAt: session.startedAt,
      history: trafficSnap.history,
      totalConnections: allConnections.length,
      hotspotConnections: hotspotConnections.length,
      directLeakCount,
    },
    devices: Array.from(deviceMap.values()),
    subscription,
    network: {
      mihomoUp: netInspect.mihomoAdapter?.status === "Up",
      mihomoCategory,
      hotspotAdapterName: netInspect.hotspotAdapter?.name ?? null,
      hotspotIp: netInspect.hotspotAdapter?.ipAddress ?? null,
      hotspotIpv6Disabled,
      hotspotForwarding,
      icssvcStatus: icsStatus,
      sharedAccessStatus: sharedStatus,
      firewallRulePresent: netInspect.firewall.hotspotRulePresent,
      needsAdminRepair,
    },
    exitInfo: lastExitInfo,
    lastAudit: lastAuditReport,
    settings,
  };
}

async function resolveTargetNode(params: {
  region?: string;
  node?: string;
  autoFastest?: boolean;
}): Promise<{
  nodeName: string;
  regionCode: string;
  hasHotspotGroup: boolean;
  testedDelays?: Record<string, number | null>;
}> {
  const proxies = await mihomo.getProxies();
  const { hasHotspotGroup, nodes, hotspotNow, globalNow } = mihomo.extractSelectableNodes(proxies);
  const merged = mergeDelayCache(nodes);
  const settings = store.getSettings();

  // 1. Exact node match
  if (params.node) {
    const exact =
      merged.find((n) => n.name === params.node) ??
      merged.find((n) => n.name.toLowerCase().includes(params.node!.toLowerCase()));
    if (!exact) {
      throw new Error(`未找到匹配节点: ${params.node}`);
    }
    return {
      nodeName: exact.name,
      regionCode: classifyNodeRegion(exact.name).code,
      hasHotspotGroup,
    };
  }

  // 2. Region match
  if (params.region) {
    const regionCode = resolveRegionCode(params.region);
    if (!regionCode) {
      throw new Error(`无法识别地区: ${params.region}（支持 美国/US、日本/JP、新加坡/SG、香港/HK、台湾/TW、韩国/KR、英国/GB、法国/FR、土耳其/TR 等）`);
    }
    const candidates = merged.filter((n) => n.regionCode === regionCode);
    if (candidates.length === 0) {
      throw new Error(`当前订阅中没有 ${params.region} 地区的可用节点`);
    }

    if (params.autoFastest) {
      const delays = await mihomo.testNodesDelayBatch(candidates.map((c) => c.name));
      for (const [k, v] of Object.entries(delays)) {
        delayCache.set(k, v);
      }
      const alive = candidates
        .map((c) => ({ name: c.name, delay: delays[c.name] ?? null }))
        .filter((x) => x.delay !== null && x.delay > 0)
        .sort((a, b) => (a.delay ?? 99999) - (b.delay ?? 99999));

      const chosen = alive[0]?.name ?? candidates[0].name;
      return {
        nodeName: chosen,
        regionCode,
        hasHotspotGroup,
        testedDelays: delays,
      };
    }

    const preferred = settings.preferredNodeByRegion[regionCode];
    if (preferred && candidates.some((c) => c.name === preferred)) {
      return { nodeName: preferred, regionCode, hasHotspotGroup };
    }
    const fastestCached = candidates
      .filter((c) => c.delayMs !== null && c.delayMs > 0)
      .sort((a, b) => (a.delayMs ?? 99999) - (b.delayMs ?? 99999))[0];
    return {
      nodeName: fastestCached?.name ?? candidates[0].name,
      regionCode,
      hasHotspotGroup,
    };
  }

  // 3. Fallback to currently active node
  const current = hotspotNow || globalNow || merged[0]?.name;
  if (!current) {
    throw new Error("未找到任何可用代理节点");
  }
  return {
    nodeName: current,
    regionCode: classifyNodeRegion(current).code,
    hasHotspotGroup,
  };
}

async function applyVpnRouting(params: {
  nodeName: string;
  regionCode: string;
  routingMode: RoutingMode;
  hasHotspotGroup: boolean;
  closeOldConnections: boolean;
  captureSnapshotIfMissing: boolean;
}): Promise<void> {
  const currentCfg = await mihomo.getConfigs();
  const proxies = await mihomo.getProxies();
  const extracted = mihomo.extractSelectableNodes(proxies);

  if (params.captureSnapshotIfMissing && !store.getSnapshot()) {
    store.setSnapshot({
      mode: currentCfg.mode,
      globalNode: extracted.globalNow ?? undefined,
      hotspotNode: extracted.hotspotNow ?? undefined,
      capturedAt: new Date().toISOString(),
    });
  }

  // Ensure allow-lan is enabled
  if (!currentCfg["allow-lan"]) {
    await mihomo.patchConfigs({ "allow-lan": true });
  }

  // Always align Hotspot group (so #Hotspot DNS & split routing stay synced!)
  if (params.hasHotspotGroup) {
    await mihomo.selectProxy("Hotspot", params.nodeName);
  }

  if (params.routingMode === "global-lock" || !params.hasHotspotGroup) {
    if (currentCfg.mode !== "global") {
      await mihomo.patchConfigs({ mode: "global" });
    }
    await mihomo.selectProxy("GLOBAL", params.nodeName);
  } else {
    // hotspot-split: keep PC in rule mode!
    if (currentCfg.mode !== "rule") {
      await mihomo.patchConfigs({ mode: "rule" });
    }
  }

  store.setPreferredNode(params.regionCode, params.nodeName);
  store.updateSessionTarget(params.regionCode, params.nodeName);

  if (params.closeOldConnections) {
    await mihomo.closeAllConnections().catch(() => undefined);
  }
}

function summarizeDashboardText(dash: DashboardPayload, headline?: string): string {
  const lines: string[] = [];
  if (headline) lines.push(headline);
  const regionMeta = getRegionMeta(dash.clash.activeRegionCode);
  const regionLabel = regionMeta ? `${regionMeta.flag} ${regionMeta.nameZh}` : dash.clash.activeRegionCode ?? "未知";
  lines.push(
    `热点状态: ${dash.hotspot.isOn ? "已开启" : "已关闭"} | SSID: ${dash.hotspot.ssid || "-"} | 密码: ${dash.hotspot.passphrase || "-"} | 频段: ${dash.hotspot.band} | 已连接设备: ${dash.hotspot.clientCount}`
  );
  lines.push(
    `VPN 出口: ${regionLabel} · ${dash.clash.activeNode ?? "未选择"} | 分流模式: ${dash.settings.routingMode === "hotspot-split" ? "独立热点分流 (电脑保持 Rule)" : "全局托管模式 (Global)"} | Clash: ${dash.clash.online ? `在线 (${dash.clash.version}, TUN=${dash.clash.tunEnabled ? dash.clash.tunStack : "关"})` : "离线"}`
  );
  if (dash.exitInfo?.ok) {
    lines.push(
      `实测出口 IP: ${dash.exitInfo.ip} (${dash.exitInfo.country} ${dash.exitInfo.city ?? ""} · ${dash.exitInfo.org ?? ""})`
    );
  }
  lines.push(
    `实时速率: ↑ ${formatBytes(dash.traffic.currentUp)}/s  ↓ ${formatBytes(dash.traffic.currentDown)}/s | 本次会话: ↑ ${formatBytes(dash.traffic.sessionUp)} ↓ ${formatBytes(dash.traffic.sessionDown)} | 热点直连泄露: ${dash.traffic.directLeakCount}`
  );
  if (dash.network.needsAdminRepair) {
    lines.push("提示: 检测到热点网络配置需优化（如 IPv6 未禁用或转发未开启），可在面板中点击「一键管理员修复」。");
  }
  return lines.join("\n");
}

function readUiHtml(): string {
  const override = process.env.VPN_HOTSPOT_UI_HTML;
  const candidates = [
    override,
    path.join(pluginRoot, "ui", "dist", "index.html"),
    path.join(pluginRoot, "ui", "dist", "app.html"),
  ].filter(Boolean) as string[];

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, "utf8");
    }
  }
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><title>VPN 热点控制台</title></head>
<body style="font-family:system-ui,sans-serif;padding:24px;color:#333;">
  <h2>VPN 热点控制台 UI 尚未构建</h2>
  <p>请在插件 ui 目录执行 <code>npm run build</code>。</p>
</body>
</html>`;
}

// === Build MCP Server ===
const server = new McpServer(
  {
    name: "vpn-hotspot-control",
    version: "1.0.1",
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
  }
);

server.registerResource(
  "vpn-hotspot-app",
  APP_URI,
  {
    title: "VPN 热点控制台",
    description: "Windows VPN 移动热点快捷控制与全方位监控仪表盘",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: readUiHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  })
);

const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "VPN 热点控制台" },
      { type: "global", title: "VPN 热点" },
    ],
  },
};

const INLINE_META = {
  ui: { resourceUri: APP_URI },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

// 1. Entrypoint: open_hotspot_console
server.registerTool(
  "open_hotspot_console",
  {
    title: "VPN 热点控制台",
    description: "打开 VPN 热点控制与监控面板，展示当前热点状态、美/日/新等地区节点、实时流量波形、接入设备与防泄露状态。",
    inputSchema: {
      refreshExitIp: z.boolean().optional().describe("是否顺带探测当前出口公网 IP（默认 true）"),
    },
    _meta: PANE_META,
  },
  async (args) => {
    const shouldProbe = args?.refreshExitIp ?? !lastExitInfo;
    const dash = await collectDashboard({ refreshExitIp: shouldProbe, forceInspect: true });
    return {
      content: [{ type: "text", text: summarizeDashboardText(dash, "VPN 热点控制台已就绪：") }],
      structuredContent: dash as unknown as Record<string, unknown>,
    };
  }
);

// 2. start_hotspot
server.registerTool(
  "start_hotspot",
  {
    title: "启动 VPN 热点",
    description: "一键启动 Windows 移动热点并绑定至指定国家/地区（如 美国/US、日本/JP、新加坡/SG）或指定节点。",
    inputSchema: {
      region: z.string().optional().describe("目标国家或地区，例如 US/美国、JP/日本、SG/新加坡、HK/香港"),
      node: z.string().optional().describe("指定具体节点名称（优先级高于 region）"),
      autoFastest: z.boolean().optional().describe("是否自动测速并选择该地区延迟最低的节点"),
      routingMode: z.enum(["hotspot-split", "global-lock"]).optional().describe("分流模式：hotspot-split(独立热点分流) 或 global-lock(全局托管)"),
      ssid: z.string().optional().describe("手动指定热点名称（省略则按预设规则生成）"),
      passphrase: z.string().optional().describe("热点密码（至少 8 位，省略则沿用已保存密码）"),
      band: z.enum(["Auto", "2.4G", "5G"]).optional().describe("热点频段（默认 Auto 兼容性最佳）"),
      renameSsid: z.boolean().optional().describe("是否按地区命名 SSID（例如 VPN-Hotspot-美国）"),
    },
    _meta: INLINE_META,
  },
  async (args) => {
    refreshLocalConfig();
    const settings = store.getSettings();
    const routingMode: RoutingMode = args.routingMode ?? settings.routingMode;
    if (args.routingMode && args.routingMode !== settings.routingMode) {
      store.updateSettings({ routingMode: args.routingMode });
    }

    const target = await resolveTargetNode({
      region: args.region,
      node: args.node,
      autoFastest: args.autoFastest,
    });

    await applyVpnRouting({
      nodeName: target.nodeName,
      regionCode: target.regionCode,
      routingMode,
      hasHotspotGroup: target.hasHotspotGroup,
      closeOldConnections: settings.autoCloseConnectionsOnSwitch,
      captureSnapshotIfMissing: true,
    });

    const effectiveSsidMode: SsidMode =
      args.renameSsid === true ? "region" : args.renameSsid === false ? "fixed" : settings.ssidMode;
    const ssid =
      args.ssid?.trim() ||
      computeHotspotSsid(effectiveSsidMode, settings.fixedSsid, settings.ssidPrefix, target.regionCode);
    const passphrase = args.passphrase?.trim() || settings.passphrase;
    const band: HotspotBand = args.band ?? settings.band;

    if (args.passphrase?.trim() && args.passphrase.trim().length >= 8) {
      store.updateSettings({ passphrase: args.passphrase.trim() });
    }
    if (args.band) {
      store.updateSettings({ band: args.band });
    }

    const hotspotRes = await bridge.start({ ssid, passphrase, band });
    if (!hotspotRes.ok) {
      throw new Error(`启动热点失败: ${hotspotRes.error || hotspotRes.operationError || hotspotRes.operationStatus}`);
    }

    cachedHotspotOn = true;
    store.startSession(target.regionCode, target.nodeName);

    const dash = await collectDashboard({ refreshExitIp: true, hotspotOverride: hotspotRes });
    const meta = getRegionMeta(target.regionCode);
    return {
      content: [
        {
          type: "text",
          text: summarizeDashboardText(
            dash,
            `已启动 VPN 热点（${meta ? `${meta.flag} ${meta.nameZh}` : target.regionCode} · ${target.nodeName}）：`
          ),
        },
      ],
      structuredContent: dash as unknown as Record<string, unknown>,
    };
  }
);

// 3. stop_hotspot
server.registerTool(
  "stop_hotspot",
  {
    title: "关闭 VPN 热点",
    description: "停止 Windows 移动热点；若此前启用了全局托管模式且开启了自动还原，则自动恢复电脑原有的 Clash 模式与节点。",
    inputSchema: {
      restoreClash: z.boolean().optional().describe("关闭后是否自动恢复热点启动前的 Clash 模式/节点（默认跟随设置）"),
    },
    _meta: INLINE_META,
  },
  async (args) => {
    refreshLocalConfig();
    const settings = store.getSettings();
    const hotspotRes = await bridge.stop();
    cachedHotspotOn = false;

    const shouldRestore = args.restoreClash ?? settings.autoRestoreOnStop;
    const snap = store.getSnapshot();
    let restoreMsg = "";

    if (shouldRestore && snap) {
      try {
        if (snap.mode) {
          await mihomo.patchConfigs({ mode: snap.mode });
        }
        if (snap.globalNode) {
          await mihomo.selectProxy("GLOBAL", snap.globalNode);
        }
        restoreMsg = `（已自动还原电脑代理模式为 ${snap.mode}${snap.globalNode ? ` · GLOBAL=${snap.globalNode}` : ""}）`;
      } catch {
        restoreMsg = "（Clash 自动还原跳过）";
      }
      store.setSnapshot(null);
    }

    store.resetSession();
    const dash = await collectDashboard({ refreshExitIp: false, hotspotOverride: hotspotRes });
    return {
      content: [{ type: "text", text: summarizeDashboardText(dash, `已关闭移动热点${restoreMsg}：`) }],
      structuredContent: dash as unknown as Record<string, unknown>,
    };
  }
);

// 4. switch_vpn_region
server.registerTool(
  "switch_vpn_region",
  {
    title: "切换热点 VPN 地区 / 节点",
    description: "快速将热点出口切换到美国、日本、新加坡、香港等地区或指定节点；支持热切换（不中断 Wi-Fi）与一键清理旧连接。",
    inputSchema: {
      region: z.string().optional().describe("目标地区，例如 US/美国、JP/日本、SG/新加坡、HK/香港"),
      node: z.string().optional().describe("指定具体节点名称"),
      autoFastest: z.boolean().optional().describe("是否先测速并自动切换到该地区延迟最低的节点"),
      closeOldConnections: z.boolean().optional().describe("切换后是否断开旧连接让手机立即使用新 IP（默认跟随设置）"),
      renameSsid: z.boolean().optional().describe("是否同步修改热点 SSID 为地区名（默认跟随当前 SSID 模式）"),
    },
    _meta: INLINE_META,
  },
  async (args) => {
    refreshLocalConfig();
    const settings = store.getSettings();
    const target = await resolveTargetNode({
      region: args.region,
      node: args.node,
      autoFastest: args.autoFastest,
    });

    await applyVpnRouting({
      nodeName: target.nodeName,
      regionCode: target.regionCode,
      routingMode: settings.routingMode,
      hasHotspotGroup: target.hasHotspotGroup,
      closeOldConnections: args.closeOldConnections ?? settings.autoCloseConnectionsOnSwitch,
      captureSnapshotIfMissing: false,
    });

    const shouldRename = args.renameSsid ?? settings.ssidMode === "region";
    let hotspotOverride: HotspotStatus | undefined;
    if (shouldRename) {
      const nextSsid = computeHotspotSsid("region", settings.fixedSsid, settings.ssidPrefix, target.regionCode);
      const cur = await bridge.getStatus();
      if (cur.ssid !== nextSsid) {
        hotspotOverride = await bridge.configure({ ssid: nextSsid });
      }
    }

    const dash = await collectDashboard({ refreshExitIp: true, hotspotOverride });
    const meta = getRegionMeta(target.regionCode);
    return {
      content: [
        {
          type: "text",
          text: summarizeDashboardText(
            dash,
            `已切换热点出口至 ${meta ? `${meta.flag} ${meta.nameZh}` : target.regionCode} · ${target.nodeName}：`
          ),
        },
      ],
      structuredContent: dash as unknown as Record<string, unknown>,
    };
  }
);

// 5. test_region_latency
server.registerTool(
  "test_region_latency",
  {
    title: "测试地区节点延迟",
    description: "并发测试指定地区（如美国/日本/新加坡）或全部常用地区的节点延迟，并可选自动切换到最快节点。",
    inputSchema: {
      region: z.string().optional().describe("指定要测速的地区代码或中文名（省略则测试美/日/新/港等全部节点）"),
      selectFastest: z.boolean().optional().describe("测速后是否自动切换到该地区延迟最低的节点"),
    },
    _meta: INLINE_META,
  },
  async (args) => {
    refreshLocalConfig();
    const proxies = await mihomo.getProxies();
    const extracted = mihomo.extractSelectableNodes(proxies);

    let targetNodes = extracted.nodes;
    let resolvedRegion: string | null = null;
    if (args.region) {
      resolvedRegion = resolveRegionCode(args.region);
      if (!resolvedRegion) {
        throw new Error(`无法识别地区: ${args.region}`);
      }
      targetNodes = extracted.nodes.filter((n) => n.regionCode === resolvedRegion);
    }

    const delays = await mihomo.testNodesDelayBatch(targetNodes.map((n) => n.name), 8, 3200);
    for (const [name, ms] of Object.entries(delays)) {
      delayCache.set(name, ms);
    }

    const ranked = Object.entries(delays)
      .filter(([, ms]) => ms !== null && ms > 0)
      .sort((a, b) => (a[1] ?? 99999) - (b[1] ?? 99999));

    let switchedTo: string | null = null;
    if (args.selectFastest && ranked.length > 0) {
      switchedTo = ranked[0][0];
      const regCode = classifyNodeRegion(switchedTo).code;
      const settings = store.getSettings();
      await applyVpnRouting({
        nodeName: switchedTo,
        regionCode: regCode,
        routingMode: settings.routingMode,
        hasHotspotGroup: extracted.hasHotspotGroup,
        closeOldConnections: settings.autoCloseConnectionsOnSwitch,
        captureSnapshotIfMissing: false,
      });
    }

    const dash = await collectDashboard({ refreshExitIp: Boolean(switchedTo) });
    const topPreview = ranked
      .slice(0, 6)
      .map(([n, ms]) => `${n} (${ms}ms)`)
      .join("、");

    return {
      content: [
        {
          type: "text",
          text: [
            `延迟测速完成（共测试 ${targetNodes.length} 个节点，可用 ${ranked.length} 个）`,
            topPreview ? `最优节点: ${topPreview}` : "无可用响应节点",
            switchedTo ? `已自动切换至最快节点: ${switchedTo}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
      ],
      structuredContent: {
        ...dash,
        latencyResults: delays,
        switchedTo,
      } as unknown as Record<string, unknown>,
    };
  }
);

// 6. run_leak_audit
server.registerTool(
  "run_leak_audit",
  {
    title: "热点防泄露与严风控体检",
    description: "执行 7 维防泄露体检：实测出口 IP 与国家归属、机房 ASN 提示、DNS 防泄露、热点 IPv6 禁用状态、Windows 转发/NAT 健康度与实时 DIRECT 泄露扫描。",
    inputSchema: {},
    _meta: INLINE_META,
  },
  async () => {
    refreshLocalConfig();
    const settings = store.getSettings();
    const [netInspect, configsRes, proxiesRes, connsRes] = await Promise.all([
      bridge.inspectNetwork({ force: true }),
      mihomo.getConfigs().catch(() => null),
      mihomo.getProxies().catch(() => null),
      mihomo.getConnections().catch(() => null),
    ]);

    const clashOnline = Boolean(configsRes && proxiesRes);
    let hasHotspotGroup = false;
    let activeNode: string | null = null;
    if (proxiesRes) {
      const extracted = mihomo.extractSelectableNodes(proxiesRes);
      hasHotspotGroup = extracted.hasHotspotGroup;
      activeNode =
        settings.routingMode === "hotspot-split" && hasHotspotGroup
          ? extracted.hotspotNow
          : extracted.globalNow;
    }

    const expectedRegion = activeNode ? classifyNodeRegion(activeNode).code : null;
    const probe = getProbeProxy(settings.routingMode, hasHotspotGroup);
    const exitInfo = clashOnline
      ? await probeExitIp(probe.url, probe.label)
      : { ok: false, error: "Clash API 离线" };
    lastExitInfo = exitInfo;

    const report = evaluateAuditReport({
      routingMode: settings.routingMode,
      expectedRegion,
      activeNode,
      clashOnline,
      clashConfigs: configsRes,
      localConfig: localCfg,
      network: netInspect,
      connections: connsRes?.connections ?? [],
      exitInfo,
    });
    lastAuditReport = report;

    const dash = await collectDashboard({ refreshExitIp: false });
    const summaryLines = [
      `防泄露体检评分: ${report.score}/100 (${report.grade} 级)`,
      ...report.checks.map((c) => `- [${c.status.toUpperCase()}] ${c.label}: ${c.detail}`),
    ];
    if (report.recommendations.length > 0) {
      summaryLines.push("建议处理: " + report.recommendations.join("；"));
    }

    return {
      content: [{ type: "text", text: summaryLines.join("\n") }],
      structuredContent: {
        ...dash,
        lastAudit: report,
      } as unknown as Record<string, unknown>,
    };
  }
);

// === App-Only Tools (hidden from model, called by dashboard UI) ===

server.registerTool(
  "app_poll_dashboard",
  {
    title: "Poll dashboard state",
    description: "App-only polling endpoint for live metrics, devices, and hotspot state.",
    inputSchema: {
      refreshExitIp: z.boolean().optional(),
      forceRefresh: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const force = Boolean(args?.forceRefresh);
    const dash = await collectDashboard({
      refreshExitIp: Boolean(args?.refreshExitIp || force),
      forceInspect: force,
    });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: dash as unknown as Record<string, unknown>,
    };
  }
);

server.registerTool(
  "app_list_connections",
  {
    title: "List live Mihomo connections",
    description: "App-only live connection audit list with hotspot and DIRECT leak filters.",
    inputSchema: {
      filter: z.enum(["all", "hotspot", "leaks"]).optional(),
      search: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    refreshLocalConfig();
    const payload = await mihomo.getConnections().catch(() => ({
      downloadTotal: 0,
      uploadTotal: 0,
      connections: [] as MihomoConnectionItem[],
    }));
    const filter = args?.filter ?? "all";
    const q = (args?.search ?? "").trim().toLowerCase();
    const limit = args?.limit ?? 100;

    let items = payload.connections;
    if (filter === "hotspot") {
      items = items.filter((c) => c.isHotspotClient);
    } else if (filter === "leaks") {
      items = items.filter((c) => c.isDirectLeak);
    }
    if (q) {
      items = items.filter(
        (c) =>
          c.metadata.host.toLowerCase().includes(q) ||
          c.metadata.sourceIP.toLowerCase().includes(q) ||
          c.metadata.destinationIP.toLowerCase().includes(q) ||
          c.metadata.process.toLowerCase().includes(q) ||
          c.chains.join(">").toLowerCase().includes(q)
      );
    }

    // Sort: leaks first, then hotspot clients, then newest
    items.sort((a, b) => {
      if (a.isDirectLeak !== b.isDirectLeak) return a.isDirectLeak ? -1 : 1;
      if (a.isHotspotClient !== b.isHotspotClient) return a.isHotspotClient ? -1 : 1;
      return b.download + b.upload - (a.download + a.upload);
    });

    const trimmed = items.slice(0, limit);
    return {
      content: [{ type: "text", text: `${trimmed.length} connections` }],
      structuredContent: {
        total: payload.connections.length,
        hotspotTotal: payload.connections.filter((c) => c.isHotspotClient).length,
        leakTotal: payload.connections.filter((c) => c.isDirectLeak).length,
        uploadTotal: payload.uploadTotal,
        downloadTotal: payload.downloadTotal,
        connections: trimmed,
      },
    };
  }
);

server.registerTool(
  "app_close_connections",
  {
    title: "Close connections",
    description: "App-only action to close all active connections or a specific connection id.",
    inputSchema: {
      id: z.string().optional(),
      all: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    refreshLocalConfig();
    if (args?.id) {
      await mihomo.closeConnection(args.id);
    } else {
      await mihomo.closeAllConnections();
    }
    return {
      content: [{ type: "text", text: "closed" }],
      structuredContent: { ok: true, id: args?.id ?? null, all: !args?.id },
    };
  }
);

server.registerTool(
  "app_save_settings",
  {
    title: "Save hotspot settings",
    description: "App-only action to persist plugin settings and optionally apply Wi-Fi/routing changes immediately.",
    inputSchema: {
      ssidMode: z.enum(["fixed", "region"]).optional(),
      fixedSsid: z.string().min(1).max(32).optional(),
      ssidPrefix: z.string().min(1).max(24).optional(),
      passphrase: z.string().min(8).max(63).optional(),
      band: z.enum(["Auto", "2.4G", "5G"]).optional(),
      routingMode: z.enum(["hotspot-split", "global-lock"]).optional(),
      autoCloseConnectionsOnSwitch: z.boolean().optional(),
      autoRestoreOnStop: z.boolean().optional(),
      applyNow: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const prev = store.getSettings();
    const updated = store.updateSettings({
      ...(args.ssidMode !== undefined ? { ssidMode: args.ssidMode } : {}),
      ...(args.fixedSsid !== undefined ? { fixedSsid: args.fixedSsid.trim() } : {}),
      ...(args.ssidPrefix !== undefined ? { ssidPrefix: args.ssidPrefix.trim() } : {}),
      ...(args.passphrase !== undefined ? { passphrase: args.passphrase } : {}),
      ...(args.band !== undefined ? { band: args.band } : {}),
      ...(args.routingMode !== undefined ? { routingMode: args.routingMode } : {}),
      ...(args.autoCloseConnectionsOnSwitch !== undefined
        ? { autoCloseConnectionsOnSwitch: args.autoCloseConnectionsOnSwitch }
        : {}),
      ...(args.autoRestoreOnStop !== undefined ? { autoRestoreOnStop: args.autoRestoreOnStop } : {}),
    });

    let hotspotOverride: HotspotStatus | undefined;

    if (args.applyNow) {
      refreshLocalConfig();
      const proxies = await mihomo.getProxies().catch(() => null);
      const extracted = proxies ? mihomo.extractSelectableNodes(proxies) : null;
      const activeNode =
        (updated.routingMode === "hotspot-split" && extracted?.hasHotspotGroup
          ? extracted.hotspotNow
          : extracted?.globalNow) ??
        extracted?.hotspotNow ??
        extracted?.globalNow ??
        null;
      const activeRegion = activeNode ? classifyNodeRegion(activeNode).code : null;

      // Apply routing mode switch immediately if changed while Clash is online
      if (args.routingMode && args.routingMode !== prev.routingMode && activeNode && extracted) {
        await applyVpnRouting({
          nodeName: activeNode,
          regionCode: activeRegion ?? "US",
          routingMode: updated.routingMode,
          hasHotspotGroup: extracted.hasHotspotGroup,
          closeOldConnections: updated.autoCloseConnectionsOnSwitch,
          captureSnapshotIfMissing: true,
        });
      }

      // Apply Wi-Fi SSID / passphrase / band if changed
      const wifiChanged =
        args.ssidMode !== undefined ||
        args.fixedSsid !== undefined ||
        args.ssidPrefix !== undefined ||
        args.passphrase !== undefined ||
        args.band !== undefined;

      if (wifiChanged) {
        const nextSsid = computeHotspotSsid(
          updated.ssidMode,
          updated.fixedSsid,
          updated.ssidPrefix,
          activeRegion
        );
        hotspotOverride = await bridge.configure({
          ssid: nextSsid,
          passphrase: updated.passphrase,
          band: updated.band,
        });
      }
    }

    const dash = await collectDashboard({
      refreshExitIp: Boolean(args.routingMode && args.routingMode !== prev.routingMode),
      hotspotOverride,
    });
    return {
      content: [{ type: "text", text: "settings saved" }],
      structuredContent: dash as unknown as Record<string, unknown>,
    };
  }
);

server.registerTool(
  "app_set_device_alias",
  {
    title: "Set connected device alias",
    description: "App-only action to assign a friendly name to a connected device MAC address.",
    inputSchema: {
      mac: z.string().min(1),
      alias: z.string().max(40),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    store.setDeviceAlias(args.mac, args.alias);
    const dash = await collectDashboard({ refreshExitIp: false });
    return {
      content: [{ type: "text", text: "alias updated" }],
      structuredContent: dash as unknown as Record<string, unknown>,
    };
  }
);

server.registerTool(
  "app_trigger_admin_repair",
  {
    title: "Trigger one-click admin network repair",
    description: "App-only elevated repair for hotspot IPv6 disabling, IPv4 forwarding, Mihomo Private profile, firewall rule, and optional NAT service reset.",
    inputSchema: {
      resetNat: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const repair = await bridge.triggerAdminRepair(Boolean(args?.resetNat));
    const dash = await collectDashboard({ refreshExitIp: false });
    return {
      content: [{ type: "text", text: repair.ok ? "repair ok" : "repair finished with warnings" }],
      structuredContent: {
        repair,
        dashboard: dash,
      },
    };
  }
);

server.registerTool(
  "app_probe_exit_ip",
  {
    title: "Probe current exit IP",
    description: "App-only fast exit IP & geolocation probe for the active hotspot proxy.",
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const dash = await collectDashboard({ refreshExitIp: true });
    return {
      content: [{ type: "text", text: dash.exitInfo?.ip || "probe failed" }],
      structuredContent: dash as unknown as Record<string, unknown>,
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.on("SIGINT", () => {
    trafficMonitor.stop();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    trafficMonitor.stop();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("[vpn-hotspot-server] Fatal error:", err);
  trafficMonitor.stop();
  process.exit(1);
});
