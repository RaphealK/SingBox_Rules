$ErrorActionPreference = 'Stop'

foreach ($platform in @('windows', 'linux', 'openwrt', 'android', 'iphone')) {
    $cfg = Get-Content -Raw -Encoding utf8 "$PSScriptRoot/../config/$platform.json" | ConvertFrom-Json
    $tun = $cfg.inbounds | Where-Object { $_.type -eq 'tun' -and $_.tag -eq 'tun-in' }
    $families = @($tun.address | ForEach-Object { [Net.IPAddress]::Parse(($_ -split '/', 2)[0]).AddressFamily })
    if ($families -notcontains 'InterNetwork' -or $families -notcontains 'InterNetworkV6') {
        throw "$platform 缺少 IPv4 或 IPv6 TUN 地址"
    }
    if (@($cfg.route.rules | Where-Object { $_.ip_version -eq 6 -and $_.action -eq 'reject' }).Count -gt 0) {
        throw "$platform 仍包含旧的 IPv6 拒绝规则"
    }

    $tsRoutes = @($cfg.route.rules | Where-Object { $_.outbound -eq 'tailscale-ep' })
    $tsScope = $cfg.route.rule_set | Where-Object { $_.tag -eq 'tailscale-private-networks' }
    if (-not $tsScope -or $tsRoutes.Count -ne 2 -or
        @($tsRoutes | Where-Object { $_.rule_set -ne 'tailscale-private-networks' }).Count -gt 0 -or
        $tsScope.rules[0].rules[0].ip_cidr -notcontains '100.64.0.0/10' -or
        $tsScope.rules[0].rules[0].ip_cidr -notcontains 'fc00::/7') {
        throw "$platform 缺少 Tailscale 组网目标范围约束"
    }

    if ($platform -in @('android', 'iphone')) {
        $direct = $cfg.outbounds | Where-Object { $_.tag -eq '🎯 Direct' }
        if (-not $tun.strict_route -or $direct.domain_resolver -ne 'local' -or $direct.PSObject.Properties['strategy']) {
            throw "$platform 的移动端 TUN 或直连解析设置异常"
        }
    }
    Write-Host "[OK] $platform TUN 双栈与 Tailscale 地址限制" -ForegroundColor Green
}

$loon = Get-Content -Raw -Encoding utf8 "$PSScriptRoot/../config/loon_iphone.conf"
if ($loon -notmatch '(?m)^ip-mode = dual\s*$' -or $loon -notmatch '(?m)^ipv6-vif = always\s*$' -or
    $loon -notmatch '(?m)^Tailnet = [^\r\n]*,ip-mode=dual,') {
    throw 'Loon 缺少双栈 TUN 或 Tailnet 设置'
}
Write-Host '[OK] Loon TUN 与 Tailnet 双栈设置' -ForegroundColor Green
