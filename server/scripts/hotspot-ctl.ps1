<#
.SYNOPSIS
    Non-admin WinRT Windows Mobile Hotspot controller returning UTF-8 JSON.
    Prefers binding Tethering to the active Mihomo/Meta/Wintun TUN profile when available
    to prevent ICS/NAT conflicts with physical Ethernet adapters.
#>
param(
    [ValidateSet("status", "start", "stop", "configure")]
    [string]$Action = "status",
    [string]$Ssid = "",
    [string]$SsidBase64 = "",
    [string]$Passphrase = "",
    [string]$PassphraseBase64 = "",
    [ValidateSet("", "Auto", "2.4G", "5G")]
    [string]$Band = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Decode-Base64Utf8([string]$b64) {
    if ([string]::IsNullOrWhiteSpace($b64)) { return "" }
    return [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
}

if ($SsidBase64) { $Ssid = Decode-Base64Utf8 $SsidBase64 }
if ($PassphraseBase64) { $Passphrase = Decode-Base64Utf8 $PassphraseBase64 }

function Emit-Json($obj) {
    $obj | ConvertTo-Json -Compress -Depth 6
}

try {
    [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager, Windows.Networking.NetworkOperators, ContentType = WindowsRuntime] | Out-Null
    [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime] | Out-Null
    Add-Type -AssemblyName System.Runtime.WindowsRuntime

    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    $asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
    })[0]

    function Await-WinRtTask {
        param($WinRtTask, [Type]$ResultType)
        if ($ResultType) {
            $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
            $netTask.Wait(-1) | Out-Null
            return $netTask.Result
        } else {
            $netTask = $asTaskAction.Invoke($null, @($WinRtTask))
            $netTask.Wait(-1) | Out-Null
        }
    }

    function Map-BandToEnum([string]$b) {
        switch ($b) {
            "2.4G" { return [Windows.Networking.NetworkOperators.TetheringWiFiBand]::TwoPointFourGigahertz }
            "5G"   { return [Windows.Networking.NetworkOperators.TetheringWiFiBand]::FiveGigahertz }
            default { return [Windows.Networking.NetworkOperators.TetheringWiFiBand]::Auto }
        }
    }

    function Map-EnumToBand($enumVal) {
        switch ($enumVal.ToString()) {
            "TwoPointFourGigahertz" { return "2.4G" }
            "FiveGigahertz"         { return "5G" }
            default                 { return "Auto" }
        }
    }

    function Resolve-TetheringProfile {
        # Prefer the active Mihomo / Meta / Wintun TUN adapter profile so ICS binds to TUN
        # instead of colliding with physical Ethernet adapters.
        $tunAdapters = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
            $_.Status -eq "Up" -and (
                $_.Name -in @("Mihomo", "Meta") -or
                $_.InterfaceDescription -like "*Meta Tunnel*" -or
                $_.InterfaceDescription -like "*Wintun*"
            )
        })
        $tunGuids = @{}
        foreach ($nic in $tunAdapters) {
            if ($nic.InterfaceGuid) {
                $tunGuids[([string]$nic.InterfaceGuid).Trim('{}').ToLowerInvariant()] = $true
            }
        }

        try {
            $allProfiles = [Windows.Networking.Connectivity.NetworkInformation]::GetConnectionProfiles()
            foreach ($p in $allProfiles) {
                if (-not $p) { continue }
                $isTunProfile = $false
                if ($p.NetworkAdapter -and $p.NetworkAdapter.NetworkAdapterId) {
                    $pidStr = ([string]$p.NetworkAdapter.NetworkAdapterId).Trim('{}').ToLowerInvariant()
                    if ($tunGuids.ContainsKey($pidStr)) { $isTunProfile = $true }
                }
                if (-not $isTunProfile -and $p.ProfileName -and ($p.ProfileName -match '^(Mihomo|Meta)$|Meta Tunnel|Wintun')) {
                    $isTunProfile = $true
                }
                if ($isTunProfile) {
                    $cap = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::GetTetheringCapabilityFromConnectionProfile($p).ToString()
                    if ($cap -eq "Enabled") {
                        return $p
                    }
                }
            }
        } catch {}

        return [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()
    }

    $profile = Resolve-TetheringProfile
    if (-not $profile) {
        Emit-Json @{
            ok = $false
            error = "未检测到可用的互联网连接配置文件"
            state = "Unknown"
        }
        exit 0
    }

    $capability = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::GetTetheringCapabilityFromConnectionProfile($profile).ToString()
    $tm = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($profile)
    $cfg = $tm.GetCurrentAccessPointConfiguration()

    $operationStatus = "None"
    $operationError = ""

    if ($Action -eq "stop") {
        if ($tm.TetheringOperationalState -eq [Windows.Networking.NetworkOperators.TetheringOperationalState]::On) {
            $res = Await-WinRtTask ($tm.StopTetheringAsync()) ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult])
            $operationStatus = $res.Status.ToString()
            $operationError = [string]$res.AdditionalErrorMessage
        } else {
            $operationStatus = "AlreadyOff"
        }
    }
    elseif ($Action -eq "configure" -or $Action -eq "start") {
        $needUpdate = $false
        if ($Ssid -and $cfg.Ssid -ne $Ssid) {
            $cfg.Ssid = $Ssid
            $needUpdate = $true
        }
        if ($Passphrase) {
            if ($Passphrase.Length -lt 8) {
                throw "热点密码长度至少需要 8 位字符"
            }
            if ($cfg.Passphrase -ne $Passphrase) {
                $cfg.Passphrase = $Passphrase
                $needUpdate = $true
            }
        }
        if ($Band) {
            $targetBand = Map-BandToEnum $Band
            if ($cfg.Band -ne $targetBand) {
                $cfg.Band = $targetBand
                $needUpdate = $true
            }
        }

        $wasOn = ($tm.TetheringOperationalState -eq [Windows.Networking.NetworkOperators.TetheringOperationalState]::On)

        if ($needUpdate) {
            if ($wasOn) {
                $stopRes = Await-WinRtTask ($tm.StopTetheringAsync()) ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult])
                Start-Sleep -Milliseconds 600
            }
            Await-WinRtTask ($tm.ConfigureAccessPointAsync($cfg)) $null
            if ($Action -eq "start" -or $wasOn) {
                $startRes = Await-WinRtTask ($tm.StartTetheringAsync()) ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult])
                $operationStatus = $startRes.Status.ToString()
                $operationError = [string]$startRes.AdditionalErrorMessage
            } else {
                $operationStatus = "Configured"
            }
        }
        elseif ($Action -eq "start") {
            if (-not $wasOn) {
                $startRes = Await-WinRtTask ($tm.StartTetheringAsync()) ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult])
                $operationStatus = $startRes.Status.ToString()
                $operationError = [string]$startRes.AdditionalErrorMessage
            } else {
                $operationStatus = "AlreadyOn"
            }
        } else {
            $operationStatus = "Unchanged"
        }
    }

    $finalCfg = $tm.GetCurrentAccessPointConfiguration()
    $finalState = $tm.TetheringOperationalState.ToString()

    Emit-Json @{
        ok = ($operationStatus -notin @("Unknown", "OperationInProgress", "BluetoothDeviceOff", "WiFiDeviceOff", "EntitlementCheckTimeout", "EntitlementCheckFailure")) -and (-not $operationError)
        action = $Action
        operationStatus = $operationStatus
        operationError = $operationError
        capability = $capability
        state = $finalState
        isOn = ($finalState -eq "On")
        clientCount = [int]$tm.ClientCount
        maxClientCount = [int]$tm.MaxClientCount
        ssid = [string]$finalCfg.Ssid
        passphrase = [string]$finalCfg.Passphrase
        band = (Map-EnumToBand $finalCfg.Band)
        profileName = [string]$profile.ProfileName
    }
}
catch {
    Emit-Json @{
        ok = $false
        action = $Action
        error = $_.Exception.Message
        state = "Error"
    }
}
