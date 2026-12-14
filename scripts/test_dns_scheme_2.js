import assert from 'node:assert/strict';
import fs from 'node:fs';

const platforms = ['windows', 'openwrt', 'linux', 'android', 'iphone'];
const list = value => [value ?? []].flat();
const hasSet = (rule, tag) => list(rule.rule_set).includes(tag);
const resolves = (rule, server) => rule.server === server && (rule.action === undefined || rule.action === 'route');
function checkDns({ servers, rules, final, timeout, strategy }, platform) {
  assert.equal(strategy, 'prefer_ipv4', '双栈查询优先使用 IPv4');
  assert.equal(final, 'google', '默认 DNS 应为 google');
  assert.equal(timeout, '5s', '保留 DNS 全局超时');

  const magicIndex = rules.findIndex(rule => rule.preferred_by === 'ts-dns' && resolves(rule, 'ts-dns'));
  assert.ok(magicIndex >= 0, '缺少 MagicDNS 规则');
  if (platform === 'openwrt') {
    const lanIndex = rules.findIndex(rule => list(rule.domain_suffix).some(suffix => ['lan', '.lan'].includes(suffix)) && resolves(rule, 'local'));
    assert.ok(lanIndex > 0 && lanIndex < magicIndex, 'OpenWrt .lan 应先交给家庭 DNS，避免送入外部上游');
  }
  if (platform === 'android') {
    const homeIndex = rules.findIndex(rule => list(rule.wifi_ssid).length && resolves(rule, 'local'));
    assert.ok(homeIndex >= 0 && homeIndex < magicIndex, '家庭 Wi-Fi DNS 优先于 MagicDNS');
  }

  const cnIndex = rules.findIndex(rule => hasSet(rule, 'geosite-cn') && resolves(rule, 'ali'));
  const foreignIndex = rules.findIndex(rule => hasSet(rule, 'fakeipfilter-!cn') && resolves(rule, 'google'));
  assert.ok(rules.some(rule => hasSet(rule, 'geosite-steam@cn') && resolves(rule, 'ali')));
  assert.ok(!rules.some(rule => hasSet(rule, 'geosite-steam') && resolves(rule, 'ali')), '通用 Steam 分类不应强制使用国内 DNS');
  const evaluate = rules.filter(rule => rule.action === 'evaluate');
  const responses = rules.filter(rule => rule.match_response === true);
  assert.equal(evaluate.length, 1, '应仅有一条 DNS 求值规则');
  assert.equal(responses.length, 1, '应仅有一条 DNS 应答匹配规则');
  const [probe] = evaluate;
  const [cnResponse] = responses;
  const probeIndex = rules.indexOf(probe);
  const responseIndex = rules.indexOf(cnResponse);
  assert.ok(magicIndex < cnIndex && cnIndex < foreignIndex && foreignIndex < probeIndex, '直连白名单应优先于 Google 求值');
  assert.equal(probe.server, 'google');
  assert.equal(probe.timeout, '2s');
  assert.equal(probe.type, 'logical');
  assert.equal(probe.mode, 'and');
  assert.deepEqual(list(probe.rules.find(rule => rule.query_type)?.query_type), ['A', 'AAAA']);
  assert.ok(probe.rules.some(rule => hasSet(rule, 'geosite-geolocation-!cn') && rule.invert === true));
  assert.ok(responseIndex > probeIndex && hasSet(cnResponse, 'ChinaIPs') && resolves(cnResponse, 'ali'), 'Google 求值命中国内 IP 后应改用 ali');
  assert.ok(rules.every(rule => !rule.race && !rule.speculative), '当前 DNS 流程不使用竞速或推测查询');

  const fakeip = servers.find(server => server.tag === 'fakeip');
  assert.equal(fakeip?.type, 'fakeip');
  assert.ok(fakeip.inet4_range && fakeip.inet6_range, 'FakeIP 应配置 IPv4 和 IPv6 地址池');
  const fakeRules = rules.filter(rule => rule.server === 'fakeip');
  assert.equal(fakeRules.length, 2, '应仅有全局和兜底两条 FakeIP 规则');
  const [globalFake, fallbackFake] = fakeRules;
  for (const rule of fakeRules) {
    assert.deepEqual(list(rule.query_type), ['A', 'AAAA'], '只有 A 和 AAAA 查询应进入 FakeIP');
    assert.ok(resolves(rule, 'fakeip'));
  }
  assert.equal(globalFake.clash_mode, 'Global');
  assert.ok(magicIndex < rules.indexOf(globalFake) && rules.indexOf(globalFake) < cnIndex);
  assert.equal(fallbackFake.clash_mode, undefined);
  assert.equal(fallbackFake.rewrite_ttl, 1);
  const fallbackIndex = rules.indexOf(fallbackFake);
  assert.ok(responseIndex < fallbackIndex, '兜底 FakeIP 应在国内应答匹配之后');

  const mobile = platform === 'android' || platform === 'iphone';
  const predefined = rules.filter(rule => rule.action === 'predefined');
  const capabilityRule = type => ({
    type: 'logical', mode: 'and',
    rules: [
      { query_type: 'AAAA' },
      { network_type: type },
      { network_interface_address: { [type]: ['2000::/3'] }, invert: true }
    ],
    action: 'predefined', rcode: 'NOERROR'
  });
  assert.deepEqual(predefined, mobile ? [capabilityRule('wifi'), capabilityRule('cellular')] : [],
    '仅移动端在物理接口无公网 IPv6 时对 AAAA 返回空应答');
  if (mobile) {
    assert.deepEqual(rules.slice(0, rules.indexOf(predefined[0])), [
      { query_type: ['HTTPS', 'SVCB'], action: 'reject' }
    ], 'AAAA 能力判断规则应先于任何 DNS 上游或 FakeIP');
  }
  assert.ok(rules.every(rule => !(JSON.stringify(rule).includes('AAAA') &&
    JSON.stringify(rule).includes('wifi_ssid'))), 'AAAA 判断不应依赖切网后可能滞留的 SSID');
  assert.ok(rules.every(rule => !(rule.action === 'reject' && list(rule.query_type).includes('AAAA'))),
    'AAAA 查询不应被拒绝');
}

for (const platform of platforms) {
  const filename = `${platform}.json`;
  const dnsConfig = new URL(`../config/${filename}`, import.meta.url);
  try {
    const { dns } = JSON.parse(fs.readFileSync(dnsConfig, 'utf8'));
    checkDns(dns, platform);
    console.log(`[PASS] ${filename} DNS 求值、应答分流与 FakeIP 类型校验通过`);
  } catch (error) {
    console.error(`[FAIL] ${filename} ${error.message}`);
    process.exitCode = 1;
  }
}
