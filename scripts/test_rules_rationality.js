import assert from 'node:assert/strict';
import fs from 'node:fs';
import { BlockList } from 'node:net';

const platforms = ['windows', 'linux', 'openwrt', 'android', 'iphone'];
const homeNetworks = ['KsRouter', 'KsRouter-5G'];

function blockList(prefixes) {
  const lists = { ipv4: new BlockList(), ipv6: new BlockList() };
  for (const prefix of Array.isArray(prefixes) ? prefixes : [prefixes]) {
    const [address, length] = prefix.split('/');
    const family = address.includes(':') ? 'ipv6' : 'ipv4';
    lists[family].addSubnet(address, Number(length), family);
  }
  return address => {
    const family = address.includes(':') ? 'ipv6' : 'ipv4';
    return lists[family].check(address, family);
  };
}

for (const platform of platforms) {
  const { dns, route } = JSON.parse(fs.readFileSync(new URL(`../config/${platform}.json`, import.meta.url), 'utf8'));
  const index = predicate => route.rules.findIndex(predicate);
  const sniff = route.rules.find(rule => rule.action === 'sniff');
  assert.ok(sniff.invert && sniff.rules.some(rule => rule.port === 53), `${platform} should skip sniffing standard DNS`);
  for (const protocol of ['ssh', 'bittorrent']) assert.ok(sniff.sniffer.includes(protocol), platform);

  const tailnet = index(rule => rule.outbound === 'tailscale-ep');
  const cgnat = index(rule => rule.rule_set === 'cgnat-only');
  const mode = index(rule => rule.clash_mode === 'Global');
  assert.ok(0 <= tailnet && tailnet < cgnat && cgnat < mode, `${platform} CGNAT fallback order`);
  const mixedResolve = index(rule => rule.inbound === 'mixed-in' && rule.action === 'resolve');
  assert.equal(route.rules[mixedResolve + 2].outbound, 'tailscale-ep', platform);
  assert.equal(route.rules[mixedResolve + 3].rule_set, 'cgnat-only', platform);
  for (const rule of route.rules.filter(rule => rule.rule_set === 'cgnat-only')) {
    assert.equal(rule.action, 'reject');
    assert.equal(rule.no_drop, true);
  }

  function privateAnswerMatcher(tag) {
    const [rule] = route.rule_set.find(set => set.tag === tag).rules;
    assert.equal(rule.type, 'logical', `${platform} ${tag}`);
    assert.equal(rule.mode, 'and', `${platform} ${tag}`);
    const [allow, outside] = rule.rules;
    const candidateRange = blockList(allow.ip_cidr);
    const excludedRange = blockList(outside.ip_cidr);
    assert.equal(outside.invert, true);
    return addresses => addresses.some(candidateRange) && !addresses.some(excludedRange);
  }
  const matchesCgnat = privateAnswerMatcher('cgnat-only');
  assert.ok(matchesCgnat(['100.64.0.1', '100.127.255.254']), platform);
  for (const addresses of [[], ['100.63.255.255'], ['100.128.0.1'], ['100.64.0.1', '192.168.31.1'], ['100.64.0.1', '2001:4860::1']]) {
    assert.equal(matchesCgnat(addresses), false, `${platform} unexpected CGNAT match for ${addresses}`);
  }
  const matchesTailnet = privateAnswerMatcher('tailscale-private-networks');
  assert.ok(matchesTailnet(['100.64.0.1', '192.168.31.1']), platform);
  for (const publicAddress of ['8.8.8.8', '2001:4860::1']) {
    assert.equal(matchesTailnet(['100.64.0.1', publicAddress]), false, `${platform} Tailscale 混合应答含 ${publicAddress}`);
  }

  const geositeTags = new Set();
  for (const set of route.rule_set) {
    for (const tag of [set.tag].flat().filter(tag => tag.startsWith('geosite-'))) {
      assert.equal(set.type, 'remote', `${platform}: ${tag}`);
      assert.equal(set.format, 'binary', `${platform}: ${tag}`);
      const url = set.url.replaceAll('{tag}', tag);
      assert.equal(url, `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/${tag}.srs`, `${platform}: ${tag}`);
      geositeTags.add(tag);
    }
  }
  for (const tag of ['geosite-category-ai-!cn', 'geosite-microsoft@cn', 'geosite-steam@cn']) {
    assert.ok(geositeTags.has(tag), `${platform} missing official category ${tag}`);
  }

  const exactSteam = route.rule_set.find(set => set.tag === 'steam-store-community').rules[0].domain;
  for (const name of ['store.steampowered.com', 'steamcommunity.com']) assert.ok(exactSteam.includes(name), platform);
  for (const name of ['steamcontent.com', 'steamcdn-a.akamaihd.net']) assert.ok(!exactSteam.includes(name), platform);
  const chinaGames = index(rule => [rule.rule_set].flat().includes('geosite-steam@cn') && rule.outbound === '🎯 Direct');
  const steam = index(rule => rule.rule_set === 'steam-store-community' && rule.outbound === '🎮 Steam');
  const downloads = index(rule => [rule.rule_set].flat().includes('geosite-category-game-platforms-download') && rule.outbound === '🎯 Direct');
  assert.ok(mode < chinaGames && chinaGames < steam && steam < downloads, `${platform} Steam and GameDownload order`);
  const microsoft = index(rule => [rule.rule_set].flat().includes('geosite-microsoft') && rule.outbound === 'Ⓜ️ Microsoft');
  assert.ok(steam < microsoft, `${platform} Steam community exceptions must precede the Microsoft group`);

  if (platform === 'android') {
    const home = index(rule => rule.wifi_ssid);
    assert.ok(index(rule => rule.action === 'hijack-dns') < home && home < tailnet);
    assert.deepEqual(route.rules[home], { wifi_ssid: homeNetworks, outbound: '🎯 Direct' });
    assert.deepEqual(dns.rules.find(rule => rule.wifi_ssid), { wifi_ssid: homeNetworks, server: 'local' });
    const tsResolve = index(rule => rule.action === 'resolve' && rule.server === 'ts-dns');
    assert.ok(tsResolve >= 0 && tsResolve < home &&
      route.rules[tsResolve].rules.some(rule => rule.invert && rule.wifi_ssid?.join() === homeNetworks.join()));
  }
  console.log(`[PASS] ${platform} 路由优先级与 CGNAT 匹配边界`);
}
