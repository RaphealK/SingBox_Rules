# test_tailscale_114_upgrade.ps1
# 验证 Sing-Box 1.14 规则去重精简、默认不配置 tag/control_url/hostname 以及 Sub-Store 动态传参注入

$ErrorActionPreference = "Stop"

Write-Host "================ Sing-Box 1.14 精简与动态传参验证开始 ================" -ForegroundColor Cyan

$allConfigs = @("android.json", "iphone.json", "linux.json", "openwrt.json", "windows.json")
foreach ($cfg in $allConfigs) {
    $path = Join-Path "config" $cfg
    $raw = Get-Content -Path $path -Raw -Encoding UTF8
    $json = $raw | ConvertFrom-Json
    Write-Host "[OK] JSON 语法解析正确: $cfg" -ForegroundColor Green

    # 验证已去除重复冗余的规则集 geosite-apple@cn, geosite-binance, geosite-okx
    $geositeSet = $json.route.rule_set | Where-Object { $_.tag -is [array] -and $_.tag -contains "geosite-apple" }
    foreach ($redundant in @("geosite-apple@cn", "geosite-binance", "geosite-okx")) {
        if ($geositeSet.tag -contains $redundant) {
            throw "$cfg 的 route.rule_set 仍包含冗余规则集: $redundant"
        }
    }
}

$tsConfigs = @("windows.json", "linux.json", "openwrt.json", "android.json", "iphone.json")

