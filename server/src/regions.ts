import type { NodeInfo, RegionGroup } from "./types.js";

export interface RegionMeta {
  code: string;
  nameZh: string;
  nameEn: string;
  flag: string;
  priority: number;
  patterns: RegExp[];
  aliases: string[];
}

export const REGION_CATALOG: RegionMeta[] = [
  {
    code: "US",
    nameZh: "美国",
    nameEn: "United States",
    flag: "🇺🇸",
    priority: 1,
    patterns: [/美国|美东|美西|洛杉矶|硅谷|圣何塞|纽约|芝加哥|西雅图|达拉斯|🇺🇸|\bUS\b|\bUSA\b/i],
    aliases: ["us", "usa", "united states", "america", "美国", "美区"],
  },
  {
    code: "JP",
    nameZh: "日本",
    nameEn: "Japan",
    flag: "🇯🇵",
    priority: 2,
    patterns: [/日本|东京|大阪|🇯🇵|\bJP\b|\bJPN\b|Japan|Tokyo|Osaka/i],
    aliases: ["jp", "jpn", "japan", "tokyo", "日本", "日区"],
  },
  {
    code: "SG",
    nameZh: "新加坡",
    nameEn: "Singapore",
    flag: "🇸🇬",
    priority: 3,
    patterns: [/新加坡|狮城|🇸🇬|\bSG\b|\bSGP\b|Singapore/i],
    aliases: ["sg", "sgp", "singapore", "新加坡", "狮城"],
  },
  {
    code: "HK",
    nameZh: "香港",
    nameEn: "Hong Kong",
    flag: "🇭🇰",
    priority: 4,
    patterns: [/香港|🇭🇰|\bHK\b|Hong\s*Kong/i],
    aliases: ["hk", "hongkong", "hong kong", "香港", "港区"],
  },
  {
    code: "TW",
    nameZh: "台湾",
    nameEn: "Taiwan",
    flag: "🇹🇼",
    priority: 5,
    patterns: [/台湾|台北|🇹🇼|\bTW\b|Taiwan/i],
    aliases: ["tw", "taiwan", "台湾", "台区"],
  },
  {
    code: "KR",
    nameZh: "韩国",
    nameEn: "South Korea",
    flag: "🇰🇷",
    priority: 6,
    patterns: [/韩国|首尔|🇰🇷|\bKR\b|Korea|Seoul/i],
    aliases: ["kr", "korea", "south korea", "韩国", "韩区"],
  },
  {
    code: "GB",
    nameZh: "英国",
    nameEn: "United Kingdom",
    flag: "🇬🇧",
    priority: 7,
    patterns: [/英国|伦敦|🇬🇧|\bUK\b|\bGB\b|Britain|London/i],
    aliases: ["uk", "gb", "britain", "united kingdom", "london", "英国", "英区"],
  },
  {
    code: "FR",
    nameZh: "法国",
    nameEn: "France",
    flag: "🇫🇷",
    priority: 8,
    patterns: [/法国|巴黎|🇫🇷|\bFR\b|France|Paris/i],
    aliases: ["fr", "france", "paris", "法国", "法区"],
  },
  {
    code: "TR",
    nameZh: "土耳其",
    nameEn: "Turkey",
    flag: "🇹🇷",
    priority: 9,
    patterns: [/土耳其|伊斯坦布尔|🇹🇷|\bTR\b|Turkey|Istanbul/i],
    aliases: ["tr", "turkey", "土耳其", "土区"],
  },
  {
    code: "DE",
    nameZh: "德国",
    nameEn: "Germany",
    flag: "🇩🇪",
    priority: 10,
    patterns: [/德国|法兰克福|🇩🇪|\bDE\b|Germany|Frankfurt/i],
    aliases: ["de", "germany", "德国"],
  },
  {
    code: "CA",
    nameZh: "加拿大",
    nameEn: "Canada",
    flag: "🇨🇦",
    priority: 11,
    patterns: [/加拿大|温哥华|多伦多|🇨🇦|\bCA\b|Canada/i],
    aliases: ["ca", "canada", "加拿大"],
  },
  {
    code: "AU",
    nameZh: "澳大利亚",
    nameEn: "Australia",
    flag: "🇦🇺",
    priority: 12,
    patterns: [/澳大利亚|澳洲|悉尼|🇦🇺|\bAU\b|Australia|Sydney/i],
    aliases: ["au", "australia", "澳大利亚", "澳洲"],
  },
];

