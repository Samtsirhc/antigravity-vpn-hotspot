import fs from "node:fs";
import path from "node:path";
import type { ClashSnapshot, PersistedState, PluginSettings } from "./types.js";

const DEFAULT_SETTINGS: PluginSettings = {
  ssidMode: "fixed",
  fixedSsid: "VPN-Hotspot",
  ssidPrefix: "VPN-Hotspot",
  passphrase: "ChangeMe1234",
  band: "Auto",
  routingMode: "hotspot-split",
  autoCloseConnectionsOnSwitch: true,
  autoRestoreOnStop: true,
  preferredNodeByRegion: {},
  deviceAliases: {},
};

const DEFAULT_STATE: PersistedState = {
  settings: { ...DEFAULT_SETTINGS },
  snapshotBeforeHotspot: null,
  session: {
    startedAt: null,
    regionCode: null,
    nodeName: null,
    uploadBytes: 0,
    downloadBytes: 0,
  },
};

export class StateStore {
  private readonly filePath: string;
  private state: PersistedState;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, "state.json");
    this.state = this.load();
  }

  private load(): PersistedState {
    try {
      if (!fs.existsSync(this.filePath)) {
        return structuredClone(DEFAULT_STATE);
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      return {
        settings: {
          ...DEFAULT_SETTINGS,
          ...(parsed.settings ?? {}),
          preferredNodeByRegion: {
            ...DEFAULT_SETTINGS.preferredNodeByRegion,
            ...(parsed.settings?.preferredNodeByRegion ?? {}),
          },
          deviceAliases: {
            ...(parsed.settings?.deviceAliases ?? {}),
          },
        },
        snapshotBeforeHotspot: parsed.snapshotBeforeHotspot ?? null,
        session: {
          ...DEFAULT_STATE.session,
          ...(parsed.session ?? {}),
        },
      };
    } catch {
      return structuredClone(DEFAULT_STATE);
    }
  }

  private save(): void {
    try {
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Fallback direct write
      try {
        fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), "utf8");
      } catch {
        // Ignore persistence failures
      }
    }
  }

  getState(): PersistedState {
    return this.state;
  }

  getSettings(): PluginSettings {
    return this.state.settings;
  }

  updateSettings(patch: Partial<PluginSettings>): PluginSettings {
    this.state.settings = {
      ...this.state.settings,
      ...patch,
      preferredNodeByRegion: {
        ...this.state.settings.preferredNodeByRegion,
        ...(patch.preferredNodeByRegion ?? {}),
      },
      deviceAliases: {
        ...this.state.settings.deviceAliases,
        ...(patch.deviceAliases ?? {}),
      },
    };
    this.save();
    return this.state.settings;
  }

  setPreferredNode(regionCode: string, nodeName: string): void {
    this.state.settings.preferredNodeByRegion[regionCode] = nodeName;
    this.save();
  }

  setDeviceAlias(mac: string, alias: string): void {
    const key = mac.trim().toUpperCase();
    if (!alias.trim()) {
      delete this.state.settings.deviceAliases[key];
    } else {
      this.state.settings.deviceAliases[key] = alias.trim();
    }
    this.save();
  }

  setSnapshot(snapshot: ClashSnapshot | null): void {
    this.state.snapshotBeforeHotspot = snapshot;
    this.save();
  }

  getSnapshot(): ClashSnapshot | null {
    return this.state.snapshotBeforeHotspot;
  }

  startSession(regionCode: string | null, nodeName: string | null): void {
    if (!this.state.session.startedAt) {
      this.state.session = {
        startedAt: new Date().toISOString(),
        regionCode,
        nodeName,
        uploadBytes: 0,
        downloadBytes: 0,
      };
    } else {
      this.state.session.regionCode = regionCode;
      this.state.session.nodeName = nodeName;
    }
    this.save();
  }

  updateSessionTarget(regionCode: string | null, nodeName: string | null): void {
    this.state.session.regionCode = regionCode;
    this.state.session.nodeName = nodeName;
    this.save();
  }

  addSessionTraffic(upDelta: number, downDelta: number): void {
    if (!this.state.session.startedAt) return;
    this.state.session.uploadBytes += Math.max(0, upDelta);
    this.state.session.downloadBytes += Math.max(0, downDelta);
  }

  resetSession(): void {
    this.state.session = {
      startedAt: null,
      regionCode: null,
      nodeName: null,
      uploadBytes: 0,
      downloadBytes: 0,
    };
    this.save();
  }
}
