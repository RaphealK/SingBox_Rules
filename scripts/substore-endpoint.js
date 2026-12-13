/**
 * Sub-Store 脚本：动态配置与注入 Sing-box (1.14+) 的 Tailscale / Headscale Endpoint
 * 
 * 设计准则：
 * 1. 配置文件模板中默认不包含 control_url、hostname、advertise_tags、auth_key 等私有或设备特定参数
 * 2. 所有上述内容及 1.14 进阶特性完全通过 Sub-Store URL Hash 参数动态传入控制
 * 3. 自动同步 MagicDNS (dns.servers[ts-dns])、控制面直连 DNS 解析与 preferred_by 动态子网路由
 * 
 * 示例 URL 调用参数：
 * https://gh-proxy.com/https://raw.githubusercontent.com/RaphealK/SingBox_Rules/main/scripts/substore-endpoint.js#control_url=https://headscale.example.com&auth_key=tskey-auth-xxxxxx&hostname=windows-singbox&tags=tag:admin,tag:share,tag:relay,tag:user
 * 
 * 支持的动态参数：
 * - control_url / url: Headscale 协调服务器完整地址（不传则保留已有值，显式传空则清除）
 * - hostname: 节点名称（不传则由 Sing-Box 1.14 自动使用系统主机名/设备名）
 * - tags / advertise_tags: 逗号分隔的 ACL 标签列表，支持：
 *     tag:admin, tag:share, tag:relay, tag:user（可省略 tag: 前缀）
 * - auth_key / key: 预授权密钥（不传则通过客户端或 Web 面板交互式登录）
 * - advertise_routes / routes: 逗号分隔的广播内网子网路由 CIDR（如 192.168.1.0/24；不传或传 false 则不广播）
 * - local_cidrs / local_networks / networks: 额外的本地私网、CGNAT 或 ULA 前缀，不参与广播。
 *     已广播私网的网关将它们固定为本地；其他客户端仅在当前默认接口与相应前缀重叠时优先使用本地规则。
 * - accept_routes: 是否接收其他节点广播的子网路由，true 或 false（默认：true）
 * - peer_relay / relay / relay_server_port: 是否作为 Peer Relay 对等中继节点：
 *     传 true 默认监听 40000 端口；传具体数字（如 40000）则监听该端口；不传或传 false 则不作为 Peer Relay 节点
 * - relay_endpoints / relay_server_static_endpoints: 逗号分隔的 Peer Relay 静态公网端点（如 198.51.100.1:40000）
 * - listen_port: WireGuard P2P 监听 UDP 端口（默认：41641）
 * - ssh_server: 是否启用内置 Tailscale SSH/SFTP 服务端，true 或 false
 * - taildrop_directory / taildrop: Taildrop 隔空传文件保存目录
 * - state_directory: 状态持久化目录
 * - advertise_exit_node: 是否将本节点广播为出口节点，true 或 false
 * - exit_node: 指定使用的出口节点名称或 IP，传 none 或空值则清除
 * - exit_node_allow_lan_access: 使用出口节点时是否允许局域网直连，true 或 false
 * - ephemeral: 是否注册为临时节点，true 或 false
 * - tag: Endpoint 标签名称（默认：tailscale-ep）
 * - api_listen / api_secret: 仅对已有 API 生效。监听指定的私网 IP 时必须同时提供至少 16 个字符的强密钥；省略地址可配置回环访问的密钥。
 * - mixed_listen / mixed_username / mixed_password: 指定私网 IP 和本机专用的完整账号，额外启用同端口的 mixed-lan-in，供可信局域网的客户端使用。
 */

function safeDecode(str) {
  try {
    return decodeURIComponent(str);
  } catch (e) {
    return str;
  }
}

function cleanValue(val) {
  if (typeof val !== "string") return val;
  return safeDecode(val.split("#")[0]).trim();
}

