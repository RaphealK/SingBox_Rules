/**
 * 把 route 段的 sniff 与 BlockAD 规则提到最前面。
 *
 * 目的：让 BlockAD 在「geoip-cn → 直连」这条 bypass 规则之前生效。
 * 原顺序里第 1 条规则就按目标 IP 是否属于 geoip-cn 直接 bypass 直连，
 * 于是命中 BlockAD 的国内广告域名（如 beacon.qq.com）根本走不到 reject，
 * 导致国内广告/埋点漏拦。
 *
 * 为什么必须连 sniff 一起提前：
 * BlockAD 是域名规则集，sing-box 只有先 sniff 出域名才能做域名匹配。
 * 因此顺序必须是 sniff → BlockAD → geoip-cn bypass。
 *
 * 实现方式：文本级手术。定位 route.rules 数组，用括号匹配切出每个
 * 规则对象的完整文本，只重排数组元素的顺序，文件其余部分逐字节不变。
 */
import fs from 'node:fs';
import path from 'node:path';

const FILES = ['openwrt', 'linux', 'windows', 'android', 'iphone'];

/** 从 start（指向 '{'）开始，找到与之匹配的 '}' 的下标。跳过字符串内部。 */
function matchBrace(src, start) {
  if (src[start] !== '{' && src[start] !== '[') return -1;
  const open = src[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (c === '\\') { i++; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 定位 route 对象内的 "rules": [ ... ]，返回数组内容的起止下标。 */
function findRouteRulesArray(src) {
  const routeIdx = src.search(/"route"\s*:\s*\{/);
  if (routeIdx < 0) throw new Error('未找到 route 对象');
  const arrIdx = src.indexOf('"rules"', routeIdx);
  if (arrIdx < 0) throw new Error('未找到 route.rules');
  const bracketStart = src.indexOf('[', arrIdx);
  const bracketEnd = matchBrace(src, bracketStart);
  if (bracketStart < 0 || bracketEnd < 0) throw new Error('route.rules 数组不完整');
  return { bracketStart, bracketEnd };
}

/** 把数组内容切成一个个顶层元素（含前后空白）。 */
function splitElements(src, bracketStart, bracketEnd) {
  const inner = src.slice(bracketStart + 1, bracketEnd);
  const els = [];
  let i = 0;
  while (i < inner.length) {
    // 跳过空白与逗号
    while (i < inner.length && /[\s,]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    const start = i;
    if (inner[i] !== '{') throw new Error('route 规则元素不是对象，位置 ' + i);
    const end = matchBrace(inner, start);
    if (end < 0) throw new Error('规则对象括号不匹配');
    els.push(inner.slice(start, end + 1));
    i = end + 1;
  }
  return els;
}

function patchFile(name) {
  const p = path.resolve('config', `${name}.json`);
  const src = fs.readFileSync(p, 'utf-8');

  const { bracketStart, bracketEnd } = findRouteRulesArray(src);
  const els = splitElements(src, bracketStart, bracketEnd);

  const isSniff = s => /"action"\s*:\s*"sniff"/.test(s);
  const isBlockAD = s => /"rule_set"\s*:\s*"BlockAD"/.test(s) && /"action"\s*:\s*"reject"/.test(s);

  const sniffIdx = els.findIndex(isSniff);
  const adIdx = els.findIndex(isBlockAD);
  if (sniffIdx < 0 || adIdx < 0) throw new Error(`${name}: 未找到 sniff 或 BlockAD 规则`);
  if (sniffIdx < adIdx) {
    // 已经提前过（例如脚本重复执行）
    const already = els[0] && isSniff(els[0]) && els[1] && isBlockAD(els[1]);
    if (already) { console.log(`[SKIP] ${name} 顺序已是 sniff→BlockAD`); return; }
  }

  const sniffEl = els[sniffIdx];
  const adEl = els[adIdx];
  const rest = els.filter((_, i) => i !== sniffIdx && i !== adIdx);

  // 缩进：取数组 '[' 之后第一个非空白行的缩进（即规则元素的缩进层级）
  const tail = src.slice(bracketStart + 1);
  const indentMatch = tail.match(/\n([ \t]*)\S/);
  const indent = indentMatch ? indentMatch[1] : '      ';

  const rebuilt = '\n' +
    indent + sniffEl + ',\n' +
    indent + adEl + ',\n' +
    rest.map(e => indent + e).join(',\n') + '\n' +
    indent.slice(0, Math.max(0, indent.length - 2));

  const next = src.slice(0, bracketStart + 1) + rebuilt + src.slice(bracketEnd);
  const json = JSON.parse(next);

  // 断言
  const r = json.route.rules;
  if (r[0].action !== 'sniff') throw new Error(`${name}: 第1条不是 sniff`);
  if (r[1].rule_set !== 'BlockAD') throw new Error(`${name}: 第2条不是 BlockAD`);
  if (r.length !== els.length) throw new Error(`${name}: 规则数量变化 ${els.length} -> ${r.length}`);

  fs.writeFileSync(p, next, 'utf-8');
  console.log(`[OK] ${name.padEnd(8)} route.rules=${r.length}  顺序: sniff → BlockAD → geoip-cn bypass`);
}

console.log('======== 将 BlockAD 提到 geoip-cn 直连规则之前 ========');
console.log('顺序: sniff（嗅探域名）→ BlockAD（拦广告）→ geoip-cn（国内直连）\n');
FILES.forEach(patchFile);
console.log('\n完成。');