foreach ($cfg in $tsConfigs) {
    $path = Join-Path "config" $cfg
    $json = (Get-Content -Path $path -Raw -Encoding UTF8) | ConvertFrom-Json

    # 1. 验证 endpoints[tailscale-ep] 默认不配置 advertise_tags, control_url, hostname, auth_key
    $ep = $json.endpoints | Where-Object { $_.tag -eq "tailscale-ep" -and $_.type -eq "tailscale" }
    if ($null -eq $ep) {
        throw "$cfg 缺失 tailscale-ep 端点"
    }

    foreach ($forbidden in @("advertise_tags", "control_url", "hostname", "auth_key", "on_demand")) {
        if ($null -ne $ep.PSObject.Properties[$forbidden]) {
            throw "$cfg 的 tailscale-ep 默认不应包含字段: $forbidden"
        }
    }

    if ($ep.accept_routes -ne $true -or $ep.listen_port -ne 41641) {
        throw "$cfg 的 tailscale-ep 基础属性 (accept_routes / listen_port) 不正确"
    }

    if ($cfg -in @("iphone.json", "android.json")) {
        if ($null -ne $ep.PSObject.Properties["ssh_server"]) {
            throw "$cfg 为移动端设备，受沙盒与终端限制不应包含 ssh_server"
        }
    } else {
        if ($ep.ssh_server -ne $true) {
            throw "$cfg 的 ssh_server 期望为精简布尔值 true"
        }
    }

    # 2. 验证 MagicDNS 与已清理冗余 tx / hosts DNS 服务器
    $tsDns = $json.dns.servers | Where-Object { $_.tag -eq "ts-dns" }
    if ($null -eq $tsDns -or $tsDns.type -ne "tailscale" -or $tsDns.accept_search_domain -ne $true) {
        throw "$cfg 的 ts-dns 配置不正确"
    }
    foreach ($deadDns in @("tx", "hosts")) {
        $foundDead = $json.dns.servers | Where-Object { $_.tag -eq $deadDns }
        if ($null -ne $foundDead) {
            throw "$cfg 的 dns.servers 仍存在未使用的冗余服务器: $deadDns"
        }
    }
    $tsDnsRule = $json.dns.rules | Where-Object { $_.preferred_by -eq "ts-dns" -and $_.server -eq "ts-dns" }
    if ($null -eq $tsDnsRule) {
        throw "$cfg 的 dns.rules 缺失 preferred_by: ts-dns 规则"
    }

    # 3. 验证已移除重复冗余的 Tailscale 路由规则，仅保留 preferred_by 动态路由，且 sniff 排除了 tailscale-ep
    $prefRoute = $json.route.rules | Where-Object { $_.preferred_by -contains "tailscale-ep" -and $_.outbound -eq "tailscale-ep" }
    if (@($prefRoute).Count -ne 2) {
        throw "$cfg 应同时保护首次分流和 mixed-in 解析后的 Tailscale 分流"
    }
    foreach ($rule in $prefRoute) {
        $index = [Array]::IndexOf($json.route.rules, $rule)
        if ($rule.rule_set -ne 'tailscale-private-networks' -or $index -lt 1 -or $json.route.rules[$index-1].rule_set -ne 'local-lan-networks') {
            throw "$cfg 的 Tailscale 出站缺少目的地址限制或本地优先规则"
        }
    }
    $sniffRule = $json.route.rules | Where-Object { $_.action -eq "sniff" }
    $sniffExcludesTs = $sniffRule.rules | Where-Object { $_.preferred_by -contains "tailscale-ep" }
    if ($null -eq $sniffExcludesTs) {
        throw "$cfg 的 sniff 规则未排除 preferred_by: [tailscale-ep]"
    }
    $dupCidrRoute = $json.route.rules | Where-Object { $_.ip_cidr -contains "100.64.0.0/10" }
    if ($null -ne $dupCidrRoute) {
        throw "$cfg 仍存在冗余的 100.64.0.0/10 ip_cidr 路由规则"
    }

    # 验证当前 DNS 流程：Google 求值后，国内应答交给 ali。
    if ($json.dns.timeout -ne "5s") {
        throw "$cfg 的 dns.timeout 期望为 5s，实际为 $($json.dns.timeout)"
    }
    $evaluate = @($json.dns.rules | Where-Object { $_.action -eq 'evaluate' })
    $cnResponse = @($json.dns.rules | Where-Object { $_.match_response -eq $true -and $_.rule_set -eq 'geoip-cn' })
    if ($evaluate.Count -ne 1 -or $evaluate[0].server -ne 'google' -or $cnResponse.Count -ne 1 -or $cnResponse[0].server -ne 'ali' -or
        [Array]::IndexOf($json.dns.rules, $cnResponse[0]) -le [Array]::IndexOf($json.dns.rules, $evaluate[0]) -or
        @($json.dns.rules | Where-Object { $_.race -or $_.speculative }).Count -gt 0) {
        throw "$cfg 的 Google 求值与国内 DNS 应答顺序不正确"
    }

    # 3.2 验证端侧专属 1.14 新特性与过度防御消除
    if ($cfg -in @("openwrt.json", "linux.json")) {
        $tunIn = $json.inbounds | Where-Object { $_.tag -eq "tun-in" }
        if ($tunIn.exclude_mptcp -ne $true) {
            throw "$cfg 的 tun-in.exclude_mptcp 期望为 true"
        }
        if ($null -ne $tunIn.route_exclude_address) {
            throw "$cfg 的 tun-in 包含冗余的 route_exclude_address (已消除过度防御)"
        }
    }
    $redundantDhcp = $json.route.rules | Where-Object { $_.network -eq "udp" -and ($_.port -contains 67 -or $_.port -contains 68) }
    if ($null -ne $redundantDhcp) {
        throw "$cfg 包含冗余的 UDP 67/68 DHCP 防御规则 (已精简)"
    }
    if ($cfg -eq "openwrt.json") {
        $localDns = $json.dns.servers | Where-Object { $_.tag -eq "local" }
        if (-not ($localDns.neighbor_domain -contains "." -and $localDns.neighbor_domain -contains ".lan")) {
            throw "openwrt.json 的 local DNS 未启用 neighbor_domain: ['.', '.lan']"
        }
    }
    if ($cfg -eq "iphone.json") {
        $httpClient = $json.http_clients | Where-Object { $_.tag -eq "直连下载" }
        if ($httpClient.engine -ne "apple") {
            throw "iphone.json 的 http_clients[直连下载] 未启用 engine: apple"
        }
    }

    Write-Host "[OK] $cfg 精简无硬编码模板、规则去重与 1.14 新特性断言通过！" -ForegroundColor Green
}

