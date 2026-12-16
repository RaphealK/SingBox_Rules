$ErrorActionPreference = 'Stop'

foreach ($platform in @('windows', 'linux', 'openwrt', 'android', 'iphone')) {
    $cfg = Get-Content -Raw -Encoding utf8 "$PSScriptRoot/../config/$platform.json" | ConvertFrom-Json
    $tun = $cfg.inbounds | Where-Object { $_.type -eq 'tun' -and $_.tag -eq 'tun-in' }
    $mobile = $platform -in @('android', 'iphone')
    $families = @($tun.address | ForEach-Object { [Net.IPAddress]::Parse(($_ -split '/', 2)[0]).AddressFamily })
    if ($families -notcontains 'InterNetwork' -or ($families -contains 'InterNetworkV6') -ne (-not $mobile)) {
        throw "$platform 的 TUN 地址族不符合平台要求"
    }
    $ipv6Reject = @($cfg.route.rules | Where-Object { $_.ip_version -eq 6 -and $_.action -eq 'reject' })
    if ($mobile) {
        $first = $cfg.route.rules[0]
        if ($ipv6Reject.Count -ne 1 -or $first -ne $ipv6Reject[0] -or
            @($first.PSObject.Properties.Name | Where-Object { $_ -notin @('ip_version', 'action', 'method', 'no_drop') }).Count -gt 0) {
            throw "$platform 首条路由应无条件拒绝 IPv6 流量"
        }
    } elseif ($ipv6Reject.Count -gt 0) {
        throw "$platform 双栈路由中出现 IPv6 拒绝规则"
    }

    $tsRoutes = @($cfg.route.rules | Where-Object { $_.outbound -eq 'tailscale-ep' })
    $tsScope = $cfg.route.rule_set | Where-Object { $_.tag -eq 'tailscale-private-networks' }
    if (-not $tsScope -or $tsRoutes.Count -ne 2 -or
        @($tsRoutes | Where-Object { $_.rule_set -ne 'tailscale-private-networks' }).Count -gt 0 -or
        $tsScope.rules[0].rules[0].ip_cidr -notcontains '100.64.0.0/10' -or
        $tsScope.rules[0].rules[0].ip_cidr -notcontains 'fc00::/7') {
        throw "$platform 缺少 Tailscale 组网目标范围约束"
    }

    if ($mobile) {
        $direct = $cfg.outbounds | Where-Object { $_.tag -eq '🎯 Direct' }
        if (-not $tun.strict_route -or $direct.domain_resolver -ne 'local' -or $direct.PSObject.Properties['strategy']) {
            throw "$platform 的移动端 TUN 或直连解析设置异常"
        }
    }
    Write-Host "[OK] $platform TUN 地址族、IPv6 路由与 Tailscale 地址限制" -ForegroundColor Green
}

$loon = Get-Content -Raw -Encoding utf8 "$PSScriptRoot/../config/loon_iphone.conf"
if ($loon -notmatch '(?m)^ip-mode = v4-only\s*$' -or $loon -notmatch '(?m)^ipv6-vif = off\s*$' -or
    $loon -notmatch '(?m)^Tailnet = [^\r\n]*,ip-mode=v4-only(?:,|\s*$)' -or $loon -match '(?m)^(?!\s*#).*\bIP-CIDR6,') {
    throw 'Loon 应仅启用 IPv4 并移除 IPv6 分流规则'
}
Write-Host '[OK] Loon TUN 与 Tailnet 仅启用 IPv4' -ForegroundColor Green