function parseArguments() {
  const args = Object.create(null);
  if (typeof $arguments === "object" && $arguments !== null) {
    Object.keys($arguments).forEach(k => {
      const cleanKey = safeDecode(k).trim();
      const rawVal = $arguments[k];
      args[cleanKey] = typeof rawVal === "string" ? cleanValue(rawVal) : rawVal;
    });
  } else if (typeof $arguments === "string") {
    const cleanArgs = $arguments.split("#")[0];
    cleanArgs.split("&").forEach(pair => {
      const idx = pair.indexOf("=");
      if (idx > 0) {
        const key = safeDecode(pair.slice(0, idx)).trim();
        const value = cleanValue(pair.slice(idx + 1) || "");
        args[key] = value;
      } else if (pair) {
        args[safeDecode(pair).trim()] = "";
      }
    });
  }
  return args;
}

function parseList(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(v => cleanValue(String(v))).filter(Boolean);
  return cleanValue(String(val))
    .split(",")
    .map(s => cleanValue(s))
    .filter(Boolean);
}

function parseBool(val, defaultVal) {
  if (val === undefined || val === "") return defaultVal;
  if (typeof val === "boolean") return val;
  const s = cleanValue(String(val)).toLowerCase();
  if (s === "true" || s === "1" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "no") return false;
  return defaultVal;
}

function isValidIPv4(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  return parts.every(p => {
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return false;
    const n = Number(p);
    return n >= 0 && n <= 255;
  });
}

function isValidIPv6(ip) {
  if (!ip.includes(":")) return false;
  if (ip.includes(".")) {
    const lastColon = ip.lastIndexOf(":");
    if (!isValidIPv4(ip.slice(lastColon + 1))) return false;
    ip = ip.slice(0, lastColon + 1) + "0:0";
  }
  const sides = ip.split("::");
  if (sides.length > 2) return false;
  const groups = sides.filter(Boolean).join(":").split(":");
  if (ip === "::") return true;
  if (!groups.every(group => /^[0-9a-f]{1,4}$/i.test(group))) return false;
  return sides.length === 2 ? groups.length < 8 : groups.length === 8;
}

function extractFirstPort(rawList) {
  for (const item of rawList) {
    const s = cleanValue(String(item)).replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "").split("/")[0];
    const m = s.match(/:(\d+)$/);
    if (m) {
      const p = parseInt(m[1], 10);
      if (p > 0 && p <= 65535) return p;
    }
  }
  return 0;
}

/**
 * 规范化并校验 relay_server_static_endpoints（Sing-Box 要求严格为 []netip.AddrPort 即 ip:port 或 [ipv6]:port）
 * 支持自动为纯 IP 补全端口、剥离误加的协议头、过滤布尔字面量与非法非 IP 项，彻底防止 `endpoints[0]: not an ip:port`
 */
function normalizeRelayEndpoints(rawList, fallbackPort) {
  const port = fallbackPort > 0 && fallbackPort <= 65535 ? fallbackPort : 40000;
  const result = [];
  const ignoredTokens = new Set(["true", "false", "1", "0", "yes", "no", "none", "null", "undefined"]);

  rawList.forEach(rawItem => {
    let s = cleanValue(String(rawItem));
    if (!s || ignoredTokens.has(s.toLowerCase())) return;

    // 剥离可能误加的协议头 (如 http://, https://, udp://) 与路径尾缀
    s = s.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "").split("/")[0].trim();
    if (!s || ignoredTokens.has(s.toLowerCase())) return;

    // 1. 带方括号的 IPv6: [2001:db8::1]:40000 或 [2001:db8::1]
    if (s.startsWith("[")) {
      const closeIdx = s.indexOf("]");
      if (closeIdx <= 1) return;
      const ipv6 = s.slice(1, closeIdx);
      if (!isValidIPv6(ipv6)) return;
      const rest = s.slice(closeIdx + 1);
      if (!rest || rest === ":") {
        result.push(`[${ipv6}]:${port}`);
      } else if (rest.startsWith(":")) {
        const portStr = rest.slice(1);
        const p = parseInt(portStr, 10);
        if (p > 0 && p <= 65535 && String(p) === portStr) {
          result.push(`[${ipv6}]:${p}`);
        }
      }
      return;
    }

    // 2. 含多个冒号的裸 IPv6 地址（未加方括号，如 2001:db8::1）
    const firstColon = s.indexOf(":");
    const lastColon = s.lastIndexOf(":");
    if (firstColon !== -1 && firstColon !== lastColon) {
      if (isValidIPv6(s)) {
        result.push(`[${s}]:${port}`);
      }
      return;
    }

    // 3. 含单个冒号: IPv4:port
    if (firstColon !== -1) {
      const host = s.slice(0, firstColon);
      const portStr = s.slice(firstColon + 1);
      const p = parseInt(portStr, 10);
      if (isValidIPv4(host) && p > 0 && p <= 65535 && String(p) === portStr) {
        result.push(`${host}:${p}`);
      } else if (isValidIPv4(host) && !portStr) {
        result.push(`${host}:${port}`);
      }
      return;
    }

    // 4. 不含冒号的纯 IPv4 地址: 自动补全 :port
    if (isValidIPv4(s)) {
      result.push(`${s}:${port}`);
    }
  });

  return result;
}

