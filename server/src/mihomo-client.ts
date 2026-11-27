import http from "node:http";
import type { MihomoConnectionItem, NodeInfo, TrafficPoint } from "./types.js";
import { classifyNodeRegion, isSelectableRealNode } from "./regions.js";

export interface MihomoConfigs {
  mode: string;
  "allow-lan": boolean;
  ipv6: boolean;
  "mixed-port"?: number;
  tun?: {
    enable: boolean;
    device: string;
    stack: string;
  };
}

export interface MihomoProxyEntry {
  name: string;
  type: string;
  now?: string;
  all?: string[];
  udp?: boolean;
  alive?: boolean;
  history?: Array<{ time: string; delay: number }>;
}

export interface MihomoConnectionsPayload {
  downloadTotal: number;
  uploadTotal: number;
  connections: MihomoConnectionItem[];
}

export class MihomoClient {
  private baseUrl: string;
  private secret: string;

  constructor(baseUrl: string, secret: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.secret = secret;
  }

  updateEndpoint(baseUrl: string, secret: string): void {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.secret = secret;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...(extra ?? {}) };
    if (this.secret) {
      h.Authorization = `Bearer ${this.secret}`;
    }
    return h;
  }

  private async requestJson<T>(
    method: string,
    endpointPath: string,
    body?: unknown,
    timeoutMs = 5000
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${endpointPath}`, {
        method,
        headers: this.headers(
          body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : undefined
        ),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new Error(`Mihomo API ${method} ${endpointPath} failed (${res.status}): ${txt.slice(0, 200)}`);
      }

      if (res.status === 204) {
        return undefined as T;
      }
      const text = await res.text();
      if (!text.trim()) return undefined as T;
      return JSON.parse(text) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async getVersion(): Promise<{ meta?: boolean; version: string }> {
    return this.requestJson("GET", "/version", undefined, 2500);
  }

  async getConfigs(): Promise<MihomoConfigs> {
    return this.requestJson("GET", "/configs", undefined, 3000);
  }

  async patchConfigs(patch: Record<string, unknown>): Promise<void> {
    await this.requestJson("PATCH", "/configs", patch, 4000);
  }

  async getProxies(): Promise<Record<string, MihomoProxyEntry>> {
    const data = await this.requestJson<{ proxies: Record<string, MihomoProxyEntry> }>(
      "GET",
      "/proxies",
      undefined,
      4000
    );
    return data.proxies ?? {};
  }

  async selectProxy(groupName: string, nodeName: string): Promise<void> {
    const encodedGroup = encodeURIComponent(groupName);
    await this.requestJson("PUT", `/proxies/${encodedGroup}`, { name: nodeName }, 4000);
  }

  async testNodeDelay(
    nodeName: string,
    timeoutMs = 3500,
    testUrl = "https://www.gstatic.com/generate_204"
  ): Promise<number | null> {
    const encoded = encodeURIComponent(nodeName);
    const qs = `timeout=${timeoutMs}&url=${encodeURIComponent(testUrl)}`;
    try {
      const res = await this.requestJson<{ delay?: number; message?: string }>(
        "GET",
        `/proxies/${encoded}/delay?${qs}`,
        undefined,
        timeoutMs + 1200
      );
      return typeof res?.delay === "number" && res.delay > 0 ? res.delay : null;
    } catch {
      return null;
    }
  }

  async testNodesDelayBatch(
    nodeNames: string[],
    concurrency = 6,
    timeoutMs = 3200
  ): Promise<Record<string, number | null>> {
    const results: Record<string, number | null> = {};
    let cursor = 0;

    const worker = async () => {
      while (cursor < nodeNames.length) {
        const idx = cursor++;
        const name = nodeNames[idx];
        results[name] = await this.testNodeDelay(name, timeoutMs);
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, nodeNames.length) }, () => worker());
    await Promise.all(workers);
    return results;
  }

  async getConnections(): Promise<MihomoConnectionsPayload> {
    const raw = await this.requestJson<{
      downloadTotal?: number;
      uploadTotal?: number;
      connections?: Array<{
        id: string;
        upload?: number;
        download?: number;
        start?: string;
        chains?: string[];
        rule?: string;
        rulePayload?: string;
        metadata?: Record<string, unknown>;
      }>;
    }>("GET", "/connections", undefined, 3000);

    const list: MihomoConnectionItem[] = (raw.connections ?? []).map((c) => {
      const m = c.metadata ?? {};
      const sourceIP = String(m.sourceIP ?? "");
      const destinationIP = String(m.destinationIP ?? "");
      const host = String(m.host ?? "");
      const processName = String(m.process ?? "");
      const connType = String(m.type ?? "");
      const inboundName = String(m.inboundName ?? "");
      const chains = Array.isArray(c.chains) ? c.chains.map(String) : [];
      const isTunInbound = connType.toLowerCase() === "tun" || inboundName.toUpperCase().includes("TUN");
      const isHotspotClient =
        sourceIP.startsWith("192.168.137.") ||
        (isTunInbound && !processName && (sourceIP === "198.18.0.1" || chains.includes("Hotspot")));
      const isPrivateDest =
        destinationIP.startsWith("192.168.") ||
        destinationIP.startsWith("10.") ||
        destinationIP.startsWith("127.") ||
        destinationIP.startsWith("172.16.") ||
        destinationIP === "";
      const isDirect = chains.some((ch) => ch.toUpperCase() === "DIRECT");
      const isDirectLeak = isHotspotClient && isDirect && !isPrivateDest;

      return {
        id: String(c.id ?? ""),
        upload: Number(c.upload ?? 0) || 0,
        download: Number(c.download ?? 0) || 0,
        start: String(c.start ?? ""),
        chains,
        rule: String(c.rule ?? ""),
        rulePayload: String(c.rulePayload ?? ""),
        isHotspotClient,
        isDirectLeak,
        metadata: {
          network: String(m.network ?? "tcp"),
          type: String(m.type ?? ""),
          sourceIP,
          sourcePort: String(m.sourcePort ?? ""),
          destinationIP,
          destinationPort: String(m.destinationPort ?? ""),
          host,
          process: String(m.process ?? ""),
        },
      };
    });

    return {
      downloadTotal: Number(raw.downloadTotal ?? 0) || 0,
      uploadTotal: Number(raw.uploadTotal ?? 0) || 0,
      connections: list,
    };
  }

  async closeAllConnections(): Promise<void> {
    await this.requestJson("DELETE", "/connections", undefined, 4000);
  }

  async closeConnection(id: string): Promise<void> {
    await this.requestJson("DELETE", `/connections/${encodeURIComponent(id)}`, undefined, 3000);
  }

  extractSelectableNodes(proxies: Record<string, MihomoProxyEntry>): {
    hasHotspotGroup: boolean;
    hotspotNow: string | null;
    globalNow: string | null;
    primaryNow: string | null;
    nodes: NodeInfo[];
  } {
    const hotspotGroup = proxies["Hotspot"];
    const globalGroup = proxies["GLOBAL"];
    const primaryGroup = Object.values(proxies).find(
      (p) => p.type === "Selector" && p.name !== "GLOBAL" && p.name !== "Hotspot" && Array.isArray(p.all)
    );

    const candidateNames =
      hotspotGroup?.all ??
      primaryGroup?.all ??
      globalGroup?.all ??
      Object.keys(proxies);

    const seen = new Set<string>();
    const nodes: NodeInfo[] = [];

    for (const name of candidateNames) {
      if (seen.has(name) || !isSelectableRealNode(name)) continue;
      seen.add(name);
      const entry = proxies[name];
      if (!entry) continue;
      if (["Selector", "URLTest", "Fallback", "LoadBalance", "Direct", "Reject", "RejectDrop", "Pass", "Compatible"].includes(entry.type)) {
        continue;
      }

      const history = Array.isArray(entry.history) ? entry.history : [];
      const lastDelay = history.length > 0 ? history[history.length - 1]?.delay : null;
      const delayMs = typeof lastDelay === "number" && lastDelay > 0 ? lastDelay : null;
      const region = classifyNodeRegion(name);

      nodes.push({
        name,
        type: entry.type,
        regionCode: region.code,
        delayMs,
        udp: entry.udp,
        alive: entry.alive,
      });
    }

    return {
      hasHotspotGroup: Boolean(hotspotGroup && hotspotGroup.type === "Selector"),
      hotspotNow: hotspotGroup?.now ?? null,
      globalNow: globalGroup?.now ?? null,
      primaryNow: primaryGroup?.now ?? null,
      nodes,
    };
  }
}

export class TrafficStreamMonitor {
  private readonly maxPoints = 60;
  private history: TrafficPoint[] = [];
  private currentUp = 0;
  private currentDown = 0;
  private req: http.ClientRequest | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private onSample?: (up: number, down: number) => void;

  constructor(
    private getEndpoint: () => { baseUrl: string; secret: string },
    onSample?: (up: number, down: number) => void
  ) {
    this.onSample = onSample;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.req) {
      this.req.destroy();
      this.req = null;
    }
  }

  reconnectNow(): void {
    this.stopped = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.req) {
      try {
        this.req.destroy();
      } catch {
        // ignore
      }
      this.req = null;
    }
    this.connect();
  }

  getSnapshot(): { currentUp: number; currentDown: number; history: TrafficPoint[] } {
    return {
      currentUp: this.currentUp,
      currentDown: this.currentDown,
      history: [...this.history],
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 3000);
  }

  private connect(): void {
    if (this.stopped) return;
    const { baseUrl, secret } = this.getEndpoint();
    let parsed: URL;
    try {
      parsed = new URL(`${baseUrl.replace(/\/+$/, "")}/traffic`);
    } catch {
      this.scheduleReconnect();
      return;
    }

    const headers: Record<string, string> = {};
    if (secret) headers.Authorization = `Bearer ${secret}`;

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method: "GET",
        headers,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          this.scheduleReconnect();
          return;
        }
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let newlineIdx = buffer.indexOf("\n");
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);
            if (line) {
              try {
                const sample = JSON.parse(line) as { up?: number; down?: number };
                const up = Math.max(0, Number(sample.up ?? 0) || 0);
                const down = Math.max(0, Number(sample.down ?? 0) || 0);
                this.currentUp = up;
                this.currentDown = down;
                this.history.push({ ts: Date.now(), up, down });
                if (this.history.length > this.maxPoints) {
                  this.history.shift();
                }
                this.onSample?.(up, down);
              } catch {
                // Ignore malformed partial JSON lines
              }
            }
            newlineIdx = buffer.indexOf("\n");
          }
        });
        res.on("end", () => {
          this.req = null;
          this.scheduleReconnect();
        });
        res.on("error", () => {
          this.req = null;
          this.scheduleReconnect();
        });
      }
    );

    req.on("error", () => {
      this.req = null;
      this.scheduleReconnect();
    });
    req.end();
    this.req = req;
  }
}
