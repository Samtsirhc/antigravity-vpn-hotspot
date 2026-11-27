import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  Gauge,
  Globe,
  HardDrive,
  Laptop,
  ListFilter,
  Power,
  QrCode,
  RefreshCw,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import {
  applyDocumentTheme,
  applyHostStyleVariables,
  useApp,
  useHostFonts,
  useHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/react";
import { TrafficChart } from "./components/TrafficChart";
import { WifiQrModal } from "./components/WifiQrModal";
import { delayTone, formatBytes, formatDuration, formatSpeed } from "./format";
import type {
  ConnectionsResponse,
  DashboardPayload,
  HotspotBand,
  RoutingMode,
  SsidMode,
} from "./types";

type ActiveTab = "monitor" | "connections" | "audit" | "settings";

function extractStructured<T>(result: unknown): T | null {
  if (!result || typeof result !== "object") return null;
  const r = result as { structuredContent?: unknown };
  if (r.structuredContent && typeof r.structuredContent === "object") {
    return r.structuredContent as T;
  }
  return null;
}

export const App: React.FC = () => {
  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>("monitor");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [showPass, setShowPass] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [showAllRegions, setShowAllRegions] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Connections tab state
  const [connFilter, setConnFilter] = useState<"all" | "hotspot" | "leaks">("hotspot");
  const [connSearch, setConnSearch] = useState("");
  const [connectionsData, setConnectionsData] = useState<ConnectionsResponse | null>(null);

  // Device alias editing
  const [editingMac, setEditingMac] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");

  // Settings form state
  const [formSsidMode, setFormSsidMode] = useState<SsidMode>("fixed");
  const [formFixedSsid, setFormFixedSsid] = useState("VPN-Hotspot");
  const [formSsidPrefix, setFormSsidPrefix] = useState("VPN-Hotspot");
  const [formPassphrase, setFormPassphrase] = useState("ChangeMe1234");
  const [formBand, setFormBand] = useState<HotspotBand>("Auto");
  const [formAutoClose, setFormAutoClose] = useState(true);
  const [formAutoRestore, setFormAutoRestore] = useState(true);
  const settingsSyncedRef = useRef(false);

  // Repair log notice
  const [repairSummary, setRepairSummary] = useState<{
    ok: boolean;
    actions: string[];
    errors: string[];
  } | null>(null);

  // Guard polling concurrency (host allows max 4 calls in flight)
  const pollInFlightRef = useRef(false);
  const connInFlightRef = useRef(false);
  const actionInFlightRef = useRef(false);
  const prevClashOnlineRef = useRef<boolean | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!dashboard) return;
    const online = dashboard.clash.online;
    if (prevClashOnlineRef.current === false && online) {
      showToast("Clash Verge 已恢复连接");
    }
    prevClashOnlineRef.current = online;
  }, [dashboard, showToast]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  // 1s ticker for live session runtime display
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const syncSettingsFromPayload = useCallback((dash: DashboardPayload, force = false) => {
    if (!force && settingsSyncedRef.current) return;
    settingsSyncedRef.current = true;
    setFormSsidMode(dash.settings.ssidMode);
    setFormFixedSsid(dash.settings.fixedSsid);
    setFormSsidPrefix(dash.settings.ssidPrefix);
    setFormPassphrase(dash.settings.passphrase);
    setFormBand(dash.settings.band);
    setFormAutoClose(dash.settings.autoCloseConnectionsOnSwitch);
    setFormAutoRestore(dash.settings.autoRestoreOnStop);
  }, []);

  const { app, isConnected, error } = useApp({
    appInfo: { name: "vpn-hotspot-console", version: "1.0.1" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => {
        const parsed = extractStructured<DashboardPayload>(result);
        if (parsed && parsed.hotspot && parsed.clash) {
          setDashboard(parsed);
          syncSettingsFromPayload(parsed);
        }
      };
      createdApp.onhostcontextchanged = (ctx) => {
        if (ctx.theme) applyDocumentTheme(ctx.theme);
        if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
      };
    },
  });

  useHostStyleVariables(app, app?.getHostContext());
  useHostFonts(app, app?.getHostContext());

  useEffect(() => {
    const ctx = app?.getHostContext();
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
    }
  }, [app, isConnected]);

  const callTool = useCallback(
    async <T,>(name: string, args: Record<string, unknown> = {}): Promise<T | null> => {
      if (!app || !isConnected) return null;
      const res = await app.callServerTool({ name, arguments: args });
      if ((res as { isError?: boolean }).isError) {
        const text =
          (res as { content?: Array<{ text?: string }> }).content?.[0]?.text || `工具 ${name} 调用失败`;
        throw new Error(text);
      }
      return extractStructured<T>(res);
    },
    [app, isConnected]
  );

  // Initial load fallback if ontoolresult did not deliver immediately
  useEffect(() => {
    if (!isConnected || !app) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (cancelled || dashboard || pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const data = await callTool<DashboardPayload>("app_poll_dashboard", { refreshExitIp: true });
        if (!cancelled && data) {
          setDashboard(data);
          syncSettingsFromPayload(data);
        }
      } catch {
        // retry on next interval
      } finally {
        pollInFlightRef.current = false;
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isConnected, app, dashboard, callTool, syncSettingsFromPayload]);

  // Live 2s background polling for traffic, devices, and status
  useEffect(() => {
    if (!isConnected || !app) return;
    const interval = setInterval(async () => {
      if (pollInFlightRef.current || actionInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const data = await callTool<DashboardPayload>("app_poll_dashboard", { refreshExitIp: false });
        if (data && data.hotspot) {
          setDashboard(data);
        }
      } catch {
        // silent poll retry
      } finally {
        pollInFlightRef.current = false;
      }
    }, 2200);
    return () => clearInterval(interval);
  }, [isConnected, app, callTool]);

  // Connections tab live polling
  const fetchConnections = useCallback(async () => {
    if (!isConnected || !app || connInFlightRef.current) return;
    connInFlightRef.current = true;
    try {
      const data = await callTool<ConnectionsResponse>("app_list_connections", {
        filter: connFilter,
        search: connSearch,
        limit: 120,
      });
      if (data) setConnectionsData(data);
    } catch {
      // ignore transient error
    } finally {
      connInFlightRef.current = false;
    }
  }, [isConnected, app, callTool, connFilter, connSearch]);

  useEffect(() => {
    if (activeTab !== "connections" || !isConnected) return;
    fetchConnections();
    const id = setInterval(fetchConnections, 2500);
    return () => clearInterval(id);
  }, [activeTab, isConnected, fetchConnections]);

  const runAction = useCallback(
    async (label: string, fn: () => Promise<void>) => {
      if (actionInFlightRef.current) return;
      actionInFlightRef.current = true;
      setBusyAction(label);
      try {
        await fn();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        actionInFlightRef.current = false;
        setBusyAction(null);
      }
    },
    [showToast]
  );

  // Actions
  const handleTogglePower = () => {
    if (!dashboard) return;
    if (dashboard.hotspot.isOn) {
      runAction("stop", async () => {
        const data = await callTool<DashboardPayload>("stop_hotspot", {});
        if (data) setDashboard(data);
        showToast("已关闭移动热点");
      });
    } else {
      runAction("start", async () => {
        const region = dashboard.clash.activeRegionCode || "US";
        const data = await callTool<DashboardPayload>("start_hotspot", { region });
        if (data) setDashboard(data);
        showToast("VPN 热点已启动");
      });
    }
  };

  const handleSelectRegion = (regionCode: string) => {
    runAction(`region:${regionCode}`, async () => {
      const data = await callTool<DashboardPayload>("switch_vpn_region", { region: regionCode });
      if (data) setDashboard(data);
      const rg = data?.regions.find((r) => r.code === regionCode);
      showToast(`已切换出口至 ${rg ? `${rg.flag} ${rg.nameZh}` : regionCode} · ${data?.clash.activeNode ?? ""}`);
    });
  };

  const handleSelectNode = (nodeName: string) => {
    runAction(`node:${nodeName}`, async () => {
      const data = await callTool<DashboardPayload>("switch_vpn_region", { node: nodeName });
      if (data) setDashboard(data);
      showToast(`已切换节点：${nodeName}`);
    });
  };

  const handleTestRegion = (regionCode?: string, selectFastest = false) => {
    runAction(selectFastest ? "fastest" : "test", async () => {
      const data = await callTool<DashboardPayload & { switchedTo?: string }>("test_region_latency", {
        ...(regionCode ? { region: regionCode } : {}),
        selectFastest,
      });
      if (data) setDashboard(data);
      if (data?.switchedTo) {
        showToast(`测速完成，已自动优选最快节点：${data.switchedTo}`);
      } else {
        showToast(regionCode ? `已完成 ${regionCode} 地区节点测速` : "已完成全地区节点测速");
      }
    });
  };

  const handleSwitchRoutingMode = (mode: RoutingMode) => {
    if (!dashboard || dashboard.settings.routingMode === mode) return;
    runAction("routing", async () => {
      const data = await callTool<DashboardPayload>("app_save_settings", {
        routingMode: mode,
        applyNow: true,
      });
      if (data) setDashboard(data);
      showToast(mode === "hotspot-split" ? "已切换为独立热点分流模式（电脑保持 Rule）" : "已切换为全局托管模式（Global）");
    });
  };

  const handleProbeExitIp = () => {
    runAction("probe", async () => {
      const data = await callTool<DashboardPayload>("app_probe_exit_ip", {});
      if (data) setDashboard(data);
      if (data?.exitInfo?.ok) {
        showToast(`实测出口: ${data.exitInfo.ip} (${data.exitInfo.country} ${data.exitInfo.city ?? ""})`);
      } else {
        showToast(`出口探测失败: ${data?.exitInfo?.error ?? "超时"}`);
      }
    });
  };

  const handleManualRefresh = () => {
    runAction("refresh", async () => {
      const data = await callTool<DashboardPayload>("app_poll_dashboard", {
        forceRefresh: true,
        refreshExitIp: true,
      });
      if (data) {
        setDashboard(data);
        syncSettingsFromPayload(data);
        if (data.clash.online) {
          showToast(
            data.exitInfo?.ok
              ? `已刷新状态 · 出口 ${data.exitInfo.ip} (${data.exitInfo.country})`
              : "已刷新热点与节点状态"
          );
        } else {
          showToast("仍无法连接 Clash Verge 外部控制接口，请确认外部控制已开启");
        }
      }
    });
  };

  const handleRunAudit = () => {
    setActiveTab("audit");
    runAction("audit", async () => {
      const data = await callTool<DashboardPayload>("run_leak_audit", {});
      if (data) setDashboard(data);
      showToast(`防泄露体检完成：${data?.lastAudit?.score ?? "-"}/100 (${data?.lastAudit?.grade ?? "-"} 级)`);
    });
  };

  const handleCloseAllConnections = () => {
    runAction("close-all", async () => {
      await callTool("app_close_connections", { all: true });
      showToast("已断开全部旧连接，手机将立即启用最新节点");
      if (activeTab === "connections") {
        setTimeout(fetchConnections, 300);
      }
    });
  };

  const handleCloseSingleConnection = (id: string) => {
    runAction(`close:${id}`, async () => {
      await callTool("app_close_connections", { id });
      await fetchConnections();
    });
  };

  const handleAdminRepair = (resetNat: boolean) => {
    runAction("repair", async () => {
      showToast("请在弹出的 UAC 窗口点「是」授权管理员修复...");
      const res = await callTool<{
        repair: { ok: boolean; actions: string[]; errors: string[]; error?: string };
        dashboard: DashboardPayload;
      }>("app_trigger_admin_repair", { resetNat });
      if (res?.dashboard) setDashboard(res.dashboard);
      if (res?.repair) {
        setRepairSummary(res.repair);
        showToast(res.repair.ok ? "管理员网络修复已完成" : res.repair.error || "修复完成（含警告）");
      }
    });
  };

  const handleSaveSettings = (e: React.FormEvent) => {
    e.preventDefault();
    if (formPassphrase.length < 8) {
      showToast("热点密码长度至少需要 8 位字符");
      return;
    }
    runAction("save-settings", async () => {
      const data = await callTool<DashboardPayload>("app_save_settings", {
        ssidMode: formSsidMode,
        fixedSsid: formFixedSsid,
        ssidPrefix: formSsidPrefix,
        passphrase: formPassphrase,
        band: formBand,
        autoCloseConnectionsOnSwitch: formAutoClose,
        autoRestoreOnStop: formAutoRestore,
        applyNow: true,
      });
      if (data) {
        setDashboard(data);
        syncSettingsFromPayload(data, true);
      }
      showToast("热点设置已保存并立即生效");
    });
  };

  const handleSaveAlias = (mac: string) => {
    runAction("alias", async () => {
      const data = await callTool<DashboardPayload>("app_set_device_alias", {
        mac,
        alias: aliasDraft,
      });
      if (data) setDashboard(data);
      setEditingMac(null);
      showToast("设备备注已保存");
    });
  };

  const copyPassword = async () => {
    if (!dashboard?.hotspot.passphrase) return;
    try {
      await navigator.clipboard.writeText(dashboard.hotspot.passphrase);
      showToast("热点密码已复制");
    } catch {
      showToast("请手动选中密码复制");
    }
  };

  const activeRegion = useMemo(() => {
    if (!dashboard) return null;
    return (
      dashboard.regions.find((r) => r.isActive) ??
      dashboard.regions.find((r) => r.code === dashboard.clash.activeRegionCode) ??
      dashboard.regions[0] ??
      null
    );
  }, [dashboard]);

  const visibleRegions = useMemo(() => {
    if (!dashboard) return [];
    if (showAllRegions || dashboard.regions.length <= 4) return dashboard.regions;
    const top4 = dashboard.regions.slice(0, 4);
    if (activeRegion && !top4.some((r) => r.code === activeRegion.code)) {
      return [...top4, activeRegion];
    }
    return top4;
  }, [dashboard, showAllRegions, activeRegion]);

  if (error) {
    return (
      <div className="app-shell">
        <div className="alert-banner danger">
          <div className="alert-banner-left">
            <ShieldAlert size={16} />
            <span>MCP App 连接失败：{error.message}</span>
          </div>
        </div>
      </div>
    );
  }

  if (!dashboard) {
    return (
      <div className="app-shell">
        <div className="card" style={{ display: "flex", alignItems: "center", gap: 10, padding: 20 }}>
          <RefreshCw size={16} className="spin" />
          <span>正在连接 VPN 热点控制台与 Clash Verge...</span>
        </div>
      </div>
    );
  }

  const isOn = dashboard.hotspot.isOn;
  const activeRegionLabel = activeRegion
    ? `${activeRegion.flag} ${activeRegion.nameZh} · ${dashboard.clash.activeNode ?? ""}`
    : dashboard.clash.activeNode || "未选择";
  const hasCnExitWarning = Boolean(dashboard.exitInfo?.ok && dashboard.exitInfo.country === "CN");
  const hasDirectLeaks = dashboard.traffic.directLeakCount > 0;

  return (
    <div className="app-shell">
      {/* Critical Leak Banner */}
      {(hasDirectLeaks || hasCnExitWarning) && (
        <div className="alert-banner danger">
          <div className="alert-banner-left">
            <ShieldAlert size={16} />
            <span>
              {hasDirectLeaks
                ? `检测到 ${dashboard.traffic.directLeakCount} 条热点连接命中 DIRECT 直连泄露！`
                : `检测到当前出口 IP 仍为中国大陆 (${dashboard.exitInfo?.ip})，未进入海外隧道！`}
            </span>
          </div>
          <div className="alert-actions">
            <button className="btn danger" onClick={handleCloseAllConnections} disabled={Boolean(busyAction)}>
              <Trash2 size={13} /> 切断旧连接
            </button>
            {dashboard.settings.routingMode !== "global-lock" && (
              <button
                className="btn primary"
                onClick={() => handleSwitchRoutingMode("global-lock")}
                disabled={Boolean(busyAction)}
              >
                切至全局托管
              </button>
            )}
          </div>
        </div>
      )}

      {/* Clash Offline Warning */}
      {!dashboard.clash.online && (
        <div className="alert-banner warning">
          <div className="alert-banner-left">
            <AlertTriangle size={16} />
            <span>{dashboard.clash.error || "Clash Verge 外部控制 API 未连接"}</span>
          </div>
          <div className="alert-actions">
            <button className="btn primary" onClick={handleManualRefresh} disabled={Boolean(busyAction)}>
              <RefreshCw size={13} className={busyAction === "refresh" ? "spin" : ""} /> 重新连接
            </button>
            <button className="btn" onClick={() => handleRunAudit()} disabled={Boolean(busyAction)}>
              查看诊断
            </button>
          </div>
        </div>
      )}

      {/* Admin Repair Needed Banner */}
      {dashboard.network.needsAdminRepair && (
        <div className="alert-banner warning">
          <div className="alert-banner-left">
            <Wrench size={15} />
            <span>
              检测到热点底层网络项待优化（IPv6 禁用={String(dashboard.network.hotspotIpv6Disabled)} · 转发=
              {dashboard.network.hotspotForwarding} · SharedAccess={dashboard.network.sharedAccessStatus}）
            </span>
          </div>
          <div className="alert-actions">
            <button className="btn primary" onClick={() => handleAdminRepair(false)} disabled={Boolean(busyAction)}>
              <Wrench size={13} /> 一键管理员修复
            </button>
          </div>
        </div>
      )}

      {/* Hero Control Card */}
      <section className="card hero-card">
        <div className="hero-top">
          <div className="hero-identity">
            <button
              className={`power-btn ${isOn ? "is-on" : "is-off"}`}
              onClick={handleTogglePower}
              disabled={Boolean(busyAction)}
            >
              {busyAction === "start" || busyAction === "stop" ? (
                <RefreshCw size={16} className="spin" />
              ) : (
                <Power size={16} />
              )}
              <span>{isOn ? "关闭热点" : "一键开启热点"}</span>
            </button>

            <div className="hero-title-block">
              <div className="hero-ssid-row">
                <span className={`status-dot ${isOn ? "on" : "off"}`} />
                <span className="hero-ssid">{dashboard.hotspot.ssid || dashboard.settings.fixedSsid}</span>
                <span className={`badge ${isOn ? "good" : "muted"}`}>{isOn ? "广播中" : "已停止"}</span>
                <span className="badge info">{dashboard.hotspot.band}</span>
              </div>
              <div className="hero-sub">
                <span>
                  <Smartphone size={12} style={{ verticalAlign: "-2px", marginRight: 3 }} />
                  接入设备 <strong>{dashboard.hotspot.clientCount}</strong>/{dashboard.hotspot.maxClientCount}
                </span>
                {isOn && dashboard.traffic.sessionStartedAt && (
                  <span className="mono">运行时长 {formatDuration(dashboard.traffic.sessionStartedAt, nowMs)}</span>
                )}
                <span>
                  Clash TUN:{" "}
                  <strong style={{ color: dashboard.clash.tunEnabled ? "var(--success)" : "var(--danger)" }}>
                    {dashboard.clash.tunEnabled ? dashboard.clash.tunStack : "未开启"}
                  </strong>
                </span>
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <div className="segmented" title="选择热点与电脑的分流方式">
              <button
                className={dashboard.settings.routingMode === "hotspot-split" ? "active" : ""}
                onClick={() => handleSwitchRoutingMode("hotspot-split")}
                disabled={Boolean(busyAction) || !dashboard.clash.hasHotspotGroup}
              >
                <Laptop size={12} /> 独立分流
              </button>
              <button
                className={dashboard.settings.routingMode === "global-lock" ? "active" : ""}
                onClick={() => handleSwitchRoutingMode("global-lock")}
                disabled={Boolean(busyAction)}
              >
                <Globe size={12} /> 全局托管
              </button>
            </div>
            <button className="btn" onClick={handleManualRefresh} disabled={Boolean(busyAction)} title="强制刷新网卡状态与出口 IP">
              <RefreshCw size={13} className={busyAction === "refresh" ? "spin" : ""} /> 刷新
            </button>
            <button className="btn" onClick={() => setQrOpen(true)} title="显示 Wi-Fi 扫码连接二维码">
              <QrCode size={14} /> 扫码连网
            </button>
          </div>
        </div>

        {/* Key Info Strip: Wi-Fi Password + Exit IP + Active Node */}
        <div className="hero-meta-strip">
          <div className="meta-pill-box">
            <div className="meta-pill-content">
              <span className="meta-label">Wi-Fi 密码（手机直连免配代理）</span>
              <span className="meta-value mono">
                {showPass ? dashboard.hotspot.passphrase || dashboard.settings.passphrase : "•••••••••"}
              </span>
            </div>
            <div style={{ display: "flex", gap: 4 }}>
              <button className="btn icon-only" onClick={() => setShowPass((v) => !v)} title="显示/隐藏密码">
                {showPass ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
              <button className="btn icon-only" onClick={copyPassword} title="复制密码">
                <Copy size={13} />
              </button>
            </div>
          </div>

          <div className="meta-pill-box">
            <div className="meta-pill-content">
              <span className="meta-label">
                实测出口 IP {dashboard.exitInfo?.isDatacenter ? "· 机房 ASN" : ""}
              </span>
              <span className="meta-value mono">
                {dashboard.exitInfo?.ok
                  ? `${dashboard.exitInfo.ip} · ${dashboard.exitInfo.country} ${dashboard.exitInfo.city || ""}`
                  : dashboard.exitInfo?.error
                    ? "探测失败"
                    : "点击右侧探测"}
              </span>
            </div>
            <button
              className="btn icon-only"
              onClick={handleProbeExitIp}
              disabled={Boolean(busyAction)}
              title="立即重新探测出口 IP"
            >
              <RefreshCw size={13} className={busyAction === "probe" ? "spin" : ""} />
            </button>
          </div>

          <div className="meta-pill-box">
            <div className="meta-pill-content">
              <span className="meta-label">
                当前热点策略组 ({dashboard.clash.activeGroup})
              </span>
              <span className="meta-value">{activeRegionLabel}</span>
            </div>
            <button
              className="btn icon-only"
              onClick={handleRunAudit}
              disabled={Boolean(busyAction)}
              title="执行防泄露全面体检"
            >
              <Shield size={13} />
            </button>
          </div>
        </div>
      </section>

      {/* Region & Service Selector Card */}
      <section className="card">
        <div className="card-header">
          <div className="card-title">
            <Globe size={15} />
            <span>地区与服务快捷切换</span>
            <span className="badge muted">
              {dashboard.settings.ssidMode === "fixed" ? "热切换不断网" : "联动地区 SSID"}
            </span>
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              className="btn"
              onClick={() => handleTestRegion(activeRegion?.code, true)}
              disabled={Boolean(busyAction) || !dashboard.clash.online}
            >
              <Zap size={13} /> 优选当前区最快
            </button>
            <button
              className="btn"
              onClick={() => handleTestRegion(undefined, false)}
              disabled={Boolean(busyAction) || !dashboard.clash.online}
            >
              <Gauge size={13} className={busyAction === "test" ? "spin" : ""} /> 全区测速
            </button>
            {dashboard.regions.length > 4 && (
              <button className="btn" onClick={() => setShowAllRegions((v) => !v)}>
                {showAllRegions ? (
                  <>
                    <ChevronUp size={13} /> 收起
                  </>
                ) : (
                  <>
                    <ChevronDown size={13} /> 更多 ({dashboard.regions.length})
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        <div className="region-grid">
          {visibleRegions.map((rg) => {
            const tone = delayTone(rg.bestDelayMs);
            const isSwitchingThis = busyAction === `region:${rg.code}`;
            return (
              <button
                key={rg.code}
                className={`region-tile ${rg.isActive ? "active" : ""}`}
                onClick={() => handleSelectRegion(rg.code)}
                disabled={Boolean(busyAction) || !dashboard.clash.online}
              >
                <div className="region-tile-top">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <span className="region-flag">{rg.flag}</span>
                    <span className="region-name">{rg.nameZh}</span>
                  </span>
                  {isSwitchingThis ? (
                    <RefreshCw size={13} className="spin" />
                  ) : rg.isActive ? (
                    <Check size={14} color="var(--accent)" />
                  ) : null}
                </div>
                <div className="region-sub">
                  <span>{rg.nodes.length} 节点</span>
                  <span className={`badge ${tone}`}>
                    {rg.bestDelayMs !== null ? `${rg.bestDelayMs} ms` : "未测速"}
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        {/* Specific Nodes within Active Region */}
        {activeRegion && activeRegion.nodes.length > 0 && (
          <div className="node-picker-bar">
            <div className="node-chips">
              <span style={{ fontSize: 11.5, color: "var(--text-tertiary)", marginRight: 2 }}>
                {activeRegion.flag} 细选节点:
              </span>
              {activeRegion.nodes.map((node) => {
                const isSelected = node.name === dashboard.clash.activeNode;
                return (
                  <button
                    key={node.name}
                    className={`node-chip ${isSelected ? "active" : ""}`}
                    onClick={() => handleSelectNode(node.name)}
                    disabled={Boolean(busyAction) || !dashboard.clash.online}
                  >
                    <span>{node.name}</span>
                    {node.delayMs !== null && (
                      <span className="mono" style={{ opacity: isSelected ? 0.9 : 0.72, fontSize: 10.5 }}>
                        {node.delayMs}ms
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Monitoring Deck Tabs */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div className="segmented">
          <button className={activeTab === "monitor" ? "active" : ""} onClick={() => setActiveTab("monitor")}>
            <Activity size={13} /> 实时监控
          </button>
          <button className={activeTab === "connections" ? "active" : ""} onClick={() => setActiveTab("connections")}>
            <ListFilter size={13} /> 连接审计
            {dashboard.traffic.hotspotConnections > 0 && (
              <span className="badge info" style={{ padding: "0 5px" }}>
                {dashboard.traffic.hotspotConnections}
              </span>
            )}
          </button>
          <button className={activeTab === "audit" ? "active" : ""} onClick={() => setActiveTab("audit")}>
            <ShieldCheck size={13} /> 防泄露体检
            {dashboard.lastAudit && (
              <span
                className={`badge ${
                  dashboard.lastAudit.score >= 85 ? "good" : dashboard.lastAudit.score >= 65 ? "mid" : "bad"
                }`}
                style={{ padding: "0 5px" }}
              >
                {dashboard.lastAudit.score}
              </span>
            )}
          </button>
          <button className={activeTab === "settings" ? "active" : ""} onClick={() => setActiveTab("settings")}>
            <Settings size={13} /> 热点设置
          </button>
        </div>

        <button className="btn" onClick={handleCloseAllConnections} disabled={Boolean(busyAction)}>
          <Trash2 size={12} /> 清空旧连接
        </button>
      </div>

      {/* TAB 1: REAL-TIME MONITORING */}
      {activeTab === "monitor" && (
        <>
          <div className="monitor-grid">
            {/* Live Traffic Waveform */}
            <div className="card">
              <div className="card-header">
                <div className="card-title">
                  <Activity size={15} />
                  <span>实时吞吐与会话流量</span>
                </div>
                <span className="badge muted">
                  活跃连接 {dashboard.traffic.totalConnections}（热点 {dashboard.traffic.hotspotConnections}）
                </span>
              </div>

              <div className="stat-row">
                <div className="stat-mini">
                  <div className="stat-mini-label">实时下行</div>
                  <div className="stat-mini-value down">{formatSpeed(dashboard.traffic.currentDown)}</div>
                </div>
                <div className="stat-mini">
                  <div className="stat-mini-label">实时上行</div>
                  <div className="stat-mini-value up">{formatSpeed(dashboard.traffic.currentUp)}</div>
                </div>
                <div className="stat-mini">
                  <div className="stat-mini-label">本次会话累计</div>
                  <div className="stat-mini-value" style={{ fontSize: 12.5 }}>
                    ↓ {formatBytes(dashboard.traffic.sessionDown)} · ↑ {formatBytes(dashboard.traffic.sessionUp)}
                  </div>
                </div>
              </div>

              <TrafficChart
                history={dashboard.traffic.history}
                currentUp={dashboard.traffic.currentUp}
                currentDown={dashboard.traffic.currentDown}
              />
            </div>

            {/* Subscription Quota & System Health */}
            <div className="card" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 12 }}>
              <div>
                <div className="card-header">
                  <div className="card-title">
                    <HardDrive size={15} />
                    <span>订阅配额 · {dashboard.subscription?.profileName ?? "未检测到"}</span>
                  </div>
                  {dashboard.subscription?.daysRemaining !== null && dashboard.subscription && (
                    <span className="badge info">剩余 {dashboard.subscription.daysRemaining} 天</span>
                  )}
                </div>

                {dashboard.subscription ? (
                  <>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                      <span>
                        已用 <strong className="mono">{formatBytes(dashboard.subscription.usedBytes)}</strong> /{" "}
                        <span className="mono">{formatBytes(dashboard.subscription.totalBytes)}</span>
                      </span>
                      <span className="mono" style={{ color: "var(--text-tertiary)" }}>
                        {dashboard.subscription.usedPercent}%
                      </span>
                    </div>
                    <div className="progress-track">
                      <div
                        className="progress-fill"
                        style={{ width: `${Math.max(2, dashboard.subscription.usedPercent)}%` }}
                      />
                    </div>
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        fontSize: 11.5,
                        color: "var(--text-tertiary)",
                      }}
                    >
                      <span>剩余可用：{formatBytes(dashboard.subscription.remainingBytes)}</span>
                      <span>到期日期：{dashboard.subscription.expireDate ?? "-"}</span>
                    </div>
                  </>
                ) : (
                  <div className="empty-state">未从 Clash Verge 订阅中读取到流量配额信息</div>
                )}
              </div>

              {/* Compact Health Strip */}
              <div style={{ borderTop: "1px solid var(--border-secondary)", paddingTop: 10 }}>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>底层通道状态</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 11.5 }}>
                  <div className="meta-pill-box" style={{ padding: "6px 9px" }}>
                    <span>Mihomo TUN</span>
                    <span className={`badge ${dashboard.network.mihomoUp ? "good" : "bad"}`}>
                      {dashboard.network.mihomoUp ? dashboard.clash.tunStack : "离线"}
                    </span>
                  </div>
                  <div className="meta-pill-box" style={{ padding: "6px 9px" }}>
                    <span>热点 IPv6</span>
                    <span
                      className={`badge ${
                        dashboard.network.hotspotIpv6Disabled === true
                          ? "good"
                          : dashboard.network.hotspotIpv6Disabled === false
                            ? "bad"
                            : "muted"
                      }`}
                    >
                      {dashboard.network.hotspotIpv6Disabled === true
                        ? "已禁用"
                        : dashboard.network.hotspotIpv6Disabled === false
                          ? "泄露风险"
                          : "未开启"}
                    </span>
                  </div>
                  <div className="meta-pill-box" style={{ padding: "6px 9px" }}>
                    <span>NAT 服务</span>
                    <span
                      className={`badge ${
                        dashboard.network.sharedAccessStatus === "Running" &&
                        dashboard.network.icssvcStatus === "Running"
                          ? "good"
                          : "mid"
                      }`}
                    >
                      {dashboard.network.sharedAccessStatus === "Running" ? "正常" : dashboard.network.sharedAccessStatus}
                    </span>
                  </div>
                  <div className="meta-pill-box" style={{ padding: "6px 9px" }}>
                    <span>热点直连泄露</span>
                    <span className={`badge ${dashboard.traffic.directLeakCount === 0 ? "good" : "bad"}`}>
                      {dashboard.traffic.directLeakCount} 条
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Connected Devices Table */}
          <section className="card">
            <div className="card-header">
              <div className="card-title">
                <Smartphone size={15} />
                <span>已接入热点设备 ({dashboard.devices.length})</span>
              </div>
              <span style={{ fontSize: 11.5, color: "var(--text-tertiary)" }}>
                子网 192.168.137.0/24 · 点击铅笔图标可自定义设备备注
              </span>
            </div>

            {dashboard.devices.length === 0 ? (
              <div className="empty-state">
                {isOn
                  ? "暂无手机或其他设备接入热点，点击右上角「扫码连网」可快速连接。"
                  : "热点尚未启动，开启后将在此实时显示接入设备的 IP、MAC 与流量。"}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>设备备注 / IP</th>
                      <th>MAC 地址</th>
                      <th>活跃连接</th>
                      <th>流量 (↓ / ↑)</th>
                      <th>近期访问</th>
                      <th>防泄露</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dashboard.devices.map((dev) => (
                      <tr key={dev.ip} className={dev.directLeaks > 0 ? "leak-row" : ""}>
                        <td>
                          {editingMac === dev.mac ? (
                            <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                              <input
                                className="input"
                                style={{ height: 26, width: 120 }}
                                value={aliasDraft}
                                onChange={(e) => setAliasDraft(e.target.value)}
                                placeholder="输入备注名"
                                autoFocus
                              />
                              <button className="btn icon-only primary" onClick={() => handleSaveAlias(dev.mac)}>
                                <Check size={12} />
                              </button>
                              <button className="btn icon-only" onClick={() => setEditingMac(null)}>
                                <X size={12} />
                              </button>
                            </div>
                          ) : (
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              <div>
                                <div style={{ fontWeight: 600 }}>{dev.alias || "未命名设备"}</div>
                                <div className="mono" style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
                                  {dev.ip}
                                </div>
                              </div>
                              {dev.mac !== "-" && (
                                <button
                                  className="btn icon-only"
                                  style={{ width: 22, height: 22 }}
                                  onClick={() => {
                                    setEditingMac(dev.mac);
                                    setAliasDraft(dev.alias || "");
                                  }}
                                  title="编辑设备备注"
                                >
                                  <Edit3 size={11} />
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="mono" style={{ fontSize: 11.5 }}>
                          {dev.mac}
                        </td>
                        <td className="mono">{dev.activeConnections}</td>
                        <td className="mono" style={{ fontSize: 11.5 }}>
                          ↓ {formatBytes(dev.downloadBytes)} / ↑ {formatBytes(dev.uploadBytes)}
                        </td>
                        <td style={{ maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {dev.lastHosts.length > 0 ? dev.lastHosts.join(", ") : "-"}
                        </td>
                        <td>
                          {dev.directLeaks > 0 ? (
                            <span className="badge bad">直连泄露 {dev.directLeaks}</span>
                          ) : (
                            <span className="badge good">安全</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {/* TAB 2: LIVE CONNECTIONS AUDIT */}
      {activeTab === "connections" && (
        <section className="card">
          <div className="card-header">
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <div className="segmented">
                <button className={connFilter === "hotspot" ? "active" : ""} onClick={() => setConnFilter("hotspot")}>
                  仅热点设备 ({connectionsData?.hotspotTotal ?? dashboard.traffic.hotspotConnections})
                </button>
                <button className={connFilter === "leaks" ? "active" : ""} onClick={() => setConnFilter("leaks")}>
                  仅直连泄露 ({connectionsData?.leakTotal ?? dashboard.traffic.directLeakCount})
                </button>
                <button className={connFilter === "all" ? "active" : ""} onClick={() => setConnFilter("all")}>
                  全部连接 ({connectionsData?.total ?? dashboard.traffic.totalConnections})
                </button>
              </div>
              <input
                className="input"
                style={{ height: 30, width: 190 }}
                placeholder="筛选域名 / IP / 节点..."
                value={connSearch}
                onChange={(e) => setConnSearch(e.target.value)}
              />
            </div>

            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn" onClick={fetchConnections}>
                <RefreshCw size={12} /> 刷新
              </button>
              <button className="btn danger" onClick={handleCloseAllConnections} disabled={Boolean(busyAction)}>
                <Trash2 size={12} /> 断开全部
              </button>
            </div>
          </div>

          {!connectionsData || connectionsData.connections.length === 0 ? (
            <div className="empty-state">
              {connFilter === "hotspot"
                ? "当前没有来自 192.168.137.x 的活跃连接（若手机正在上网但此处为空，说明系统走 NAT 伪装源 IP，可切至「全部连接」查看或使用「全局托管模式」）。"
                : connFilter === "leaks"
                  ? "太棒了，当前 0 条直连泄露连接！"
                  : "当前暂无活跃连接"}
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>来源 IP / 进程</th>
                    <th>目标域名 / IP</th>
                    <th>协议</th>
                    <th>命中规则</th>
                    <th>出口链路</th>
                    <th>流量 (↓/↑)</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {connectionsData.connections.map((c) => (
                    <tr key={c.id} className={c.isDirectLeak ? "leak-row" : ""}>
                      <td>
                        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                          <span className="mono">{c.metadata.sourceIP}</span>
                          {c.isHotspotClient && <span className="badge info">热点</span>}
                        </div>
                        {c.metadata.process && (
                          <div style={{ fontSize: 11, color: "var(--text-tertiary)" }}>{c.metadata.process}</div>
                        )}
                      </td>
                      <td
                        className="mono"
                        style={{ maxWidth: 230, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                        title={`${c.metadata.host || c.metadata.destinationIP}:${c.metadata.destinationPort}`}
                      >
                        {c.metadata.host || c.metadata.destinationIP}:{c.metadata.destinationPort}
                      </td>
                      <td className="mono">{c.metadata.network.toUpperCase()}</td>
                      <td style={{ fontSize: 11.5 }}>{c.rule}</td>
                      <td>
                        <span className={`badge ${c.isDirectLeak ? "bad" : c.chains.includes("DIRECT") ? "muted" : "good"}`}>
                          {c.chains.join(" → ") || "-"}
                        </span>
                      </td>
                      <td className="mono" style={{ fontSize: 11 }}>
                        {formatBytes(c.download)} / {formatBytes(c.upload)}
                      </td>
                      <td>
                        <button
                          className="btn icon-only"
                          style={{ width: 24, height: 24 }}
                          onClick={() => handleCloseSingleConnection(c.id)}
                          title="断开此连接"
                        >
                          <X size={12} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* TAB 3: ANTI-LEAK AUDIT & ADMIN REPAIR */}
      {activeTab === "audit" && (
        <section className="card">
          <div className="audit-header">
            <div className="score-pill">
              <div className={`score-circle grade-${dashboard.lastAudit?.grade ?? "B"}`}>
                <span>{dashboard.lastAudit ? dashboard.lastAudit.score : "--"}</span>
                <span style={{ fontSize: 10, fontWeight: 700, marginTop: 1 }}>
                  {dashboard.lastAudit ? `${dashboard.lastAudit.grade} 级` : "未检"}
                </span>
              </div>
              <div>
                <div style={{ fontSize: 14, fontWeight: 700 }}>严风控防泄露综合体检</div>
                <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                  {dashboard.lastAudit
                    ? `上次体检：${new Date(dashboard.lastAudit.timestamp).toLocaleTimeString()} · 出口 ${dashboard.lastAudit.exitInfo.ip || "-"} (${dashboard.lastAudit.exitInfo.country || "-"})`
                    : "点击右侧按钮立即检测出口 IP、DNS、IPv6、转发与直连泄露"}
                </div>
              </div>
            </div>

            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button className="btn primary" onClick={handleRunAudit} disabled={Boolean(busyAction)}>
                <ShieldCheck size={14} className={busyAction === "audit" ? "spin" : ""} /> 立即全面体检
              </button>
              <button className="btn" onClick={() => handleAdminRepair(false)} disabled={Boolean(busyAction)}>
                <Wrench size={13} /> 一键管理员修复
              </button>
              <button className="btn danger" onClick={() => handleAdminRepair(true)} disabled={Boolean(busyAction)}>
                <RefreshCw size={13} /> 重置 NAT 并修复
              </button>
            </div>
          </div>

          {repairSummary && (
            <div
              className={`alert-banner ${repairSummary.ok ? "warning" : "danger"}`}
              style={{
                marginBottom: 12,
                background: repairSummary.ok ? "var(--success-bg)" : "var(--danger-bg)",
                color: repairSummary.ok ? "var(--success)" : "var(--danger)",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                <strong>{repairSummary.ok ? "管理员修复执行完成" : "管理员修复存在异常"}</strong>
                {repairSummary.actions.map((a, idx) => (
                  <span key={idx}>✓ {a}</span>
                ))}
                {repairSummary.errors.map((e, idx) => (
                  <span key={idx}>✗ {e}</span>
                ))}
              </div>
              <button className="btn icon-only" onClick={() => setRepairSummary(null)}>
                <X size={13} />
              </button>
            </div>
          )}

          {dashboard.lastAudit ? (
            <div className="audit-list">
              {dashboard.lastAudit.checks.map((item) => (
                <div key={item.id} className={`audit-item ${item.status}`}>
                  <div>
                    <div className="audit-item-title">{item.label}</div>
                    <div className="audit-item-detail">{item.detail}</div>
                    {item.fixHint && <div className="audit-item-fix">建议：{item.fixHint}</div>}
                  </div>
                  <span
                    className={`badge ${
                      item.status === "pass" ? "good" : item.status === "warn" ? "mid" : "bad"
                    }`}
                  >
                    {item.status === "pass" ? (
                      <>
                        <CheckCircle2 size={11} /> 通过
                      </>
                    ) : item.status === "warn" ? (
                      "提醒"
                    ) : (
                      "异常"
                    )}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state">尚未运行本次会话的防泄露体检，点击上方「立即全面体检」开始。</div>
          )}

          {/* Strict Risk Check Phone Hygiene Box */}
          <div
            style={{
              marginTop: 12,
              padding: "10px 12px",
              borderRadius: 10,
              background: "var(--bg-tertiary)",
              fontSize: 12,
              color: "var(--text-secondary)",
            }}
          >
            <strong style={{ color: "var(--text-primary)" }}>严风控手机端自查要点：</strong>
            <span style={{ marginLeft: 4 }}>
              ① 手机勿安装/开启任何 VPN 或手动 Wi-Fi 代理；② 手机时区与语言尽量对齐目标国家（当前出口时区{" "}
              <code className="mono">{dashboard.exitInfo?.timezone || "-"}</code>）；③ 遇 MCC/MNC 运营商校验时建议拔出本地 SIM 卡或开飞行模式再连 Wi-Fi；④ 手机端访问{" "}
              <code className="mono">ipleak.net</code> 复核 IP/DNS/WebRTC。
            </span>
          </div>
        </section>
      )}

      {/* TAB 4: HOTSPOT SETTINGS */}
      {activeTab === "settings" && (
        <section className="card">
          <div className="card-header">
            <div className="card-title">
              <Wifi size={15} />
              <span>热点参数与自动化策略</span>
            </div>
          </div>

          <form onSubmit={handleSaveSettings} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div className="form-grid">
              <div className="field">
                <label>切换地区时的热点名称 (SSID) 策略</label>
                <select
                  className="select"
                  value={formSsidMode}
                  onChange={(e) => setFormSsidMode(e.target.value as SsidMode)}
                >
                  <option value="fixed">固定热点名（切国家热切换，手机不断 Wi-Fi · 推荐）</option>
                  <option value="region">按地区自动改名（如 VPN-Hotspot-美国 / VPN-Hotspot-日本）</option>
                </select>
              </div>

              {formSsidMode === "fixed" ? (
                <div className="field">
                  <label>固定热点名称 (SSID)</label>
                  <input
                    className="input"
                    value={formFixedSsid}
                    onChange={(e) => setFormFixedSsid(e.target.value)}
                    placeholder="VPN-Hotspot"
                    maxLength={32}
                  />
                </div>
              ) : (
                <div className="field">
                  <label>地区热点名前缀（自动拼接 -美国 / -日本 / -新加坡）</label>
                  <input
                    className="input"
                    value={formSsidPrefix}
                    onChange={(e) => setFormSsidPrefix(e.target.value)}
                    placeholder="VPN-Hotspot"
                    maxLength={24}
                  />
                </div>
              )}

              <div className="field">
                <label>热点连接密码（至少 8 位）</label>
                <input
                  className="input mono"
                  value={formPassphrase}
                  onChange={(e) => setFormPassphrase(e.target.value)}
                  minLength={8}
                  maxLength={63}
                />
              </div>

              <div className="field">
                <label>Wi-Fi 频段（推荐 Auto 兼容性最佳）</label>
                <select
                  className="select"
                  value={formBand}
                  onChange={(e) => setFormBand(e.target.value as HotspotBand)}
                >
                  <option value="Auto">Auto（兼容最佳，避免 5 GHz 搜不到）</option>
                  <option value="2.4G">2.4 GHz（穿墙好、兼容性最高）</option>
                  <option value="5G">5 GHz（高速率，部分驱动需 WLAN 已连路由）</option>
                </select>
              </div>
            </div>

            <div className="switch-row">
              <div>
                <div style={{ fontWeight: 600 }}>切换地区后自动断开旧连接</div>
                <div style={{ fontSize: 11.5, color: "var(--text-tertiary)" }}>
                  避免手机 App 复用切换前的旧 IP 长连接，确保新地区 1 秒生效
                </div>
              </div>
              <input
                type="checkbox"
                checked={formAutoClose}
                onChange={(e) => setFormAutoClose(e.target.checked)}
                style={{ width: 16, height: 16, cursor: "pointer" }}
              />
            </div>

            <div className="switch-row">
              <div>
                <div style={{ fontWeight: 600 }}>关闭热点时自动还原电脑原 Clash 模式与节点</div>
                <div style={{ fontSize: 11.5, color: "var(--text-tertiary)" }}>
                  全局托管模式下关闭热点后，自动恢复热点开启前的 Rule 模式与 GLOBAL 节点
                </div>
              </div>
              <input
                type="checkbox"
                checked={formAutoRestore}
                onChange={(e) => setFormAutoRestore(e.target.checked)}
                style={{ width: 16, height: 16, cursor: "pointer" }}
              />
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="submit" className="btn primary" disabled={Boolean(busyAction)}>
                {busyAction === "save-settings" ? <RefreshCw size={13} className="spin" /> : <Check size={13} />}
                保存并立即应用
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Wi-Fi QR Code Modal */}
      <WifiQrModal
        open={qrOpen}
        ssid={dashboard.hotspot.ssid || dashboard.settings.fixedSsid}
        passphrase={dashboard.hotspot.passphrase || dashboard.settings.passphrase}
        regionLabel={activeRegionLabel}
        onClose={() => setQrOpen(false)}
      />

      {/* Toast Notification */}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