# 4. 验证 substore-endpoint.js 动态传参控制（以 openwrt.json 测试子网路由与控制面注入）
Write-Host "`n--- 验证 substore-endpoint.js 动态传参注入 ---" -ForegroundColor Cyan
$nodeTest = @'
const fs = require('fs');
const raw = fs.readFileSync('config/openwrt.json', 'utf8');

// 测试 1: 不传参数时默认不生成 control_url / hostname / advertise_tags / advertise_routes / relay_server_port
global.$content = raw;
global.$arguments = '';
delete require.cache[require.resolve('./scripts/substore-endpoint.js')];
require('./scripts/substore-endpoint.js');
const resEmpty = JSON.parse(global.$content);
const epEmpty = resEmpty.endpoints[0];
if (epEmpty.control_url || epEmpty.hostname || epEmpty.advertise_tags || epEmpty.advertise_routes || epEmpty.relay_server_port) {
  throw new Error('未传参时不应生成 control_url / hostname / advertise_tags / advertise_routes / relay_server_port');
}
if (epEmpty.accept_routes !== true) {
  throw new Error('默认 accept_routes 应为 true');
}

// 测试 2: 开启广播内网地址 (advertise_routes)、开启接收地址 (accept_routes=true)、开启作为 Peer Relay 节点 (peer_relay=true)，且带 #noCache 尾缀
global.$content = raw;
global.$arguments = 'control_url=https://headscale.example.com&advertise_routes=192.168.1.0/24&accept_routes=true&peer_relay=true&relay_endpoints=198.51.100.1:40000&tags=tag:admin,tag:share,tag:relay,tag:user&auth_key=tskey-test#noCache';
delete require.cache[require.resolve('./scripts/substore-endpoint.js')];
require('./scripts/substore-endpoint.js');
const resFull = JSON.parse(global.$content);
const epFull = resFull.endpoints[0];

if (epFull.control_url !== 'https://headscale.example.com') throw new Error('control_url 注入失败');
if (epFull.hostname !== undefined) throw new Error('未传 hostname 时应保持 undefined 由设备自动获取');
if (epFull.auth_key !== 'tskey-test') throw new Error('auth_key 注入失败或未剥离 #noCache');
if (epFull.accept_routes !== true) throw new Error('accept_routes=true 注入失败');
if (epFull.relay_server_port !== 40000) throw new Error('peer_relay=true 自动端口 40000 注入失败');
if (JSON.stringify(epFull.relay_server_static_endpoints) !== JSON.stringify(['198.51.100.1:40000'])) {
  throw new Error('relay_endpoints 注入失败');
}
if (JSON.stringify(epFull.advertise_routes) !== JSON.stringify(['192.168.1.0/24'])) {
  throw new Error('advertise_routes 注入不匹配: ' + JSON.stringify(epFull.advertise_routes));
}
const expected = ['tag:admin', 'tag:share', 'tag:relay', 'tag:user'];
if (JSON.stringify(epFull.advertise_tags) !== JSON.stringify(expected)) {
  throw new Error('advertise_tags 注入不匹配: ' + JSON.stringify(epFull.advertise_tags));
}
const hasControlDns = resFull.dns.rules.some(r => Array.isArray(r.domain) && r.domain.includes('headscale.example.com') && r.server === 'ali');
if (!hasControlDns) throw new Error('control_url 域名未自动注入直连 DNS 规则');

// 测试 3: 显式关闭接收地址 (accept_routes=false)、不广播内网地址 (advertise_routes=false)、不作为 Peer Relay (peer_relay=false)
global.$content = JSON.stringify(resFull);
global.$arguments = 'accept_routes=false&advertise_routes=false&peer_relay=false';
delete require.cache[require.resolve('./scripts/substore-endpoint.js')];
require('./scripts/substore-endpoint.js');
const resOff = JSON.parse(global.$content);
const epOff = resOff.endpoints[0];
if (epOff.accept_routes !== false) throw new Error('accept_routes=false 未生效');
if (epOff.advertise_routes !== undefined) throw new Error('advertise_routes=false 未清理');
if (epOff.relay_server_port !== undefined || epOff.relay_server_static_endpoints !== undefined) {
  throw new Error('peer_relay=false 未清理 relay_server_port / relay_server_static_endpoints');
}

