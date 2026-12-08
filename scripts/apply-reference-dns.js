/**
 * 将参考配置的 DNS 分流方案移植到 5 端模板。
 *
 * 设计原则：**只做文本级外科手术**，仅替换 `dns` 块内需要变动的行，
 * 文件其余部分逐字节保持不变，避免产生大量无关的格式化噪声 diff。
 *
 * 核心变更：
 *   1. 新增 doh.pub(tx) + hosts 自举服务器（避免用 DNS 解析 DNS 的死循环）
 *   2. 新增 evaluate + match_response 无 race 写法：
 *      只拿 google(带中国 ECS) 的结果做"是否属于 CN"的判定，
 *      命中 geoip-cn 就用 ali 返回真实国内 IP，从而根治
 *      "国内域名未收录 geosite-cn → 被判海外 → 走代理" 的问题。
 *   3. 把 BlockAD 从 DNS 层 reject 移除（DNS 层 NXDOMAIN 会让小程序报"网络异常"），
 *      去广告仍在 route 层 reject，功能不丢。
 *
 * 严格保留：各端 strategy、fakeip 网段（含手机端无 IPv6 fakeip）、
 *           fakeip 规则的 query_type（手机只有 A）、原始排版风格。
 */
import fs from 'node:fs';
import path from 'node:path';

const FILES = ['openwrt', 'linux', 'windows', 'android', 'iphone'];
const MOBILE = ['android', 'iphone'];

const EVALUATE_BLOCK = `      {
        "type": "logical",
        "mode": "and",
        "rules": [{"query_type": ["A", "AAAA"]},{"rule_set": "geosite-geolocation-!cn", "invert": true}],
        "action": "evaluate",
        "server": "google",
        "client_subnet": "223.5.5.0/24",
        "timeout": "2s"
      },
      {"match_response": true, "rule_set": "geoip-cn", "server": "ali"},`;

// 桌面端额外规则：非海外域名的 AAAA 查询交给 ali。
// 原因：国内域名若本身没有 AAAA 记录（如 sss-web.tastientech.com），
// evaluate 用 google 查 AAAA 会返回空，无法命中 geoip-cn，最终落到 fakeip
// 兜底拿到 fc00::x 假地址。客户端若优先 IPv6 就会连到假 IP 走代理，
// 实测导致该域名从 0.14s 劣化到 8.5s 甚至失败。
// 交给 ali 后：有真实 IPv6 返回真实地址；没有则返回空记录，客户端自动回落 IPv4。
const AAAA_CN_BLOCK = `      {
        "type": "logical",
        "mode": "and",
        "rules": [{"query_type": ["AAAA"]},{"rule_set": "geosite-geolocation-!cn", "invert": true}],
        "server": "ali"
      },`;

