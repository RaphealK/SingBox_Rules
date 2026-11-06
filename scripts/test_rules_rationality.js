/**
 * test_rules_rationality.js
 * 模拟 sing-box 的 DNS 分流与路由决策流转，深度检验规则在各场景下的合理性
 */
import fs from 'node:fs';
import path from 'node:path';

const configPath = path.resolve('config/windows.json');
const rawConfig = fs.readFileSync(configPath, 'utf-8');
const config = JSON.parse(rawConfig);

console.log('================ 开始 sing-box 规则合理性深度仿真与实测 ================');

// 1. 模拟 DNS 规则流转
function simulateDNS(domain) {
  const steps = [];
  const rules = config.dns.rules;
  let finalServer = config.dns.final;
  let allocated = null;
  let dnsLeakRisk = false;
  let latencyPenalty = false;

  // 模拟判定是否在各 rule_set
  const isGeositeCn = /baidu|bilibili|qq|taobao|jd|alibabacloud|aliyun|163|weibo|zhihu/i.test(domain);
  const isGeositeApple = /apple\.com|icloud\.com/i.test(domain);
  const isGeositeMicrosoftCn = /microsoft\.com.*cn/i.test(domain);
  const isGeositeGeolocationNotCn = /google|youtube|github|twitter|x\.com|facebook|telegram|openai|netflix|amazon/i.test(domain);
  const isFakeIpFilterCn = /cn\.pool\.ntp\.org/i.test(domain);

  // 1ms.dog 及其子域名特征
  const is1msDog = /1ms\.dog/i.test(domain);
  const isCdnOverseas = /cloudfront|fastly|bunnyinfra|edgekey|akamai/i.test(domain);

  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];

    // 忽略特定运行模式规则
    if (r.clash_mode) continue;
    if (r.query_type && (r.query_type.includes('HTTPS') || r.query_type.includes('SVCB'))) continue;
    if (r.preferred_by) continue;
    const ruleSets = Array.isArray(r.rule_set) ? r.rule_set : (r.rule_set ? [r.rule_set] : []);
    if (ruleSets.some(s => ['fakeipfilter-cn', 'geosite-cn', 'geosite-apple'].includes(s))) {
      if (isGeositeCn || isGeositeApple || isFakeIpFilterCn) {
        steps.push(`命中第 ${i + 1} 条规则 [国内域名白名单] -> 分配给: ${r.server}`);
        allocated = r.server;
        break;
      }
    }

    // 逻辑规则：evaluate ali
    if (r.type === 'logical' && r.action === 'evaluate' && r.tag === 'ali') {
      const invertNotCn = r.rules.some(sub => sub.rule_set === 'geosite-geolocation-!cn' && sub.invert === true);
      // 如果不在 geosite-geolocation-!cn 中
      if (invertNotCn && !isGeositeGeolocationNotCn) {
        steps.push(`命中第 ${i + 1} 条规则 [非境外已知列表 -> 触发 evaluate ali (223.5.5.5)]`);
        dnsLeakRisk = true;
        latencyPenalty = true;

        if (isGeositeCn) {
          steps.push(`  -> ali 返回国内 IP，命中后序 match_response: ali -> respond 真实国内 IP`);
          allocated = 'ali';
          break;
        } else {
          steps.push(`  -> ${domain} 不是国内 IP，未命中 match_response -> 继续向下回落`);
        }
      }
    }

    // 逻辑规则：evaluate google (带 ECS)
    if (r.type === 'logical' && r.action === 'evaluate' && r.tag === 'google') {
      const invertNotCn = r.rules.some(sub => sub.rule_set === 'geosite-geolocation-!cn' && sub.invert === true);
      if (invertNotCn && !isGeositeGeolocationNotCn && !isGeositeCn) {
        steps.push(`命中第 ${i + 1} 条规则 [非境外已知列表 -> 触发 evaluate google 并附带 client_subnet: ${r.client_subnet}]`);
      }
    }

    // fakeip 规则
    if (r.server === 'fakeip') {
      steps.push(`命中第 ${i + 1} 条规则 [A/AAAA 兜底] -> 分配给: fakeip`);
      allocated = 'fakeip';
      break;
    }
  }

  if (!allocated) {
    steps.push(`未匹配到具体规则，触发 final -> ${finalServer}`);
    allocated = finalServer;
  }

  return { domain, allocated, steps, dnsLeakRisk, latencyPenalty };
}

// 测试用例清单
const testCases = [
  { domain: 'www.baidu.com', desc: '国内日常网站' },
  { domain: 'www.google.com', desc: '知名海外网站（在 geosite-geolocation-!cn）' },
  { domain: 'dns-leak-test.1ms.dog', desc: '1ms.dog 测速 DNS 探针域名' },
  { domain: 'cloudfront.1ms.dog', desc: '1ms.dog CloudFront 测速域名' },
  { domain: 'fastly.test.com', desc: '小众或未被 geosite 收录的海外 CDN 域名' },
  { domain: 'time.apple.com', desc: '系统服务/时间服务' }
];

console.log('\n--- 1. DNS 分流逻辑测试 ---');
for (const tc of testCases) {
  const res = simulateDNS(tc.domain);
  console.log(`\n【测试域名】: ${tc.domain} (${tc.desc})`);
  console.log(`  最终归属: ${res.allocated}`);
  res.steps.forEach(s => console.log(`    * ${s}`));
  if (res.dnsLeakRisk) {
    console.log(`  ⚠️ 风险警告: 该海外/未知域名触发了向国内 223.5.5.5 的查询，存在 DNS 泄露并暴露国内 IP/网段！`);
  }
  if (res.latencyPenalty) {
    console.log(`  ⏱️ 性能警告: 尽管最终可能走 fakeip/代理，但中间被 evaluate ali 同步等待，增加了 50~200ms 的 DNS 延迟！`);
  }
}

// 2. 检查 route 规则的排布合理性
console.log('\n--- 2. 路由规则合理性检查 ---');
const routeRules = config.route.rules;

// 检查 sniff 与 hijack-dns 顺序
const sniffIndex = routeRules.findIndex(r => r.action === 'sniff');
const hijackDnsIndex = routeRules.findIndex(r => r.action === 'hijack-dns');

console.log(`  sniff 规则位于第: ${sniffIndex + 1} 行`);
console.log(`  hijack-dns 规则位于第: ${hijackDnsIndex + 1} 行`);

if (sniffIndex < hijackDnsIndex) {
  console.log(`  💡 注意: sniff 规则排在 hijack-dns 前面。对于 DNS 请求(port 53)，sniff 尝试嗅探可能会消耗 100ms timeout！`);
}

// 检查 🌉 Bridge 出站与 Direct 的关系
const bridgeOutbound = config.outbounds.find(o => o.tag === '🌉 Bridge');
console.log(`  Bridge 出站类型: ${bridgeOutbound?.type || '未找到'}`);

console.log('\n================ 规则合理性实测完成 ================');