// 测试 4: 防 "endpoints[0]: not an ip:port" 专项回归测试（纯 IP 自动补端口、Sub-Store Object 参数含 %3A/#noCache、协议头剥离、裸 IPv6 与误传布尔值过滤）
global.$content = raw;
global.$arguments = {
  peer_relay: '50000',
  relay_endpoints: '198.51.100.1,http://198.51.100.2%3A40000,2001:db8::1,true#noCache'
};
delete require.cache[require.resolve('./scripts/substore-endpoint.js')];
require('./scripts/substore-endpoint.js');
const resEdge = JSON.parse(global.$content);
const epEdge = resEdge.endpoints[0];
const expectedEdgeEndpoints = ['198.51.100.1:50000', '198.51.100.2:40000', '[2001:db8::1]:50000'];
if (JSON.stringify(epEdge.relay_server_static_endpoints) !== JSON.stringify(expectedEdgeEndpoints)) {
  throw new Error('边界端点规范化失败: ' + JSON.stringify(epEdge.relay_server_static_endpoints));
}

// 测试 5: 误传 relay_endpoints=true 时不应生成非法的 ["true"]
global.$content = raw;
global.$arguments = { peer_relay: 'true', relay_endpoints: 'true#noCache' };
delete require.cache[require.resolve('./scripts/substore-endpoint.js')];
require('./scripts/substore-endpoint.js');
const resBoolEdge = JSON.parse(global.$content);
const epBoolEdge = resBoolEdge.endpoints[0];
if (epBoolEdge.relay_server_port !== 40000 || epBoolEdge.relay_server_static_endpoints !== undefined) {
  throw new Error('误传 relay_endpoints=true 时未正确过滤非法静态端点');
}

const assert = require('node:assert/strict');
const localRules = config => config.route.rule_set.find(set => set.tag === 'local-lan-networks').rules;
assert.ok(localRules(resFull)[0].ip_cidr.includes('192.168.1.0/24'));
assert.deepEqual(localRules(resOff), [{ ip_cidr: ['127.0.0.0/8', '::1/128'] }]);
for (const platform of ['windows', 'linux', 'openwrt', 'android', 'iphone']) {
  global.$content = fs.readFileSync(`config/${platform}.json`, 'utf8');
  global.$arguments = { tag: 'custom-mesh', local_cidrs: '192.168.31.0/24,10.8.0.0/16,8.8.8.8/32,::/0' };
  delete require.cache[require.resolve('./scripts/substore-endpoint.js')];
  require('./scripts/substore-endpoint.js');
  const client = JSON.parse(global.$content);
  assert.deepEqual(localRules(client), [
    { ip_cidr: ['127.0.0.0/8', '::1/128'] },
    { ip_cidr: ['192.168.31.0/24'], default_interface_address: ['192.168.31.0/24'] },
    { ip_cidr: ['10.8.0.0/16'], default_interface_address: ['10.8.0.0/16'] }
  ]);
  assert.ok(!JSON.stringify(client.route.rules).includes('tailscale-ep'));
  assert.equal(client.route.rules.filter(r => r.outbound === 'custom-mesh').length, 2);
}
console.log('[OK] 五端通过端点注入、本地网段、漫游接口与标签回归测试');

function generate(input, args) {
  global.$content = typeof input === 'string' ? input : JSON.stringify(input);
  global.$arguments = args;
  delete require.cache[require.resolve('./scripts/substore-endpoint.js')];
  require('./scripts/substore-endpoint.js');
  return JSON.parse(global.$content);
}