function patchFile(name) {
  const p = path.resolve('config', `${name}.json`);
  let src = fs.readFileSync(p, 'utf-8');
  const before = src;

  // ---- 1) ali: h3 -> https（h3 在部分内核/网络下不稳定，DoH 兼容性更好）
  src = src.replace(
    '{"tag": "ali", "type": "h3", "server": "223.5.5.5"},',
    '{"tag": "ali", "type": "https", "server": "223.5.5.5"},\n' +
      '      {"tag": "tx", "type": "https", "server": "doh.pub", "domain_resolver": "hosts"},\n' +
      '      {"tag": "hosts", "type": "hosts", "predefined": {"doh.pub": ["1.12.12.21", "120.53.53.53"]}},'
  );

  // ---- 2) 仅移除 DNS 层（dns.rules 内）的 BlockAD reject，保留 route 层的
  //    做法：定位 "dns" 块的 rules 数组范围，在其内部删除该行
  const lines = src.split('\n');
  const dnsStart = lines.findIndex(l => /^\s*"dns"\s*:\s*\{/.test(l));
  if (dnsStart < 0) throw new Error(`${name}: 未找到 dns 块`);
  const routeStart = lines.findIndex((l, i) => i > dnsStart && /^\s*"outbounds"\s*:\s*\[/.test(l));
  if (routeStart < 0) throw new Error(`${name}: 未找到 dns 块结束位置`);

  let removed = 0;
  for (let i = dnsStart; i < routeStart; i++) {
    if (/^\s*\{"rule_set": "BlockAD", "action": "reject"\},\s*$/.test(lines[i])) {
      lines.splice(i, 1);
      removed++;
      break; // 只删 DNS 层这一处
    }
  }
  if (removed !== 1) throw new Error(`${name}: 未能精确定位 DNS 层 BlockAD 行`);
  src = lines.join('\n');

  // ---- 3) 在 fakeip 兜底规则之前插入 evaluate + match_response
  //    注意：桌面端为 ["A", "AAAA"]，手机端为 "A"（字符串形式）
  const fakeipRuleRe = /(\n)(      \{"query_type": (?:\["A", "AAAA"\]|"A"), "server": "fakeip", "rewrite_ttl": 1\})/;
  if (!fakeipRuleRe.test(src)) {
    throw new Error(`${name}: 未找到 fakeip 兜底规则，无法插入 evaluate`);
  }
  // 桌面端需在 match_response 之后再插入 AAAA→ali，避免国内无 AAAA 的域名拿到 fake-ip。
  // 手机端 AAAA 已被首条 reject 规则拦截，无需此规则。
  const mobile = MOBILE.includes(name);
  const block = mobile ? EVALUATE_BLOCK : `${EVALUATE_BLOCK}\n${AAAA_CN_BLOCK}`;
  src = src.replace(fakeipRuleRe, `\n${block}$1$2`);

  if (src === before) {
    throw new Error(`${name}: 未发生任何替换，请检查模板格式`);
  }

  fs.writeFileSync(p, src, 'utf-8');

  // 回读确认 JSON 仍然合法
  const json = JSON.parse(src);
  const fakeip = json.dns.servers.find(s => s.tag === 'fakeip');
  const fakeipRule = json.dns.rules.find(r => r.server === 'fakeip' && r.rewrite_ttl === 1);

  // 断言：关键不变量
  const errs = [];
  if (json.dns.strategy !== (mobile ? 'ipv4_only' : 'prefer_ipv4'))
    errs.push(`strategy 异常: ${json.dns.strategy}`);
  if (mobile && fakeip.inet6_range) errs.push('手机端不应有 inet6_range');
  if (!mobile && !fakeip.inet6_range) errs.push('桌面端丢了 inet6_range');
  if (!json.dns.rules.some(r => r.action === 'evaluate')) errs.push('缺 evaluate');
  if (!json.dns.rules.some(r => r.match_response)) errs.push('缺 match_response');
  if (json.dns.rules.some(r => r.rule_set === 'BlockAD')) errs.push('DNS 层仍有 BlockAD');
  if (!json.route.rules.some(r => r.rule_set === 'BlockAD')) errs.push('route 层丢了 BlockAD');
  if (json.dns.rules.some(r => r.race || r.speculative)) errs.push('不应出现 race/speculative');
  // 桌面端应存在 AAAA→ali 规则；手机端不应有（AAAA 已在首条 reject）
  const hasAaaaAli = json.dns.rules.some(
    r => r.server === 'ali' && r.type === 'logical' &&
      JSON.stringify(r.rules || []).includes('"AAAA"')
  );
  if (!mobile && !hasAaaaAli) errs.push('桌面端缺 AAAA→ali 规则');
  if (mobile && hasAaaaAli) errs.push('手机端不应有 AAAA→ali 规则');
  if (errs.length) throw new Error(`${name}: ${errs.join('; ')}`);

  console.log(
    `[OK] ${name.padEnd(8)} strategy=${String(json.dns.strategy).padEnd(11)} ` +
      `fakeip=${fakeip.inet4_range}${fakeip.inet6_range ? '+' + fakeip.inet6_range : ''} ` +
      `fakeip规则=${JSON.stringify(fakeipRule.query_type)} rules=${json.dns.rules.length}`
  );
}

console.log('============ 应用参考配置的 DNS 分流方案（文本级外科手术）============');
console.log('evaluate 仅用于判定，不加 race/speculative/tag；应答始终用 ali\n');
FILES.forEach(patchFile);
console.log('\n全部完成，JSON 合法性与关键不变量均已断言通过。');
