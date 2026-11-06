import fs from 'node:fs';
import path from 'node:path';

const files = ['windows.json', 'openwrt.json', 'linux.json', 'android.json', 'iphone.json'];

console.log('================ 方案二配置一致性与断言测试开始 ================');

let hasError = false;

files.forEach(f => {
  const p = path.resolve('config', f);
  if (!fs.existsSync(p)) {
    console.error(`[FAIL] 文件不存在: ${f}`);
    hasError = true;
    return;
  }

  const raw = fs.readFileSync(p, 'utf-8');
  let json;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    console.error(`[FAIL] ${f} JSON 解析失败: ${err.message}`);
    hasError = true;
    return;
  }

  // 1. 断言不含有 evaluate 规则
  const evaluateRules = json.dns.rules.filter(r => r.action === 'evaluate');
  if (evaluateRules.length > 0) {
    console.error(`[FAIL] ${f} 仍包含 evaluate 动作规则！数量: ${evaluateRules.length}`);
    hasError = true;
  }

  // 2. 断言不含有 match_response 规则
  const matchRules = json.dns.rules.filter(r => r.match_response);
  if (matchRules.length > 0) {
    console.error(`[FAIL] ${f} 仍包含 match_response 规则！数量: ${matchRules.length}`);
    hasError = true;
  }

  // 3. 断言国内白名单规则正常存在
  const cnRule = json.dns.rules.find(r => {
    const rs = Array.isArray(r.rule_set) ? r.rule_set : (r.rule_set ? [r.rule_set] : []);
    return rs.includes('geosite-cn') && r.server === 'ali';
  });
  if (!cnRule) {
    console.error(`[FAIL] ${f} 缺失国内白名单 (geosite-cn -> ali) 规则！`);
    hasError = true;
  }

  // 4. 断言 fakeip 回落规则正常存在
  const isMobile = ['android.json', 'iphone.json'].includes(f);
  const expectedQueryType = isMobile ? 'A' : ['A', 'AAAA'];
  const fakeipRule = json.dns.rules.find(r => r.server === 'fakeip' && r.rewrite_ttl === 1);
  if (!fakeipRule) {
    console.error(`[FAIL] ${f} 缺失 fakeip 回落规则！`);
    hasError = true;
  } else {
    const qt = fakeipRule.query_type;
    const qtValid = isMobile ? (qt === 'A') : (Array.isArray(qt) && qt.includes('A') && qt.includes('AAAA'));
    if (!qtValid) {
      console.error(`[FAIL] ${f} fakeip query_type 异常: ${JSON.stringify(qt)}`);
      hasError = true;
    }
  }

  // 5. 断言 final 为 google
  if (json.dns.final !== 'google') {
    console.error(`[FAIL] ${f} dns.final 期望为 google，实际为: ${json.dns.final}`);
    hasError = true;
  }

  console.log(`[PASS] ${f} 方案二断言通过 (无 evaluate、无 DNS 泄露链条、白名单及 FakeIP 完备)`);
});

if (hasError) {
  console.error('\n❌ 测试未完全通过，请检查上述错误！');
  process.exit(1);
} else {
  console.log('\n✅ 所有 5 端配置文件均已严格通过方案二自动化校验！');
}