const android = JSON.parse(fs.readFileSync('config/android.json', 'utf8'));
const firstHost = 'headscale.example.com';
const secondHost = 'other.example.net';
const firstUrl = `https://${firstHost}`;
const customFirstRule = { domain: [firstHost], query_type: 'A', server: 'google' };
const suffixRule = { domain_suffix: [secondHost], server: 'ali' };
const exactAfterMagic = { domain: secondHost, server: 'ali', action: 'route' };
android.dns.rules.push(customFirstRule, suffixRule, exactAfterMagic);
const magicIndex = config => config.dns.rules.findIndex(rule => rule.server === 'ts-dns');
const exception = host => ({ domain: [host], server: 'ali' });
const first = generate(android, { control_url: firstUrl, exit_node: 'exit.example.com' });
const same = generate(first, {});
assert.equal(same.endpoints[0].control_url, firstUrl);
assert.deepEqual(same.dns.rules, first.dns.rules);
assert.deepEqual(first.dns.rules[magicIndex(first) - 1], exception(firstHost));
assert.deepEqual(first.dns.rules[magicIndex(first) - 2], android.dns.rules.find(rule => rule.wifi_ssid));
const renamed = generate(same, { url: `https://${secondHost}:8443`, exit_node: 'none', advertise_exit_node: 'true' });
assert.equal(renamed.endpoints[0].exit_node, undefined);
assert.equal(renamed.endpoints[0].advertise_exit_node, true);
assert.deepEqual(renamed.dns.rules[magicIndex(renamed) - 1], exception(secondHost));
assert.deepEqual(renamed.dns.rules.slice(-3), [customFirstRule, suffixRule, exactAfterMagic]);
assert.ok(!renamed.dns.rules.some(rule => rule.server === 'ali' && rule.domain?.[0] === firstHost));
const cleared = generate(renamed, { control_url: '' });
assert.equal(cleared.endpoints[0].control_url, undefined);
assert.deepEqual(cleared.dns.rules, android.dns.rules);
const customExact = { domain: [firstHost, 'user.example.org'], action: 'route', server: 'ali' };
android.dns.rules.unshift(customExact);
const reused = generate(android, { control_url: firstUrl });
assert.deepEqual(reused.dns.rules, android.dns.rules);
assert.deepEqual(generate(reused, { control_url: '' }).dns.rules, android.dns.rules);
console.log('[OK] Headscale 保留、切换、清除、用户 DNS 规则及 Android 优先顺序');

