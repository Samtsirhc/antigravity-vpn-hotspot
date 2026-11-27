<#
.SYNOPSIS
    Elevated one-click Windows hotspot network repair script (IPv6 anti-leak, IPv4 forwarding,
    Mihomo Private/Domain profile, Firewall, optional SharedAccess/icssvc reset).
    Supports Wi-Fi 7 HBS adapters via 192.168.137.1 lookup and enterprise domain environments.
#>
param(
    [switch]$ResetNat,
    [string]$ResultPath = ""
)

$ErrorActionPreference = "Continue"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$actions = @()
$errors = @()

function Add-Action([string]$msg) { $script:actions += $msg }
function Add-Err([string]$msg) { $script:errors += $msg }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    $errObj = @{ ok = $false; error = "需要管理员权限执行修复"; actions = @(); errors = @("Not elevated") }
    if ($ResultPath) {
        $errObj | ConvertTo-Json -Compress -Depth 5 | Set-Content -Path $ResultPath -Encoding UTF8
    }
    $errObj | ConvertTo-Json -Compress -Depth 5
    exit 1
}

try {
    # 1. Optional NAT / Hotspot service reset
    if ($ResetNat) {
        try {
            Restart-Service SharedAccess -Force -ErrorAction Stop
            Restart-Service icssvc -Force -ErrorAction Stop
            Start-Sleep -Seconds 2
            Add-Action "已重启 SharedAccess 与 icssvc 共享服务"
        } catch {
            Add-Err "重启共享服务失败: $($_.Exception.Message)"
        }
    }

    # 2. Mihomo / Meta / Wintun profile -> Private (skip if already Private or DomainAuthenticated) + IPv4 forwarding
    $mihomo = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
        $_.Status -eq "Up" -and (
            $_.Name -in @("Mihomo", "Meta") -or
            $_.InterfaceDescription -like "*Meta Tunnel*" -or
            $_.InterfaceDescription -like "*Wintun*"
        )
    } | Select-Object -First 1
    if (-not $mihomo) {
        $mihomo = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
            $_.Name -in @("Mihomo", "Meta") -or
            $_.InterfaceDescription -like "*Meta Tunnel*" -or
            $_.InterfaceDescription -like "*Wintun*"
        } | Select-Object -First 1
    }

    if ($mihomo) {
        try {
            $mProf = Get-NetConnectionProfile -InterfaceIndex $mihomo.ifIndex -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($mProf -and $mProf.NetworkCategory -in @("Private", "DomainAuthenticated")) {
                Add-Action "Mihomo 网卡 ($($mihomo.Name)) 网络配置已为 $($mProf.NetworkCategory)（可信网络）"
            } else {
                Set-NetConnectionProfile -InterfaceIndex $mihomo.ifIndex -NetworkCategory Private -ErrorAction Stop
                Add-Action "已将 Mihomo 网卡 ($($mihomo.Name)) 网络配置设为 Private"
            }
        } catch {
            Add-Err "设置 Mihomo Private 失败: $($_.Exception.Message)"
        }
        try {
            Set-NetIPInterface -InterfaceIndex $mihomo.ifIndex -AddressFamily IPv4 -Forwarding Enabled -ErrorAction Stop
            Add-Action "已确认 Mihomo 网卡 ($($mihomo.Name)) 启用 IPv4 转发"
        } catch {
            Add-Err "设置 Mihomo IPv4 转发失败: $($_.Exception.Message)"
        }
    } else {
        Add-Err "未检测到 Mihomo / Meta 虚拟网卡，请确认 Clash Verge 已开启 TUN 模式"
    }

    # 3. Hotspot virtual adapter: lookup via 192.168.137.1 first (supports Wi-Fi 7 HBS / Qualcomm FastConnect 7800),
    # then fall back to Microsoft Wi-Fi Direct Virtual Adapter
    $hotspot = $null
    $hotspotIpObj = Get-NetIPAddress -IPAddress "192.168.137.1" -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($hotspotIpObj) {
        $hotspot = Get-NetAdapter -InterfaceIndex $hotspotIpObj.InterfaceIndex -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if (-not $hotspot) {
        $hotspot = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
            $_.InterfaceDescription -like "*Microsoft Wi-Fi Direct Virtual Adapter*" -and $_.Status -eq "Up"
        } | Select-Object -First 1
    }
    if (-not $hotspot) {
        $hotspot = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
            $_.InterfaceDescription -like "*Microsoft Wi-Fi Direct Virtual Adapter*"
        } | Select-Object -First 1
    }

    if ($hotspot) {
        try {
            Disable-NetAdapterBinding -Name $hotspot.Name -ComponentID ms_tcpip6 -ErrorAction Stop
            Add-Action "已禁用热点网卡 ($($hotspot.Name)) 的 IPv6 绑定以防止泄露"
        } catch {
            Add-Err "禁用热点 IPv6 失败: $($_.Exception.Message)"
        }
        try {
            Set-NetIPInterface -InterfaceIndex $hotspot.ifIndex -AddressFamily IPv4 -Forwarding Enabled -ErrorAction Stop
            Add-Action "已启用热点网卡 ($($hotspot.Name)) 的 IPv4 转发（支持 192.168.137.0/24 独立分流）"
        } catch {
            Add-Err "启用热点 IPv4 转发失败: $($_.Exception.Message)"
        }
    } else {
        Add-Err "未检测到热点虚拟网卡（请先开启一次热点再执行修复）"
    }

    # 4. Firewall allow rule for hotspot subnet
    try {
        $ruleName = "Allow-VPN-Hotspot"
        $existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
        if (-not $existing) {
            New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -RemoteAddress 192.168.137.0/24 -Action Allow -Profile Any -ErrorAction Stop | Out-Null
            Add-Action "已添加防火墙放行规则 (${ruleName}: 192.168.137.0/24)"
        } else {
            Enable-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Out-Null
            Add-Action "防火墙放行规则 (${ruleName}) 已就绪"
        }
    } catch {
        Add-Err "配置防火墙规则失败: $($_.Exception.Message)"
    }
}
catch {
    Add-Err "修复过程异常: $($_.Exception.Message)"
}

$output = @{
    ok = ($errors.Count -eq 0)
    timestamp = (Get-Date).ToString("o")
    actions = $actions
    errors = $errors
}
$json = $output | ConvertTo-Json -Compress -Depth 5
if ($ResultPath) {
    $json | Set-Content -Path $ResultPath -Encoding UTF8
}
$json