/**
 * 规范化并校验 advertise_routes（Sing-Box 要求为 []netip.Prefix CIDR 格式）
 */
function normalizeRoutes(rawList) {
  const result = [];
  const ignoredTokens = new Set(["true", "false", "1", "0", "yes", "no", "none", "null", "undefined"]);
  rawList.forEach(rawItem => {
    const s = cleanValue(String(rawItem));
    if (!s || ignoredTokens.has(s.toLowerCase())) return;
    if (s.includes("/")) {
      const fields = s.split("/");
      if (fields.length !== 2) return;
      const [ip, prefixStr] = fields;
      const prefix = parseInt(prefixStr, 10);
      if (isValidIPv4(ip) && prefix >= 0 && prefix <= 32 && String(prefix) === prefixStr) {
        result.push(`${ip}/${prefix}`);
      } else if (isValidIPv6(ip) && prefix >= 0 && prefix <= 128 && String(prefix) === prefixStr) {
        result.push(`${ip}/${prefix}`);
      }
    } else if (isValidIPv4(s)) {
      result.push(`${s}/32`);
    } else if (isValidIPv6(s)) {
      result.push(`${s}/128`);
    }
  });
  return result;
}

// 只接受完整落在 RFC 1918、RFC 6598 或 RFC 4193 范围内的前缀。
function isLocalSubnet(cidr) {
  const [ip, bits] = cidr.split("/");
  const prefix = Number(bits);
  if (ip.includes(":")) return prefix >= 7 && /^f[cd][0-9a-f]{2}:/i.test(ip);
  const [first, second] = ip.split(".").map(Number);
  return (first === 10 && prefix >= 8) ||
    (first === 172 && second >= 16 && second <= 31 && prefix >= 12) ||
    (first === 192 && second === 168 && prefix >= 16) ||
    (first === 100 && second >= 64 && second <= 127 && prefix >= 10);
}

function updateLocalNetworks(route, advertised, explicit) {
  if (!Array.isArray(route.rule_set)) return;
  const localSet = route.rule_set.find(set => set.type === "inline" && set.tag === "local-lan-networks");
  if (!localSet) return;
  const advertisedLocal = advertised.filter(isLocalSubnet);
  const explicitLocal = [...new Set(normalizeRoutes(parseList(explicit)).filter(isLocalSubnet))];
  // 网关的默认接口可能是 WAN；它广播的子网和显式声明的 LAN 均走本地规则。
  const fixed = new Set(["127.0.0.0/8", "::1/128", ...advertisedLocal]);
  if (advertisedLocal.length > 0) {
    explicitLocal.forEach(cidr => fixed.add(cidr));
  }
  localSet.rules = [{ ip_cidr: [...fixed] }];
  if (advertisedLocal.length === 0) {
    // 每条规则单独绑定同一前缀，避免当前连接一个 LAN 时误将另一个 LAN 也视作本地。
    for (const cidr of explicitLocal) {
      localSet.rules.push({ ip_cidr: [cidr], default_interface_address: [cidr] });
    }
  }
}

function replaceEndpointTag(rule, previousTag, tag) {
  if (rule.outbound === previousTag) rule.outbound = tag;
  if (Array.isArray(rule.preferred_by)) {
    rule.preferred_by = rule.preferred_by.map(value => value === previousTag ? tag : value);
  } else if (rule.preferred_by === previousTag) {
    rule.preferred_by = tag;
  }
  if (rule.type === "logical" && Array.isArray(rule.rules)) {
    rule.rules.forEach(child => replaceEndpointTag(child, previousTag, tag));
  }
}

