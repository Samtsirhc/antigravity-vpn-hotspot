---
name: vpn-hotspot
description: Control and monitor the Windows VPN Mobile Hotspot routed through Clash Verge / Mihomo. Use when the user asks to start or stop the hotspot, switch VPN regions/nodes (US, Japan, Singapore, Hong Kong, etc.), test latency, inspect connected devices or live traffic, or run an anti-leak audit for strict verification checks.
---

# VPN Hotspot Console (`vpn-hotspot`)

This plugin controls the host PC's Windows Mobile Hotspot (`192.168.137.0/24`) paired with Clash Verge / Mihomo TUN mode so connected mobile devices operate cleanly inside the selected country VPN without configuring any proxy on the phone.

## Routing Modes

1. **`hotspot-split` (default / recommended)**: Keeps the PC in Clash `rule` mode while routing hotspot subnet (`192.168.137.0/24`) traffic through the dedicated `Hotspot` selector group (`SRC-IP-CIDR,192.168.137.0/24,Hotspot`). PC domestic apps, Steam, and AntiGravity remain unaffected.
2. **`global-lock` (strict fallback)**: Snapshots the PC's current Clash mode & `GLOBAL` node, switches Clash to `global` mode locked onto the target region node, and automatically restores the snapshot when the hotspot stops.

## Tool Workflow

- **Open dashboard / inspect everything**: Call `open_hotspot_console` (opens/updates the interactive side pane or global dashboard).
- **Start hotspot**: Call `start_hotspot` with optional `region` (e.g. `US`, `JP`, `SG`, `HK`, `TW`, `KR`, `UK`, `FR`, `TR`), `node` (exact node name), `autoFastest` (true to pick lowest-latency node in that region), `routingMode`, `ssid`, `passphrase`, `band`.
- **Switch country/node on the fly**: Call `switch_vpn_region` with `region` or `node`. By default it hot-switches the VPN node and flushes stale connections (`closeOldConnections: true`) without disconnecting the phone's Wi-Fi; pass `renameSsid: true` if the user wants region-suffixed naming (e.g. `VPN-Hotspot-美国` / `VPN-Hotspot-日本` / `VPN-Hotspot-新加坡`).
- **Latency benchmark**: Call `test_region_latency` to test all nodes in one region or across favorite regions.
- **Anti-leak & strict-check audit**: Call `run_leak_audit` to check real exit IP / country / ASN, IPv6 leak state, DNS configuration, `Mihomo` TUN & `SharedAccess` health, and live `DIRECT` leaks on hotspot clients.
- **Stop hotspot**: Call `stop_hotspot` (automatically restores previous Clash mode if `global-lock` was active).

## Troubleshooting Strict Verification / No Internet on Phone

- If the phone connects to Wi-Fi but reports "No Internet", run `run_leak_audit` first:
  - Verify `allow-lan: true`, `tun.enable: true`, `tun.stack: gvisor`, `SharedAccess` & `icssvc` are running, and `Forwarding` is enabled on the hotspot virtual adapter.
  - If `Forwarding` is disabled, IPv6 is enabled on the hotspot adapter, or NAT is stuck, guide the user to click **一键管理员修复** in the dashboard (triggers a single UAC elevation for `admin-repair.ps1`).
  - If a phone's traffic still hits `DIRECT` under `hotspot-split` (due to Windows ICS SNAT), switch `routingMode` to `global-lock`.
- Remind the user about phone-side hygiene for strict risk checks: match phone timezone/language to target country, remove local SIM or use airplane mode + Wi-Fi, disable precise GPS location for the target app, and note if the node uses a data-center ASN (e.g. OVH).
