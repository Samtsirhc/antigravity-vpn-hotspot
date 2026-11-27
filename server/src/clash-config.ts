import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import type { SubscriptionQuota } from "./types.js";

export interface ClashLocalConfig {
  dir: string;
  controllerUrl: string;
  secret: string;
  mixedPort: number;
  probeProxyPort: number;
  enableExternalController: boolean;
  dnsConfig: {
    enable: boolean;
    ipv6: boolean;
    enhancedMode: string;
    respectRules: boolean;
    nameserver: string[];
    nameserverPolicyKeys: string[];
  } | null;
  tunConfig: {
    enable: boolean;
    stack: string;
    device: string;
  } | null;
  fallbackProxyNames: string[];
}

export function getClashVergeDir(): string {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "io.github.clash-verge-rev.clash-verge-rev");
}

function readYamlSafe<T = Record<string, unknown>>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, "utf8");
    const parsed = yaml.load(content);
    if (parsed && typeof parsed === "object") {
      return parsed as T;
    }
    return null;
  } catch {
    return null;
  }
}

export function readClashLocalConfig(): ClashLocalConfig {
  const dir = getClashVergeDir();
  const baseCfg = readYamlSafe<Record<string, unknown>>(path.join(dir, "config.yaml")) ?? {};
  const vergeCfg = readYamlSafe<Record<string, unknown>>(path.join(dir, "verge.yaml")) ?? {};
  const runtimeCfg = readYamlSafe<Record<string, unknown>>(path.join(dir, "clash-verge.yaml")) ?? {};

  const rawController =
    (typeof runtimeCfg["external-controller"] === "string" && runtimeCfg["external-controller"].trim()) ||
    (typeof baseCfg["external-controller"] === "string" && baseCfg["external-controller"].trim()) ||
    "127.0.0.1:9097";

  const controllerUrl = rawController.startsWith("http")
    ? rawController
    : `http://${rawController.replace(/^0\.0\.0\.0/, "127.0.0.1")}`;

  const secret =
    (typeof runtimeCfg.secret === "string" && runtimeCfg.secret) ||
    (typeof baseCfg.secret === "string" && baseCfg.secret) ||
    "";

  const mixedPort =
    Number(runtimeCfg["mixed-port"] || baseCfg["mixed-port"] || vergeCfg.verge_mixed_port || 7897) || 7897;

  // Check if hotspot-probe listener is configured
  let probeProxyPort = 17897;
  if (Array.isArray(runtimeCfg.listeners)) {
    const found = runtimeCfg.listeners.find(
      (l) => l && typeof l === "object" && (l as Record<string, unknown>).name === "hotspot-probe"
    ) as Record<string, unknown> | undefined;
    if (found && Number(found.port)) {
      probeProxyPort = Number(found.port);
    }
  }

  const dnsRaw = (runtimeCfg.dns && typeof runtimeCfg.dns === "object"
    ? runtimeCfg.dns
    : null) as Record<string, unknown> | null;

  const dnsConfig = dnsRaw
    ? {
        enable: Boolean(dnsRaw.enable),
        ipv6: Boolean(dnsRaw.ipv6),
        enhancedMode: String(dnsRaw["enhanced-mode"] ?? "normal"),
        respectRules: Boolean(dnsRaw["respect-rules"]),
        nameserver: Array.isArray(dnsRaw.nameserver)
          ? dnsRaw.nameserver.map((v) => String(v))
          : [],
        nameserverPolicyKeys:
          dnsRaw["nameserver-policy"] && typeof dnsRaw["nameserver-policy"] === "object"
            ? Object.keys(dnsRaw["nameserver-policy"] as Record<string, unknown>)
            : [],
      }
    : null;

  const tunRaw = (runtimeCfg.tun && typeof runtimeCfg.tun === "object"
    ? runtimeCfg.tun
    : baseCfg.tun && typeof baseCfg.tun === "object"
      ? baseCfg.tun
      : null) as Record<string, unknown> | null;

  const tunConfig = tunRaw
    ? {
        enable: Boolean(tunRaw.enable ?? vergeCfg.enable_tun_mode),
        stack: String(tunRaw.stack ?? "mixed"),
        device: String(tunRaw.device ?? "Mihomo"),
      }
    : null;

  const fallbackProxyNames: string[] = Array.isArray(runtimeCfg.proxies)
    ? runtimeCfg.proxies
        .map((p) => (p && typeof p === "object" ? String((p as Record<string, unknown>).name ?? "") : ""))
        .filter(Boolean)
    : [];

  return {
    dir,
    controllerUrl,
    secret,
    mixedPort,
    probeProxyPort,
    enableExternalController: Boolean(vergeCfg.enable_external_controller),
    dnsConfig,
    tunConfig,
    fallbackProxyNames,
  };
}

export function readSubscriptionQuota(): SubscriptionQuota | null {
  const dir = getClashVergeDir();
  const profiles = readYamlSafe<{
    current?: string;
    items?: Array<{
      uid?: string;
      name?: string;
      type?: string;
      extra?: {
        upload?: number;
        download?: number;
        total?: number;
        expire?: number;
      };
    }>;
  }>(path.join(dir, "profiles.yaml"));

  if (!profiles || !Array.isArray(profiles.items)) return null;
  const active =
    profiles.items.find((it) => it.uid === profiles.current) ??
    profiles.items.find((it) => it.type === "remote" && it.extra);

  if (!active || !active.extra) return null;

  const uploadBytes = Number(active.extra.upload ?? 0) || 0;
  const downloadBytes = Number(active.extra.download ?? 0) || 0;
  const totalBytes = Number(active.extra.total ?? 0) || 0;
  const usedBytes = uploadBytes + downloadBytes;
  const remainingBytes = Math.max(0, totalBytes - usedBytes);
  const usedPercent = totalBytes > 0 ? Math.min(100, Number(((usedBytes / totalBytes) * 100).toFixed(2))) : 0;

  const expireTs = Number(active.extra.expire ?? 0) || null;
  let expireDate: string | null = null;
  let daysRemaining: number | null = null;
  if (expireTs && expireTs > 0) {
    const expMs = expireTs * 1000;
    expireDate = new Date(expMs).toISOString().slice(0, 10);
    daysRemaining = Math.max(0, Math.ceil((expMs - Date.now()) / (24 * 3600 * 1000)));
  }

  return {
    profileName: active.name || "Subscription",
    uploadBytes,
    downloadBytes,
    totalBytes,
    usedBytes,
    remainingBytes,
    usedPercent,
    expireTimestamp: expireTs,
    expireDate,
    daysRemaining,
  };
}
