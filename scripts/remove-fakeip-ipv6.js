/**
 * 移除桌面端 fakeip 的 IPv6 段（inet6_range）。
 *
 * 根因：fake-ip IPv6 使用 fc00::/18，落在 IPv6 ULA（fc00::/7）范围内。
 * Chromium 的 Private Network Access (PNA) 检查会把该地址空间判定为
 * "local / private network"，于是公网页面请求这类资源时返回：
 *   net_error = -385 (ERR_BLOCKED_BY_PRIVATE_NETWORK_ACCESS_CHECKS)
 * 直接表现为图片加载失败 —— Chrome Web Store 安装扩展时报
 * "Image decode failed"（lh3.googleusercontent.com 走 fake-ip IPv6）。
 *
 * 修复：桌面三端移除 fakeip 的 inet6_range，让 AAAA 查询返回空，
 * 客户端回落到 IPv4 fake-ip（198.19.0.0/16，属于公网测试段
 * 198.18.0.0/15，Chromium 视为 kPublic，PNA 放行）。
 *
 * 手机端（android/iphone）本就无 inet6_range（ipv4_only），无需改动。
 */
import fs from 'node:fs';
import path from 'node:path';

const FILES = ['openwrt', 'linux', 'windows'];

function patch(name) {
  const p = path.resolve('config', `${name}.json`);
  let src = fs.readFileSync(p, 'utf-8');
  const before = src;

  // 精确移除 inet6_range 那一行（含其后的逗号）
  // 形如：      "inet4_range": "198.19.0.0/16",\n        "inet6_range": "fc00::/18"
  src = src.replace(
    /("inet4_range": "198\.19\.0\.0\/16"),\s*\n\s*"inet6_range":\s*"[^"]*"/,
    '$1'
  );

  if (src === before) {
    throw new Error(`${name}: 未找到可移除的 inet6_range`);
  }

  // 校验 JSON 仍然合法
  const json = JSON.parse(src);
  const fp = json.dns.servers.find(s => s.type === 'fakeip');
  if (!fp) throw new Error(`${name}: fakeip server 丢失`);
  if (fp.inet6_range) throw new Error(`${name}: inet6_range 仍存在`);
  if (fp.inet4_range !== '198.19.0.0/16') throw new Error(`${name}: inet4_range 异常: ${fp.inet4_range}`);

  fs.writeFileSync(p, src, 'utf-8');
  console.log(`[OK] ${name.padEnd(8)} fakeip: inet4=${fp.inet4_range}  inet6=已移除`);
}

console.log('======== 移除桌面端 fakeip IPv6 段（修复 Chromium PNA 拦截）========\n');
FILES.forEach(patch);
console.log('\n完成。');