const { randomBytes } = require('node:crypto');
const apiSecret = `api-${randomBytes(20).toString('hex')}`;
const mixedPass = randomBytes(16).toString('hex');
const windows = JSON.parse(fs.readFileSync('config/windows.json', 'utf8'));
const desktopApi = config => config.services.find(service => service.type === 'api');
const mixed = config => config.inbounds.find(inbound => inbound.tag === 'mixed-in');
const mixedLan = config => config.inbounds.find(inbound => inbound.tag === 'mixed-lan-in');
const apiOrigin = (address, config) => `http://${address}:${desktopApi(config).listen_port}`;
const mixedOptions = { mixed_listen: '192.168.3.4', mixed_username: 'lan-host', mixed_password: mixedPass };
const localApiOrigin = apiOrigin('localhost', windows);
const otherOrigin = 'https://dashboard.example.net';
const legacy = JSON.parse(JSON.stringify(windows));
desktopApi(legacy).listen = '0.0.0.0';
desktopApi(legacy).secret = 'passwd';
desktopApi(legacy).access_control_allow_origin = ['*'];
desktopApi(legacy).access_control_allow_private_network = true;
mixed(legacy).listen = '::';
const defaulted = generate(legacy, {});
assert.equal(desktopApi(defaulted).listen, '127.0.0.1');
assert.ok(desktopApi(defaulted).secret === undefined, '默认 API 不保留旧密钥');
assert.equal(desktopApi(defaulted).access_control_allow_private_network, undefined);
assert.ok(desktopApi(defaulted).access_control_allow_origin.includes(localApiOrigin));
assert.ok(!desktopApi(defaulted).access_control_allow_origin.includes('*'));
assert.equal(mixed(defaulted).listen, '127.0.0.1');
assert.equal(mixedLan(defaulted), undefined);
for (const rejected of [
  { api_listen: '192.168.3.4' },
  { api_listen: '192.168.3.4', api_secret: 'passwd' },
  { api_listen: '0.0.0.0', api_secret: apiSecret },
  { api_listen: '::', api_secret: apiSecret },
  { api_listen: '8.8.8.8', api_secret: apiSecret }
]) {
  assert.equal(desktopApi(generate(windows, rejected)).listen, '127.0.0.1');
}
for (const rejected of [
  { ...mixedOptions, mixed_username: '' },
  { ...mixedOptions, mixed_password: '' },
  { ...mixedOptions, mixed_listen: '0.0.0.0' },
  { ...mixedOptions, mixed_listen: '::' },
  { ...mixedOptions, mixed_listen: '8.8.8.8' }
]) {
  assert.equal(mixedLan(generate(windows, rejected)), undefined);
}
desktopApi(windows).access_control_allow_origin.push(otherOrigin);
const nestedRoute = { type: 'logical', mode: 'and', rules: [{ inbound: 'mixed-in' }], action: 'route', outbound: '🎯 Direct' };
windows.route.rules.push(nestedRoute);
const bound = generate(windows, { ...mixedOptions, api_listen: 'fd7a:115c:a1e0::1234', api_secret: apiSecret });
assert.equal(desktopApi(bound).listen, 'fd7a:115c:a1e0::1234');
assert.ok(desktopApi(bound).secret === apiSecret, 'API 密钥未正确配置');
const lanOrigin = apiOrigin('[fd7a:115c:a1e0::1234]', bound);
for (const origin of [lanOrigin, localApiOrigin, otherOrigin]) {
  assert.ok(desktopApi(bound).access_control_allow_origin.includes(origin));
}
assert.equal(mixed(bound).listen, '127.0.0.1');
assert.equal(mixedLan(bound).listen_port, mixed(bound).listen_port);
assert.equal(mixedLan(bound).listen, '192.168.3.4');
assert.ok(mixedLan(bound).users.length === 1 && mixedLan(bound).users[0].username === 'lan-host' &&
  mixedLan(bound).users[0].password === mixedPass, 'LAN mixed 账号未正确配置');
assert.deepEqual(bound.route.rules.at(-1).rules[0].inbound, ['mixed-in', 'mixed-lan-in']);
assert.equal(bound.route.rules.filter(rule => rule.inbound?.includes('mixed-lan-in')).length,
  windows.route.rules.filter(rule => rule.inbound?.includes('mixed-in')).length);
const rerun = generate(bound, { ...mixedOptions, api_listen: desktopApi(bound).listen, api_secret: apiSecret });
assert.deepEqual(rerun.route.rules, bound.route.rules);
assert.equal(rerun.inbounds.filter(inbound => inbound.tag === 'mixed-lan-in').length, 1);
assert.deepEqual(desktopApi(rerun).access_control_allow_origin, desktopApi(bound).access_control_allow_origin);
const reset = generate(rerun, {});
assert.deepEqual(reset.route.rules, windows.route.rules);
assert.equal(mixedLan(reset), undefined);
assert.equal(desktopApi(reset).listen, '127.0.0.1');
assert.ok(desktopApi(reset).secret === undefined, '回环 API 不保留上次生成的密钥');
assert.ok(!desktopApi(reset).access_control_allow_origin.includes(lanOrigin));
assert.ok(desktopApi(reset).access_control_allow_origin.includes(otherOrigin));
assert.equal(generate(android, { api_listen: '192.168.3.4', api_secret: apiSecret }).services, undefined);
console.log('[OK] API 与 mixed 监听通过安全默认值、受控开启、重复生成和撤销回归测试');
'@

node -e $nodeTest
if ($LASTEXITCODE -ne 0) {
    throw "Node.js 动态传参测试失败"
}

Write-Host "================ 所有精简去重与动态传参验证 100% 通过 ================" -ForegroundColor Cyan