function normalizeTags(tagsInput) {
  return parseList(tagsInput).map(t => (t.startsWith("tag:") ? t : `tag:${t}`));
}

function normalizeDomain(domain) {
  return typeof domain === "string" ? domain.toLowerCase().replace(/\.$/, "") : "";
}

function extractHostname(urlStr) {
  if (typeof urlStr !== "string" || !urlStr) return "";
  const url = /^https?:\/\//i.test(urlStr) ? urlStr : `https://${urlStr}`;
  let host;
  try {
    host = new URL(url).hostname;
  } catch (e) {
    // 部分 Sub-Store 运行环境没有 URL。
    const authority = url.replace(/^https?:\/\//i, "").split(/[/?#]/)[0];
    host = authority.split("@").pop().replace(/:\d+$/, "");
  }
  return /^[a-z0-9_.-]+$/i.test(host) ? normalizeDomain(host) : "";
}

function updateControlDns(rules, previousHost, host) {
  let magicIndex = rules.findIndex(rule => rule.server === "ts-dns");
  const injectedIndex = magicIndex < 0 ? 0 : magicIndex - 1;
  const candidate = rules[injectedIndex];
  // 历史输出没有所有权标记；只移除旧域名、字段及注入位置都吻合的单条规则。
  if (previousHost && previousHost !== host && candidate && Object.keys(candidate).length === 2 &&
      candidate.server === "ali" && Array.isArray(candidate.domain) && candidate.domain.length === 1 &&
      normalizeDomain(candidate.domain[0]) === previousHost) {
    rules.splice(injectedIndex, 1);
    if (magicIndex >= 0) magicIndex--;
  }
  if (!host) return;

  const insertAt = magicIndex < 0 ? 0 : magicIndex;
  const equivalent = rules.slice(0, magicIndex < 0 ? rules.length : magicIndex).some(rule => {
    const domains = Array.isArray(rule.domain) ? rule.domain : [rule.domain];
    return rule.server === "ali" && (rule.action === undefined || rule.action === "route") &&
      (rule.type === undefined || rule.type === "default") &&
      Object.keys(rule).every(key => ["domain", "server", "action", "type"].includes(key)) &&
      domains.some(domain => normalizeDomain(domain) === host);
  });
  if (!equivalent) rules.splice(insertAt, 0, { domain: [host], server: "ali" });
}

function isPrivateListenAddress(address) {
  if (typeof address !== "string") return false;
  if (isValidIPv4(address)) return isLocalSubnet(`${address}/32`);
  if (isValidIPv6(address)) return isLocalSubnet(`${address}/128`);
  return false;
}

function isLoopbackListenAddress(address) {
  return address === "::1" || (typeof address === "string" && address.startsWith("127.") && isValidIPv4(address));
}

function isStrongApiSecret(secret) {
  return typeof secret === "string" && /^[\x21-\x7e]{16,}$/.test(secret) &&
    !/^(.)\1+$/.test(secret) && !/change[-_]?me|placeholder|^(password|passwd|secret|your[-_]?token|example)/i.test(secret);
}

function apiOrigin(api, address) {
  const tls = api.tls && api.tls.enabled;
  const protocol = tls ? "https" : "http";
  const port = api.listen_port;
  const host = address.includes(":") ? `[${address}]` : address;
  const origin = `${protocol}://${host}${port && port !== (tls ? 443 : 80) ? `:${port}` : ""}`;
  try {
    return new URL(origin).origin;
  } catch (e) {
    return origin;
  }
}

function updateApiListener(config, args) {
  const api = Array.isArray(config.services) && config.services.find(service => service.type === "api");
  if (!api) return;

  const secret = args.api_secret;
  const validSecret = isStrongApiSecret(secret);
  const requested = args.api_listen;
  const previous = api.listen;
  const local = isLoopbackListenAddress(previous) ? previous : "127.0.0.1";
  api.listen = isLoopbackListenAddress(requested) || (validSecret && isPrivateListenAddress(requested)) ? requested : local;
  if (validSecret) api.secret = secret;
  else delete api.secret;
  delete api.access_control_allow_private_network;

  // 旧模板未设置来源时，API 使用通配 CORS；为已有输出补齐同端口的本机来源。
  const origins = Array.isArray(api.access_control_allow_origin) ? api.access_control_allow_origin : [api.access_control_allow_origin];
  const previousOrigin = isPrivateListenAddress(previous) ? apiOrigin(api, previous) : "";
  const allowed = origins.filter(origin => typeof origin === "string" && origin && origin !== "*" && origin !== previousOrigin);
  if (allowed.length === 0) allowed.push(apiOrigin(api, "127.0.0.1"), apiOrigin(api, "localhost"));
  if (requested === api.listen) allowed.push(apiOrigin(api, api.listen));
  api.access_control_allow_origin = [...new Set(allowed)];
}

function updateMixedRule(rule, enabled, lanTag) {
  if (rule.inbound !== undefined) {
    const tags = Array.isArray(rule.inbound) ? rule.inbound : [rule.inbound];
    if (enabled && tags.includes("mixed-in") && !tags.includes(lanTag)) {
      rule.inbound = [...tags, lanTag];
    } else if (!enabled && tags.includes("mixed-in") && tags.includes(lanTag)) {
      const remaining = tags.filter(tag => tag !== lanTag);
      rule.inbound = remaining.length === 1 ? remaining[0] : remaining;
    }
  }
  if (rule.type === "logical" && Array.isArray(rule.rules)) {
    rule.rules.forEach(child => updateMixedRule(child, enabled, lanTag));
  }
}

function updateMixedListener(config, args) {
  if (!Array.isArray(config.inbounds)) return;
  const mixed = config.inbounds.find(inbound => inbound.type === "mixed" && inbound.tag === "mixed-in");
  const lanTag = "mixed-lan-in";
  const previous = config.inbounds.findIndex(inbound => inbound.tag === lanTag);
  const { mixed_listen: listen, mixed_username: username, mixed_password: password } = args;
  // SOCKS5 用户名和密码最多各 255 字节；HTTP Basic 的用户名不能含冒号。
  const managed = previous >= 0 && config.inbounds[previous].type === "mixed";
  const valid = Boolean(mixed && (previous < 0 || managed) && isPrivateListenAddress(listen) && typeof username === "string" &&
    /^[\x21-\x7e]{1,255}$/.test(username) && !username.includes(":") &&
    typeof password === "string" && /^[\x20-\x7e]{1,255}$/.test(password));

  if (mixed && !isLoopbackListenAddress(mixed.listen)) mixed.listen = "127.0.0.1";
  if (valid) {
    const lan = { type: "mixed", tag: lanTag, listen, listen_port: mixed.listen_port, users: [{ username, password }] };
    if (previous < 0) config.inbounds.push(lan);
    else config.inbounds[previous] = lan;
  } else if (managed) {
    config.inbounds.splice(previous, 1);
  }

  if (config.route && Array.isArray(config.route.rules)) {
    config.route.rules.forEach(rule => updateMixedRule(rule, valid, lanTag));
  }
}

function process() {
  const isString = typeof $content === "string";
  let config;
  try {
    config = isString ? JSON.parse($content) : $content;
  } catch (e) {
    console.log("解析 Sing-box 配置失败");
    return $content;
  }

  if (typeof config !== "object" || config === null) {
    return $content;
  }

  const args = parseArguments();

  const tag = args.tag || "tailscale-ep";
  const controlUrlArg = args.control_url !== undefined ? args.control_url : args.url;
  const authKey = args.auth_key || args.key || "";
  const hostname = args.hostname || "";
  const rawTags = args.advertise_tags || args.tags || "";

  // 1. 确保顶层 endpoints 数组存在
  if (!Array.isArray(config.endpoints)) {
    config.endpoints = [];
  }

  // 2. 查找已存在的 tailscale endpoint 或新建精简默认结构
  let tsEndpoint = config.endpoints.find(
    ep => ep.type === "tailscale" || ep.tag === tag
  );

  const previousTag = (tsEndpoint && tsEndpoint.tag) || "tailscale-ep";
  const previousControlHost = extractHostname(tsEndpoint && tsEndpoint.control_url);
  if (!tsEndpoint) {
    tsEndpoint = {
      type: "tailscale",
      tag: tag,
      accept_routes: true,
      listen_port: 41641
    };
    config.endpoints.push(tsEndpoint);
  } else {
    tsEndpoint.type = "tailscale";
    tsEndpoint.tag = tag;
  }

  // 3. 按需注入参数；只在显式传参时切换或清除现有控制面。
  if (typeof controlUrlArg === "string") {
    if (controlUrlArg) tsEndpoint.control_url = controlUrlArg;
    else delete tsEndpoint.control_url;
  }
  if (authKey) {
    tsEndpoint.auth_key = authKey;
  } else {
    delete tsEndpoint.auth_key;
  }
  if (hostname) {
    tsEndpoint.hostname = hostname;
  } else {
    delete tsEndpoint.hostname;
  }
  if (rawTags && rawTags !== "false") {
    tsEndpoint.advertise_tags = normalizeTags(rawTags);
  } else {
    delete tsEndpoint.advertise_tags;
  }

  // 3.1 是否接收地址（accept_routes，默认保留模板值 true，可通过 accept_routes=false 关闭）
  const acceptRoutesArg = args.accept_routes !== undefined ? args.accept_routes : args.accept;
  if (acceptRoutesArg !== undefined && acceptRoutesArg !== "") {
    tsEndpoint.accept_routes = parseBool(acceptRoutesArg, true);
  }

  // 3.2 是否广播内网地址（advertise_routes / routes，不传或传 false 则不广播）
  const rawRoutes = args.advertise_routes !== undefined ? args.advertise_routes : args.routes;
  if (rawRoutes && rawRoutes !== "false" && rawRoutes !== "0") {
    const routeList = normalizeRoutes(parseList(rawRoutes));
    if (routeList.length > 0) {
      tsEndpoint.advertise_routes = routeList;
    } else {
      delete tsEndpoint.advertise_routes;
    }
  } else {
    delete tsEndpoint.advertise_routes;
  }

  // 3.3 是否作为 Peer Relay 节点（peer_relay / relay / relay_server_port & relay_endpoints / relay_server_static_endpoints）
  const rawRelay =
    args.relay_server_port !== undefined
      ? args.relay_server_port
      : args.peer_relay !== undefined
      ? args.peer_relay
      : args.relay;
  const rawRelayEndpoints =
    args.relay_server_static_endpoints !== undefined
      ? args.relay_server_static_endpoints
      : args.relay_endpoints;
  const rawEndpointsList =
    rawRelayEndpoints && rawRelayEndpoints !== "false" && rawRelayEndpoints !== "0"
      ? parseList(rawRelayEndpoints)
      : [];

  if (rawRelay !== undefined && rawRelay !== "") {
    const relayStr = cleanValue(String(rawRelay)).toLowerCase();
    if (relayStr === "false" || relayStr === "0" || relayStr === "no") {
      delete tsEndpoint.relay_server_port;
      delete tsEndpoint.relay_server_static_endpoints;
    } else if (relayStr === "true" || relayStr === "yes") {
      // 若传 peer_relay=true，优先从静态端点提取端口，否则默认使用 40000
      const inferredPort = extractFirstPort(rawEndpointsList) || 40000;
      const validEndpoints = normalizeRelayEndpoints(rawEndpointsList, inferredPort);
      tsEndpoint.relay_server_port = inferredPort;
      if (validEndpoints.length > 0) {
        tsEndpoint.relay_server_static_endpoints = validEndpoints;
      } else {
        delete tsEndpoint.relay_server_static_endpoints;
      }
    } else {
      const parsedPort = parseInt(relayStr, 10);
      if (!isNaN(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
        const validEndpoints = normalizeRelayEndpoints(rawEndpointsList, parsedPort);
        tsEndpoint.relay_server_port = parsedPort;
        if (validEndpoints.length > 0) {
          tsEndpoint.relay_server_static_endpoints = validEndpoints;
        } else {
          delete tsEndpoint.relay_server_static_endpoints;
        }
      } else {
        delete tsEndpoint.relay_server_port;
        delete tsEndpoint.relay_server_static_endpoints;
      }
    }
  } else if (rawEndpointsList.length > 0) {
    // 仅传了 relay_endpoints 时：必须校验出合法静态端点才开启 Peer Relay
    const inferredPort = extractFirstPort(rawEndpointsList) || 40000;
    const validEndpoints = normalizeRelayEndpoints(rawEndpointsList, inferredPort);
    if (validEndpoints.length > 0) {
      tsEndpoint.relay_server_port = inferredPort;
      tsEndpoint.relay_server_static_endpoints = validEndpoints;
    } else {
      delete tsEndpoint.relay_server_port;
      delete tsEndpoint.relay_server_static_endpoints;
    }
  } else {
    delete tsEndpoint.relay_server_port;
    delete tsEndpoint.relay_server_static_endpoints;
  }

  // 3.4 其他可选参数
  if (args.listen_port !== undefined && args.listen_port !== "") {
    const lp = parseInt(cleanValue(String(args.listen_port)), 10);
    if (!isNaN(lp) && lp > 0 && lp <= 65535) {
      tsEndpoint.listen_port = lp;
    }
  }
  if (args.state_directory) {
    tsEndpoint.state_directory = args.state_directory;
  }
  if (args.taildrop_directory || args.taildrop) {
    tsEndpoint.taildrop_directory = args.taildrop_directory || args.taildrop;
  }
  if (args.ssh_server !== undefined && args.ssh_server !== "") {
    if ( !parseBool(args.ssh_server, true) ) {
      delete tsEndpoint.ssh_server;
    } else {
      tsEndpoint.ssh_server = true;
    }
  }
  if (args.advertise_exit_node !== undefined && args.advertise_exit_node !== "") {
    tsEndpoint.advertise_exit_node = parseBool(args.advertise_exit_node, false);
  }
  if (typeof args.exit_node === "string") {
    if (args.exit_node && args.exit_node.toLowerCase() !== "none") tsEndpoint.exit_node = args.exit_node;
    else delete tsEndpoint.exit_node;
  }
  if (args.exit_node_allow_lan_access !== undefined && args.exit_node_allow_lan_access !== "") {
    tsEndpoint.exit_node_allow_lan_access = parseBool(args.exit_node_allow_lan_access, false);
  }
  if (args.ephemeral !== undefined && args.ephemeral !== "") {
    tsEndpoint.ephemeral = parseBool(args.ephemeral, false);
  }

  // 4. 自动同步 MagicDNS 与控制面直连 DNS 解析
  const controlHost = extractHostname(tsEndpoint.control_url);
  if (config.dns) {
    if (Array.isArray(config.dns.servers)) {
      let tsDns = config.dns.servers.find(s => s.type === "tailscale" || s.tag === "ts-dns");
      if (tsDns) {
        tsDns.endpoint = tag;
        tsDns.accept_search_domain = true;
      } else {
        config.dns.servers.push({
          tag: "ts-dns",
          type: "tailscale",
          endpoint: tag,
          accept_search_domain: true
        });
      }
    }
    if (Array.isArray(config.dns.rules)) {
      let tsDnsRule = config.dns.rules.find(r => r.server === "ts-dns");
      if (tsDnsRule) {
        tsDnsRule.preferred_by = "ts-dns";
      }
      updateControlDns(config.dns.rules, previousControlHost, controlHost);
    }
  }

  // 5. 自动同步路由规则 (route.rules)
  if (config.route) {
    const explicit = args.local_cidrs !== undefined ? args.local_cidrs :
      args.local_networks !== undefined ? args.local_networks : args.networks;
    updateLocalNetworks(config.route, tsEndpoint.advertise_routes || [], explicit);
    if (previousTag !== tag && Array.isArray(config.route.rules)) {
      config.route.rules.forEach(rule => replaceEndpointTag(rule, previousTag, tag));
    }
  }

  updateApiListener(config, args);
  updateMixedListener(config, args);
  return isString ? JSON.stringify(config, null, 2) : config;
}

// Sub-Store 官方执行入口
if (typeof $content !== "undefined") {
  $content = process();
}
