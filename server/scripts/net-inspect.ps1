<#
.SYNOPSIS
    Non-admin Windows network, adapter, ARP clients, and hotspot service inspector returning UTF-8 JSON.
#>
$ErrorActionPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

    # Hotspot virtual adapter
    $hotspotNic = Get-NetAdapter | Where-Object {
        $_.InterfaceDescription -like "*Microsoft Wi-Fi Direct Virtual Adapter*" -and $_.Status -eq "Up"
    } | Select-Object -First 1
    if (-not $hotspotNic) {
        $hotspotNic = Get-NetAdapter | Where-Object {
            $_.InterfaceDescription -like "*Microsoft Wi-Fi Direct Virtual Adapter*"
        } | Select-Object -First 1
    }

    $hotspotInfo = $null
    $clients = @()
    if ($hotspotNic) {
        $hIp = (Get-NetIPAddress -InterfaceIndex $hotspotNic.ifIndex -AddressFamily IPv4 | Select-Object -First 1).IPAddress
        $hIpv6Binding = Get-NetAdapterBinding -Name $hotspotNic.Name -ComponentID ms_tcpip6
        $hIpIf = Get-NetIPInterface -InterfaceIndex $hotspotNic.ifIndex -AddressFamily IPv4 | Select-Object -First 1

        $hotspotInfo = @{
            name = [string]$hotspotNic.Name
            description = [string]$hotspotNic.InterfaceDescription
            ifIndex = [int]$hotspotNic.ifIndex
            status = [string]$hotspotNic.Status
            linkSpeed = [string]$hotspotNic.LinkSpeed
            ipAddress = [string]$hIp
            ipv6Enabled = if ($hIpv6Binding) { [bool]$hIpv6Binding.Enabled } else { $null }
            forwarding = if ($hIpIf) { [string]$hIpIf.Forwarding } else { "Unknown" }
        }

        if ($hotspotNic.Status -eq "Up") {
            $neighbors = Get-NetNeighbor -InterfaceIndex $hotspotNic.ifIndex -AddressFamily IPv4 | Where-Object {
                $_.IPAddress -like "192.168.137.*" -and
                $_.IPAddress -ne "192.168.137.1" -and
                $_.IPAddress -ne "192.168.137.255" -and
                $_.LinkLayerAddress -and
                $_.LinkLayerAddress -ne "00-00-00-00-00-00" -and
                $_.State -ne "Unreachable"
            }
            foreach ($n in $neighbors) {
                $clients += @{
                    ip = [string]$n.IPAddress
                    mac = ([string]$n.LinkLayerAddress).ToUpper()
                    state = [string]$n.State
                }
            }
        }
    }

    # Mihomo TUN adapter
    $mihomoNic = Get-NetAdapter | Where-Object {
        $_.Name -eq "Mihomo" -or $_.InterfaceDescription -like "*Meta Tunnel*" -or $_.InterfaceDescription -like "*Wintun*"
    } | Select-Object -First 1

    $mihomoInfo = $null
    if ($mihomoNic) {
        $mIp = (Get-NetIPAddress -InterfaceIndex $mihomoNic.ifIndex -AddressFamily IPv4 | Select-Object -First 1).IPAddress
        $mIpIf = Get-NetIPInterface -InterfaceIndex $mihomoNic.ifIndex -AddressFamily IPv4 | Select-Object -First 1
        $mProf = Get-NetConnectionProfile -InterfaceIndex $mihomoNic.ifIndex | Select-Object -First 1

        $mihomoInfo = @{
            name = [string]$mihomoNic.Name
            description = [string]$mihomoNic.InterfaceDescription
            ifIndex = [int]$mihomoNic.ifIndex
            status = [string]$mihomoNic.Status
            ipAddress = [string]$mIp
            forwarding = if ($mIpIf) { [string]$mIpIf.Forwarding } else { "Unknown" }
            networkCategory = if ($mProf) { [string]$mProf.NetworkCategory } else { "Unknown" }
            ipv4Connectivity = if ($mProf) { [string]$mProf.IPv4Connectivity } else { "Unknown" }
        }
    }

    # WLAN physical radio
    $wlanNic = Get-NetAdapter -Name "WLAN" | Select-Object -First 1
    $wlanInfo = if ($wlanNic) {
        @{
            name = [string]$wlanNic.Name
            description = [string]$wlanNic.InterfaceDescription
            status = [string]$wlanNic.Status
        }
    } else { $null }

    # Services
    $icssvc = Get-Service -Name "icssvc"
    $sharedAccess = Get-Service -Name "SharedAccess"

    # Firewall rule check
    $fwRule = Get-NetFirewallRule | Where-Object {
        ($_.DisplayName -eq "Allow-VPN-Hotspot" -or $_.DisplayName -like "Allow-*-Hotspot") -and $_.Enabled -eq "True"
    } | Select-Object -First 1
    $fwProfiles = Get-NetFirewallProfile | ForEach-Object {
        @{ name = [string]$_.Name; enabled = [bool]$_.Enabled }
    }

    # WinRT Hotspot quick summary
    $tethering = $null
    try {
        [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager, Windows.Networking.NetworkOperators, ContentType = WindowsRuntime] | Out-Null
        [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime] | Out-Null
        $profile = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()
        if ($profile) {
            $tm = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($profile)
            $cfg = $tm.GetCurrentAccessPointConfiguration()
            $bandMap = switch ($cfg.Band.ToString()) {
                "TwoPointFourGigahertz" { "2.4G" }
                "FiveGigahertz" { "5G" }
                default { "Auto" }
            }
            $tethering = @{
                state = [string]$tm.TetheringOperationalState
                isOn = ($tm.TetheringOperationalState.ToString() -eq "On")
                clientCount = [int]$tm.ClientCount
                maxClientCount = [int]$tm.MaxClientCount
                ssid = [string]$cfg.Ssid
                passphrase = [string]$cfg.Passphrase
                band = $bandMap
            }
        }
    } catch {}

    $result = @{
        ok = $true
        isAdmin = [bool]$isAdmin
        tethering = $tethering
        hotspotAdapter = $hotspotInfo
        mihomoAdapter = $mihomoInfo
        wlanAdapter = $wlanInfo
        services = @{
            icssvc = if ($icssvc) { @{ status = [string]$icssvc.Status; startType = [string]$icssvc.StartType } } else { $null }
            SharedAccess = if ($sharedAccess) { @{ status = [string]$sharedAccess.Status; startType = [string]$sharedAccess.StartType } } else { $null }
        }
        firewall = @{
            hotspotRulePresent = [bool]$fwRule
            ruleName = if ($fwRule) { [string]$fwRule.DisplayName } else { "" }
            profiles = @($fwProfiles)
        }
        clients = @($clients)
    }

    $result | ConvertTo-Json -Compress -Depth 6
}
catch {
    @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
}
