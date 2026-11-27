# AntiGravity VPN 热点控制台（`vpn-hotspot`）

> 一个运行在 **Google AntiGravity** 内的原生 **MCP App 插件**，面向 Windows 10/11 + Clash Verge Rev（Mihomo TUN）场景，提供 **一键启停 Wi-Fi 移动热点、秒切美国/日本/新加坡等国家节点、实时流量波形监控、接入设备审计与严风控防泄露体检**。

## 核心功能

- **一键启停与扫码直连**
  - 免管理员弹窗（WinRT `NetworkOperatorTetheringManager`）控制 Windows 移动热点启停、密码与频段（`Auto` / `2.4G` / `5G`）。
  - 内置离线生成的 **Wi-Fi 二维码**，手机相机一扫即连，手机端无需安装任何代理软件或配置系统代理。
- **多地区快捷切换 & 延迟优选**
  - 自动解析 Clash Verge 订阅中的全部可用节点并按地区分组（🇺🇸 美国、🇯🇵 日本、🇸🇬 新加坡、🇭🇰 香港、🇹🇼 台湾、🇰🇷 韩国、🇬🇧 英国、🇫🇷 法国、🇹🇷 土耳其等）。
  - 支持 **固定热点名热切**（切国家不断开手机 Wi-Fi，自动清理旧连接 1 秒生效）与 **按地区自动改名**（如 `VPN-Hotspot-美国` / `VPN-Hotspot-日本`）。
  - 一键并发测速并自动优选当前地区延迟最低节点。
- **双分流架构**
  - **独立分流模式（默认）**：配合 `Hotspot` 策略组与 `SRC-IP-CIDR,192.168.137.0/24,Hotspot`，仅热点设备 100% 走目标国家，**电脑本体继续保持 `Rule` 分流不受影响**。
  - **全局托管模式**：启动热点时自动保存电脑原代理快照并切 `Global`，关闭热点时一键还原。
- **全方位实时监控与防泄露体检**
  - **60 秒实时上下行波形图** + 本次会话累计流量 + Clash 订阅剩余流量进度条与到期倒计时。
  - **接入设备监控**：实时扫描 `192.168.137.0/24` 客户端 IP/MAC、活跃连接数与流量，支持自定义设备备注名。
  - **实时连接审计 & 红灯告警**：按热点设备/直连泄露筛选实时连接；一旦检测到热点流量命中 `DIRECT`，立即顶部红灯告警并支持一键切断旧连接。
  - **7 维严风控体检与一键管理员修复**：实测出口 IP / 国家归属 / 机房 ASN 提示 / DNS 防泄露 / 热点 IPv6 禁用 / Windows NAT 与转发健康度，发现异常时一键拉起 UAC 执行自愈。
- **AntiGravity 三入口联动**
  - 左侧导航栏全页应用：**「VPN 热点」**
  - 右侧辅助面板 `+` 菜单：**「VPN 热点控制台」**
  - 自然语言对话直接控制（内置 `SKILL.md` 与 6 个模型工具 + 7 个界面专用工具）

---

## 快速安装（开箱即用，无需编译）

仓库已包含预编译的 `server/dist/index.mjs` 与单文件 `ui/dist/index.html`，克隆或解压到 AntiGravity 插件目录即可自动生效：

### 方式一：Git 一键克隆（推荐）

```powershell
git clone https://github.com/Samtsirhc/antigravity-vpn-hotspot.git "$env:USERPROFILE\.gemini\config\plugins\vpn-hotspot"
```

### 方式二：下载 Release 压缩包

从 [Releases](https://github.com/Samtsirhc/antigravity-vpn-hotspot/releases) 下载最新版本的 `vpn-hotspot-v*.zip`（例如 `vpn-hotspot-v1.0.1.zip`），解压到：

```text
C:\Users\<你的用户名>\.gemini\config\plugins\vpn-hotspot\
```

确保该目录下直接包含 `plugin.json` 和 `mcp_config.json`，AntiGravity 会自动热加载插件（无需重启）。

---

## 环境前提（一次性配置）

1. **系统与运行时**：Windows 10/11（具备无线网卡且支持移动热点）+ Node.js `>= 20`。
2. **Clash Verge Rev 设置**：
   - 开启 **虚拟网卡模式（TUN 模式）**（推荐 `gVisor` 协议栈）与 **允许局域网连接（`allow-lan: true`）**。
   - 在 Clash Verge 设置中开启 **外部控制（External Controller，默认 `127.0.0.1:9097`）**。
   - （推荐）将 [templates/clash-verge-script.js](./templates/clash-verge-script.js) 合并到 Clash Verge 的 **全局扩展脚本**，以启用 `Hotspot` 独立分流组、防国内 DNS 泄露及本地出口探测口 `127.0.0.1:17897`。

---

## 项目结构

```text
.
├── plugin.json                  # AntiGravity 插件清单
├── mcp_config.json              # MCP Server 启动配置
├── assets/logo.svg              # 深浅主题通用插件图标
├── skills/vpn-hotspot/SKILL.md  # Agent 对话操作指南
├── templates/
│   └── clash-verge-script.js    # Clash Verge 独立热点分流与防泄露脚本模板
├── server/                      # Node.js + TypeScript MCP Server
│   ├── src/                     # 核心源码（Mihomo API、WinRT 桥接、防泄露审计、状态持久化）
│   ├── scripts/                 # PowerShell 系统脚本（免管理员热点控制 + 巡检 + 单次 UAC 修复）
│   └── dist/index.mjs           # 预编译单文件产物
└── ui/                          # React + Vite + @modelcontextprotocol/ext-apps
    ├── src/                     # 控制台界面源码
    └── dist/index.html          # 预编译单文件 MCP App HTML
```

---

## 本地开发与自行构建

```powershell
# 1. 构建 MCP Server
cd server
npm install --include=dev
npm run typecheck
npm run build

# 2. 构建单文件 MCP App UI
cd ..\ui
npm install --include=dev
npm run typecheck
npm run build
```

---

## License

[MIT](./LICENSE)
