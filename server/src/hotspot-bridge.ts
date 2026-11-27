import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { HotspotBand, HotspotStatus, NetworkInspection } from "./types.js";

const execFileAsync = promisify(execFile);
const NETWORK_CACHE_TTL_MS = 8000;

function encodeUtf8Base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function parseTrailingJson<T>(stdout: string): T {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("PowerShell 脚本返回为空");
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
        return JSON.parse(lines[i]) as T;
      }
    }
    throw new Error(`无法解析脚本 JSON 输出: ${trimmed.slice(0, 300)}`);
  }
}

export class HotspotBridge {
  private readonly scriptsDir: string;
  private readonly dataDir: string;
  private lastNetInspect: NetworkInspection | null = null;
  private lastNetInspectAt = 0;
  private netInspectInFlight: Promise<NetworkInspection> | null = null;

  constructor(pluginRoot: string, dataDir: string) {
    this.scriptsDir = path.join(pluginRoot, "server", "scripts");
    this.dataDir = dataDir;
  }

  invalidateNetworkCache(): void {
    this.lastNetInspectAt = 0;
  }

  private async runPsScript<T>(scriptName: string, extraArgs: string[], timeoutMs = 20000): Promise<T> {
    const scriptPath = path.join(this.scriptsDir, scriptName);
    const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...extraArgs];
    const { stdout } = await execFileAsync("powershell.exe", args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return parseTrailingJson<T>(stdout);
  }

  async getStatus(): Promise<HotspotStatus> {
    try {
      return await this.runPsScript<HotspotStatus>("hotspot-ctl.ps1", ["-Action", "status"], 15000);
    } catch (err) {
      return {
        ok: false,
        state: "Error",
        isOn: false,
        clientCount: 0,
        maxClientCount: 8,
        ssid: "",
        passphrase: "",
        band: "Auto",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async start(opts: { ssid?: string; passphrase?: string; band?: HotspotBand }): Promise<HotspotStatus> {
    const args = ["-Action", "start"];
    if (opts.ssid) args.push("-SsidBase64", encodeUtf8Base64(opts.ssid));
    if (opts.passphrase) args.push("-PassphraseBase64", encodeUtf8Base64(opts.passphrase));
    if (opts.band) args.push("-Band", opts.band);
    try {
      return await this.runPsScript<HotspotStatus>("hotspot-ctl.ps1", args, 25000);
    } finally {
      this.invalidateNetworkCache();
    }
  }

  async stop(): Promise<HotspotStatus> {
    try {
      return await this.runPsScript<HotspotStatus>("hotspot-ctl.ps1", ["-Action", "stop"], 15000);
    } finally {
      this.invalidateNetworkCache();
    }
  }

  async configure(opts: { ssid?: string; passphrase?: string; band?: HotspotBand }): Promise<HotspotStatus> {
    const args = ["-Action", "configure"];
    if (opts.ssid) args.push("-SsidBase64", encodeUtf8Base64(opts.ssid));
    if (opts.passphrase) args.push("-PassphraseBase64", encodeUtf8Base64(opts.passphrase));
    if (opts.band) args.push("-Band", opts.band);
    try {
      return await this.runPsScript<HotspotStatus>("hotspot-ctl.ps1", args, 25000);
    } finally {
      this.invalidateNetworkCache();
    }
  }

  async inspectNetwork(options?: { force?: boolean }): Promise<NetworkInspection> {
    const force = Boolean(options?.force);
    const now = Date.now();

    if (!force && this.lastNetInspect && now - this.lastNetInspectAt < NETWORK_CACHE_TTL_MS) {
      return this.lastNetInspect;
    }

    if (!force && this.netInspectInFlight) {
      return this.netInspectInFlight;
    }

    const runPromise = (async (): Promise<NetworkInspection> => {
      try {
        const fresh = await this.runPsScript<NetworkInspection>("net-inspect.ps1", [], 15000);
        if (fresh && fresh.ok) {
          this.lastNetInspect = fresh;
          this.lastNetInspectAt = Date.now();
          return fresh;
        }
        return this.lastNetInspect ?? fresh;
      } catch (err) {
        if (this.lastNetInspect) {
          return this.lastNetInspect;
        }
        return {
          ok: false,
          isAdmin: false,
          tethering: null,
          hotspotAdapter: null,
          mihomoAdapter: null,
          wlanAdapter: null,
          services: { icssvc: null, SharedAccess: null },
          firewall: { hotspotRulePresent: false, ruleName: "", profiles: [] },
          clients: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })();

    if (!force) {
      this.netInspectInFlight = runPromise;
      runPromise.finally(() => {
        if (this.netInspectInFlight === runPromise) {
          this.netInspectInFlight = null;
        }
      });
    }

    return runPromise;
  }

  async triggerAdminRepair(resetNat = false): Promise<{
    ok: boolean;
    actions: string[];
    errors: string[];
    error?: string;
  }> {
    const scriptPath = path.join(this.scriptsDir, "admin-repair.ps1");
    fs.mkdirSync(this.dataDir, { recursive: true });
    const resultPath = path.join(this.dataDir, "last-repair.json");
    try {
      if (fs.existsSync(resultPath)) fs.unlinkSync(resultPath);
    } catch {
      // ignore
    }

    const innerArgs = [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      `"${scriptPath}"`,
      "-ResultPath",
      `"${resultPath}"`,
    ];
    if (resetNat) innerArgs.push("-ResetNat");

    const launchCmd = [
      "$ErrorActionPreference = 'Stop'",
      `Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -ArgumentList '${innerArgs.join(" ").replace(/'/g, "''")}'`,
    ].join("; ");

    try {
      await execFileAsync("powershell.exe", ["-NoProfile", "-Command", launchCmd], {
        timeout: 45000,
        windowsHide: true,
      });

      this.invalidateNetworkCache();

      if (fs.existsSync(resultPath)) {
        const raw = fs.readFileSync(resultPath, "utf8").replace(/^\uFEFF/, "");
        return JSON.parse(raw) as { ok: boolean; actions: string[]; errors: string[] };
      }
      return {
        ok: false,
        actions: [],
        errors: ["管理员修复窗口已关闭，但未生成结果文件"],
        error: "No result file returned",
      };
    } catch (err) {
      this.invalidateNetworkCache();
      return {
        ok: false,
        actions: [],
        errors: [err instanceof Error ? err.message : String(err)],
        error: "用户取消了 UAC 授权或管理员修复超时",
      };
    }
  }
}