export const INFO_NODE_PATTERN =
  /(剩余流量|套餐到期|过期时间|官网|重置|流量|到期|Traffic|Expire|DIRECT|REJECT|PASS|COMPATIBLE|GLOBAL|Hotspot)/i;

export function isSelectableRealNode(name: string): boolean {
  if (!name || !name.trim()) return false;
  return !INFO_NODE_PATTERN.test(name.trim());
}

export function classifyNodeRegion(nodeName: string): RegionMeta {
  for (const meta of REGION_CATALOG) {
    if (meta.patterns.some((re) => re.test(nodeName))) {
      return meta;
    }
  }
  return {
    code: "OTHER",
    nameZh: "其他",
    nameEn: "Other",
    flag: "🌐",
    priority: 99,
    patterns: [],
    aliases: ["other", "其他"],
  };
}

export function resolveRegionCode(input: string): string | null {
  const normalized = input.trim().toLowerCase();
  if (!normalized) return null;
  for (const meta of REGION_CATALOG) {
    if (meta.code.toLowerCase() === normalized) return meta.code;
    if (meta.aliases.some((a) => a.toLowerCase() === normalized)) return meta.code;
  }
  for (const meta of REGION_CATALOG) {
    if (meta.patterns.some((re) => re.test(input))) return meta.code;
  }
  return null;
}

export function getRegionMeta(code: string | null): RegionMeta | null {
  if (!code) return null;
  return REGION_CATALOG.find((r) => r.code === code) ?? null;
}

export function buildRegionGroups(
  nodes: NodeInfo[],
  activeNode: string | null
): RegionGroup[] {
  const map = new Map<string, { meta: RegionMeta; nodes: NodeInfo[] }>();

  for (const node of nodes) {
    const meta = classifyNodeRegion(node.name);
    let bucket = map.get(meta.code);
    if (!bucket) {
      bucket = { meta, nodes: [] };
      map.set(meta.code, bucket);
    }
    bucket.nodes.push({ ...node, regionCode: meta.code });
  }

  const groups: RegionGroup[] = [];
  for (const { meta, nodes: list } of map.values()) {
    let fastestNode: string | null = null;
    let bestDelayMs: number | null = null;
    for (const n of list) {
      if (n.delayMs !== null && n.delayMs > 0) {
        if (bestDelayMs === null || n.delayMs < bestDelayMs) {
          bestDelayMs = n.delayMs;
          fastestNode = n.name;
        }
      }
    }
    groups.push({
      code: meta.code,
      nameZh: meta.nameZh,
      nameEn: meta.nameEn,
      flag: meta.flag,
      nodes: list,
      fastestNode,
      bestDelayMs,
      isActive: Boolean(activeNode && list.some((n) => n.name === activeNode)),
    });
  }

  groups.sort((a, b) => {
    const pa = getRegionMeta(a.code)?.priority ?? 99;
    const pb = getRegionMeta(b.code)?.priority ?? 99;
    return pa - pb;
  });

  return groups;
}

export function computeHotspotSsid(
  ssidMode: "fixed" | "region",
  fixedSsid: string,
  ssidPrefix: string,
  regionCode: string | null
): string {
  if (ssidMode === "region" && regionCode) {
    const meta = getRegionMeta(regionCode);
    const suffix = meta ? meta.nameZh : regionCode;
    return `${ssidPrefix || "VPN-Hotspot"}-${suffix}`;
  }
  return fixedSsid || "VPN-Hotspot";
}
