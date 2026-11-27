import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  AuditCheckItem,
  AuditReport,
  ExitIpInfo,
  MihomoConnectionItem,
  NetworkInspection,
  RoutingMode,
} from "./types.js";
import type { ClashLocalConfig } from "./clash-config.js";
import type { MihomoConfigs } from "./mihomo-client.js";
import { getRegionMeta } from "./regions.js";

const execFileAsync = promisify(execFile);

const DATACENTER_ASN_PATTERN =
  /(OVH|Amazon|AWS|Google Cloud|Microsoft|Azure|DigitalOcean|Vultr|Linode|Akamai|Hetzner|Cloudflare|Alibaba|Tencent|Choopa|Leaseweb|Contabo|M247|Datacamp|CDN77|Server|Hosting|Cloud|Data\s*Center|VPS|Cyberverse)/i;

export async function probeExitIp(proxyUrl: string, probeLabel: string): Promise<ExitIpInfo> {
  const start = Date.now();
  const tryEndpoint = async (url: string) => {
    const { stdout } = await execFileAsync(
      "curl.exe",
      ["-sS", "-m", "7", "-x", proxyUrl, url],
      { timeout: 9000, windowsHide: true }
    );
    return JSON.parse(stdout.trim()) as Record<string, unknown>;
  };

  try {
    const data = await tryEndpoint("https://ipinfo.io/json");
    const rttMs = Date.now() - start;
    const org = String(data.org ?? "");
    return {
      ok: Boolean(data.ip),
      ip: String(data.ip ?? ""),
      city: String(data.city ?? ""),
      region: String(data.region ?? ""),
      country: String(data.country ?? "").toUpperCase(),
      org,
      timezone: String(data.timezone ?? ""),
      rttMs,
      isDatacenter: DATACENTER_ASN_PATTERN.test(org),
      probeVia: probeLabel,
    };
  } catch {
    try {
      const data = await tryEndpoint("https://api.ip.sb/geoip");
      const rttMs = Date.now() - start;
      const org = String(data.organization ?? data.isp ?? "");
      return {
        ok: Boolean(data.ip),
        ip: String(data.ip ?? ""),
        city: String(data.city ?? ""),
        region: String(data.region ?? ""),
        country: String(data.country_code ?? "").toUpperCase(),
        org,
        timezone: String(data.timezone ?? ""),
        rttMs,
        isDatacenter: DATACENTER_ASN_PATTERN.test(org),
        probeVia: probeLabel,
      };
    } catch (err) {
      return {
        ok: false,
        probeVia: probeLabel,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export function evaluateAuditReport(params: {
  routingMode: RoutingMode;
  expectedRegion: string | null;
  activeNode: string | null;
  clashOnline: boolean;
  clashConfigs: MihomoConfigs | null;
  localConfig: ClashLocalConfig;
  network: NetworkInspection;
  connections: MihomoConnectionItem[];
  exitInfo: ExitIpInfo;
}): AuditReport {
  const checks: AuditCheckItem[] = [];
  const recommendations: string[] = [];
  let score = 100;
  let needsAdminRepair = false;

  // 1. Clash Controller & TUN
  if (!params.clashOnline || !params.clashConfigs) {
    score -= 30;
    checks.push({
      id: "clash-api",
      label: "Clash Verge 外部控制 API",
      status: "fail",
      detail: `无法连接 ${params.localConfig.controllerUrl}`,
      fixHint: "请在 Clash Verge 设置中开启「外部控制」",
    });
    recommendations.push("在 Clash Verge 中开启外部控制端口 (127.0.0.1:9097)");
  } else {
    const tunOn = Boolean(params.clashConfigs.tun?.enable);
    const stack = String(params.clashConfigs.tun?.stack ?? "unknown");
    const allowLan = Boolean(params.clashConfigs["allow-lan"]);

    if (!tunOn) {
      score -= 25;
      checks.push({
        id: "mihomo-tun",
        label: "Mihomo TUN 虚拟网卡模式",
        status: "fail",
        detail: "TUN 模式未开启，热点设备无法实现全透明代理",
        fixHint: "请在 Clash Verge 中开启「虚拟网卡模式 (TUN)」",
      });
      recommendations.push("开启 Clash Verge TUN 模式");
    } else if (!allowLan) {
      score -= 15;
      checks.push({
        id: "mihomo-tun",
        label: "Mihomo TUN 与局域网放行",
        status: "fail",
        detail: `TUN 已开启 (${stack})，但 allow-lan 为关闭状态，热点流量可能被拦截`,
        fixHint: "开启 allow-lan（允许局域网连接）",
      });
      recommendations.push("开启允许局域网连接 (allow-lan)");
    } else if (stack.toLowerCase() !== "gvisor") {
      score -= 5;
      checks.push({
        id: "mihomo-tun",
        label: "Mihomo TUN 协议栈",
        status: "warn",
        detail: `TUN 已开启，当前协议栈为 ${stack}（热点转发推荐使用 gVisor）`,
      });
    } else {
      checks.push({
        id: "mihomo-tun",
        label: "Mihomo TUN 虚拟网卡",
        status: "pass",
        detail: `已开启 · 协议栈 ${stack} · allow-lan 已放行`,
      });
    }
  }

  // 2. Exit IP & Country Match
  if (!params.exitInfo.ok) {
    score -= 25;
    checks.push({
      id: "exit-ip",
      label: "出口 IP 连通性与归属地",
      status: "fail",
      detail: `出口探测失败：${params.exitInfo.error ?? "超时"}`,
      fixHint: "建议测速并切换至该地区延迟最低的可用节点",
    });
    recommendations.push("当前节点出口探测失败，请一键优选该地区最快节点");
  } else {
    const actualCountry = params.exitInfo.country || "UNKNOWN";
    const expected = params.expectedRegion;
    const expectedMeta = getRegionMeta(expected);
    const regionMatched = !expected || expected === "OTHER" || actualCountry === expected;

    if (actualCountry === "CN") {
      score -= 35;
      checks.push({
        id: "exit-ip",
        label: "出口 IP 归属地校验",
        status: "fail",
        detail: `检测到国内出口 IP (${params.exitInfo.ip}, ${params.exitInfo.city})！热点未正确进入 VPN 隧道`,
        fixHint: "检查路由模式或切换为全局托管模式",
      });
      recommendations.push("出口仍为国内 IP，请立即检查 Hotspot 策略组或切至全局托管模式");
    } else if (!regionMatched) {
      score -= 12;
      checks.push({
        id: "exit-ip",
        label: "出口 IP 归属地校验",
        status: "warn",
        detail: `出口为 ${params.exitInfo.ip} (${actualCountry} · ${params.exitInfo.city})，与目标地区 ${expectedMeta?.nameZh ?? expected} 不完全一致`,
      });
      recommendations.push("实际出口国家与所选标签不一致，建议更换该地区其他节点");
    } else {
      checks.push({
        id: "exit-ip",
        label: "出口 IP 归属地校验",
        status: "pass",
        detail: `${params.exitInfo.ip} · ${actualCountry} ${params.exitInfo.city ?? ""} (${params.exitInfo.rttMs ?? "-"}ms)`,
      });
    }

    // 3. IP Purity (Datacenter vs Residential advisory)
    if (params.exitInfo.isDatacenter) {
      score -= 5;
      checks.push({
        id: "ip-purity",
        label: "IP 类型与风控提示",
        status: "warn",
        detail: `当前出口 ASN 为机房网络 (${params.exitInfo.org})，常规访问无影响；若遇极严风控校验，建议使用原生家宽/住宅 IP`,
      });
    } else {
      checks.push({
        id: "ip-purity",
        label: "IP 类型与 ASN",
        status: "pass",
        detail: `${params.exitInfo.org || "未知运营商"} · 时区 ${params.exitInfo.timezone || "-"}`,
      });
    }
  }

  // 4. DNS Anti-Leak Check
  const dns = params.localConfig.dnsConfig;
  if (!dns || !dns.enable) {
    score -= 10;
    checks.push({
      id: "dns-leak",
      label: "DNS 防泄露配置",
      status: "warn",
      detail: "未检测到 Clash DNS 接管配置，存在本地运营商 DNS 泄露风险",
    });
  } else {
    const usesOverseasDoh = dns.nameserver.some((s) => /(1\.1\.1\.1|8\.8\.8\.8|cloudflare|dns\.google|quad9)/i.test(s));
    const hasCnDefault = dns.nameserver.every((s) => /(doh\.pub|alidns|223\.5\.5\.5|119\.29\.29\.29|114\.114)/i.test(s));
    if (hasCnDefault) {
      score -= 18;
      checks.push({
        id: "dns-leak",
        label: "DNS 防泄露配置",
        status: "fail",
        detail: `主 nameserver 仍全部指向国内 DNS (${dns.nameserver.join(", ")})，严风控会检测到中国 DNS`,
        fixHint: "请将海外解析指向 1.1.1.1/8.8.8.8 并经 Hotspot 组出站",
      });
      recommendations.push("主 DNS 指向国内服务，存在 DNS 泄露风险");
    } else if (usesOverseasDoh && !dns.ipv6) {
      checks.push({
        id: "dns-leak",
        label: "DNS 防泄露配置",
        status: "pass",
        detail: `海外 DoH 经代理出站 (${dns.nameserver.join(", ")}) · DNS IPv6 已关闭`,
      });
    } else {
      score -= 5;
      checks.push({
        id: "dns-leak",
        label: "DNS 防泄露配置",
        status: "warn",
        detail: `主 DNS: ${dns.nameserver.join(", ")} · DNS IPv6=${dns.ipv6}`,
      });
    }
  }

  // 5. Hotspot IPv6 Leak Check
  const hotspotNic = params.network.hotspotAdapter;
  if (!params.network.tethering?.isOn) {
    checks.push({
      id: "ipv6-leak",
      label: "热点 IPv6 防泄露",
      status: "warn",
      detail: "热点当前未开启（开启后自动核验热点虚拟网卡 IPv6 绑定状态）",
    });
  } else if (hotspotNic?.ipv6Enabled === false) {
    checks.push({
      id: "ipv6-leak",
      label: "热点 IPv6 防泄露",
      status: "pass",
      detail: `热点网卡 (${hotspotNic.name}) IPv6 绑定已禁用`,
    });
  } else {
    score -= 15;
    needsAdminRepair = true;
    checks.push({
      id: "ipv6-leak",
      label: "热点 IPv6 防泄露",
      status: "fail",
      detail: `热点网卡 (${hotspotNic?.name ?? "未知"}) IPv6 仍处于开启状态，可能泄露真实 IPv6`,
      fixHint: "点击「一键管理员修复」自动禁用热点网卡 IPv6",
    });
    recommendations.push("热点网卡 IPv6 未禁用，建议点击「一键管理员修复」");
  }

  // 6. Windows NAT / Forwarding / Firewall Health
  const sharedRunning = params.network.services.SharedAccess?.status === "Running";
  const icsRunning = params.network.services.icssvc?.status === "Running";
  const mihomoCategory = params.network.mihomoAdapter?.networkCategory ?? "未知";
  const mihomoTrusted = mihomoCategory === "Private" || mihomoCategory === "DomainAuthenticated";
  const hotspotFwdEnabled = hotspotNic?.forwarding === "Enabled";

  if (!params.network.tethering?.isOn) {
    checks.push({
      id: "win-routing",
      label: "Windows 热点转发与 NAT",
      status: mihomoTrusted ? "pass" : "warn",
      detail: `Mihomo 网卡分类=${mihomoCategory} · 热点未启动`,
    });
  } else if (!sharedRunning || !icsRunning) {
    score -= 20;
    needsAdminRepair = true;
    checks.push({
      id: "win-routing",
      label: "Windows 热点转发与 NAT",
      status: "fail",
      detail: `系统共享服务异常 (SharedAccess=${params.network.services.SharedAccess?.status}, icssvc=${params.network.services.icssvc?.status})`,
      fixHint: "点击「重置 NAT 并修复」重启 SharedAccess / icssvc",
    });
    recommendations.push("共享服务未运行，请点击管理员修复");
  } else if (params.routingMode === "hotspot-split" && !hotspotFwdEnabled) {
    score -= 10;
    needsAdminRepair = true;
    checks.push({
      id: "win-routing",
      label: "Windows 热点转发与 NAT",
      status: "warn",
      detail: `共享服务正常，但热点网卡 IPv4 Forwarding 为 ${hotspotNic?.forwarding ?? "Disabled"}；独立分流建议启用转发`,
      fixHint: "点击「一键管理员修复」启用热点 IPv4 转发，或切换至「全局托管模式」",
    });
    recommendations.push("热点网卡 IPv4 Forwarding 未启用：点击「一键管理员修复」或切换全局托管模式");
  } else if (!mihomoTrusted) {
    score -= 8;
    needsAdminRepair = true;
    checks.push({
      id: "win-routing",
      label: "Windows 热点转发与 NAT",
      status: "warn",
      detail: `Mihomo 网卡网络配置为 ${mihomoCategory}（建议 Private 或 DomainAuthenticated）`,
      fixHint: "点击「一键管理员修复」",
    });
  } else {
    checks.push({
      id: "win-routing",
      label: "Windows 热点转发与 NAT",
      status: "pass",
      detail: `SharedAccess/icssvc 正常 · Mihomo=Private · 热点转发=${hotspotNic?.forwarding ?? "OK"}`,
    });
  }

  // 7. Live DIRECT Leak Scan
  const hotspotConns = params.connections.filter((c) => c.isHotspotClient);
  const directLeaks = hotspotConns.filter((c) => c.isDirectLeak);
  if (directLeaks.length > 0) {
    score -= 25;
    checks.push({
      id: "direct-leaks",
      label: "实时连接直连泄露审计",
      status: "fail",
      detail: `发现 ${directLeaks.length} 条热点连接命中了 DIRECT（未走目标国家节点）！`,
      fixHint: "请一键断开全部旧连接，或切换为「全局托管模式」",
    });
    recommendations.push("检测到热点连接走 DIRECT，请立即断开旧连接并确认分流规则");
  } else {
    checks.push({
      id: "direct-leaks",
      label: "实时连接直连泄露审计",
      status: "pass",
      detail:
        hotspotConns.length > 0
          ? `当前 ${hotspotConns.length} 条热点连接全部命中代理出口，0 条直连泄露`
          : "当前无直连泄露连接",
    });
  }

  score = Math.max(0, Math.min(100, score));
  const grade: "A" | "B" | "C" | "D" = score >= 90 ? "A" : score >= 75 ? "B" : score >= 55 ? "C" : "D";

  return {
    timestamp: new Date().toISOString(),
    score,
    grade,
    expectedRegion: params.expectedRegion,
    activeNode: params.activeNode,
    routingMode: params.routingMode,
    exitInfo: params.exitInfo,
    checks,
    directLeakCount: directLeaks.length,
    needsAdminRepair,
    recommendations,
  };
}
