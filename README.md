# Sing-Box 配置与分流规则维护参考

本仓库维护适用于 **Sing-Box 官方内核（1.14+）** 的五端（Windows / Linux / OpenWrt / Android / iPhone）配置与配套 FakeIP 过滤规则集。

Android Root 模板的升级目标为 sing-box `1.15.0-beta.1`。TUN 省略 `stack`，由 1.15 自动启用 sing-tun 自研栈，并以 `dns_mode: hijack` 显式保留 DNS 劫持。`auto_redirect` 通过 SFA 的 Root 服务或 Root shell 启用，热点、转发及预匹配的实际效果取决于手机内核支持。更换客户端或内核版本后，重新载入 Sub-Store 生成的配置即可使用。[1.15 TUN 文档](https://github.com/SagerNet/sing-box/blob/v1.15.0-beta.1/docs/configuration/inbound/tun.md)

Android 连接 `KsRouter` 或 `KsRouter-5G` 时，普通 DNS 优先使用 `local`，进入路由的连接优先走 `🎯 Direct`，包括原本会交给 `tailscale-ep` 的目标。此时用设备的局域网地址访问家中服务。离开这两个 SSID 后，新连接恢复常规分流。SFA 需要能读取当前 Wi-Fi 名称。[SFA Wi-Fi 匹配说明](https://sing-box.sagernet.org/clients/android/features/#tun)

---

## 1. 目录结构

```text
├── config/
│   ├── loon_iphone.conf      # Loon 公开模板，订阅与证书在本地设置
│   ├── windows.json          # Windows 桌面端配置（支持 Bridge 驱动级直连）
│   ├── linux.json            # Linux 桌面/旁路由端配置（支持内核级 action: bypass）
│   ├── openwrt.json          # OpenWrt 路由器配置（含 Tailscale/BlockAD/Game 等专属规则）
│   ├── android.json          # Android 移动端配置（针对 Root 设备，支持内核 bypass + App 包名分流）
│   └── iphone.json           # iPhone / iPad 移动端配置（适配 iOS 沙盒与原生 Headscale 端点）
├── rules/
│   ├── fakeipfilter-cn.json  # 国内 FakeIP 过滤规则集（走阿里 DoH 解析真实 IP）
│   └── fakeipfilter-!cn.json # 海外 FakeIP 过滤规则集（走 google DoH 解析真实 IP）
├── scripts/
│   └── substore-endpoint.js  # Sub-Store 动态注入 Headscale / Tailscale Endpoint 的专用脚本
└── README.md                 # 配置差异对照与维护速查文档
```

---

## 2. 五端配置差异速查表

五端配置的 **`dns` 核心逻辑、`http_clients`、`route.rule_set` 基础集以及核心分流规则一致**，仅在底层网络栈适配、后台管理服务与特有分流规则上存在平台差异：

| 模块 / 配置项 | `windows.json` (Windows) | `linux.json` (Linux) | `openwrt.json` (OpenWrt) | `android.json` (Android Root) | `iphone.json` (iPhone) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **特殊出站 (`outbounds`)** | 额外包含 `🌉 Bridge` (bridge) | 无 | 无 | 无 | 无 |
| **快速直连与 Tailscale** | 本地网段优先直连，其余符合条件的国内和私网地址可走 Bridge | 非全局模式下，TUN 入站的国内公网地址可走 `bypass` | 同 Linux，已知本地子网优先于异地同号子网 | 使用 TUN 快速直连和应用分流 | 使用普通直连出站和业务分流 |
| **TUN 入站** | `platform.http_proxy` (`127.0.0.1:7890`) | `auto_redirect: true`, `exclude_mptcp: true` | `auto_redirect: true`, `exclude_mptcp: true` | `auto_redirect: true`, `strict_route: true`, `platform.http_proxy` | `strict_route: true`, `platform.http_proxy` |
| **HTTP 下载客户端 (`http_clients`)** | `detour: 🎯 Direct` | `detour: 🎯 Direct` | `detour: 🎯 Direct` | `detour: 🎯 Direct` | `engine: "apple"`, `detour: 🎯 Direct` |
| **混合入站** | `127.0.0.1:7890` | `127.0.0.1:7890` | `127.0.0.1:7890` | `127.0.0.1:7890` | `127.0.0.1:7890` |
| **API 服务 (`services[api]`)** | `127.0.0.1:9090` | `127.0.0.1:9090` | `127.0.0.1:7714` | 由客户端管理 | 由客户端管理 |
| **缓存文件** | `store_fakeip: true`, `store_dns: true` | `path: /etc/sing-box/cache.db`, `store_fakeip: true`, `store_dns: true` | `path: /etc/sing-box/cache.db`, `store_fakeip: true`, `store_dns: true` | `store_fakeip: true` | `store_fakeip: true` |
| **NTP 同步** | 启用 (`cn.pool.ntp.org`, 直连 `🎯 Direct`) | 启用 (`cn.pool.ntp.org`, 直连 `🎯 Direct`) | 无（由 OpenWrt 系统自带 `sysntpd` 接管） | 无 | 无 |
| **Headscale / Tailscale** | ✅ 原生端点 (`tailscale-ep`) | ✅ 原生端点 (`tailscale-ep`) | ✅ 原生端点 (`tailscale-ep`) | ✅ 原生端点 (`tailscale-ep`) | ✅ 原生端点 (`tailscale-ep`) |
| **应用包名分流 (`package_name`)** | 无 | 无 | 无 | ✅ 微信/支付宝/网银/高德 App 强制直连防风控 | 无（iOS 系统沙盒限制） |
| **策略组命名风格** | **统一 Emoji + 英文**（支持各业务组独立选节点） | **统一 Emoji + 英文**（支持各业务组独立选节点） | **统一 Emoji + 英文**（支持各业务组独立选节点） | **统一 Emoji + 英文**（支持各业务组独立选节点） | **统一 Emoji + 英文**（支持各业务组独立选节点） |
| **DNS 架构** | 阿里／Google DoH、`evaluate`、双栈 FakeIP | 同 Windows | 同 Windows，`local` 可解析 LAN 邻居名称 | 双栈 FakeIP，家庭 Wi-Fi 优先 `local` | 双栈 FakeIP |
| **Game & Steam 规则** | **三层优化**（国服/下载直连，联机直连，社区/商店代理） | **三层优化**（国服/下载直连，联机直连，社区/商店代理） | **三层优化**（国服/下载直连，联机直连，社区/商店代理） | **三层优化**（国服/下载直连，联机直连，社区/商店代理） | **三层优化**（国服/下载直连，联机直连，社区/商店代理） |
| **Apple 服务** | 统一直连（`🎯 Direct`） | 统一直连（`🎯 Direct`） | 统一直连（`🎯 Direct`） | 统一直连（`🎯 Direct`） | 统一直连（`🎯 Direct`） |
| **家庭透明代理与直连模式** | Direct 模式的普通 DNS 使用 `local`，保留前置规则 | 同 Windows，符合条件时走内核 `bypass` | 家庭透明代理宿主 | 家庭 Wi‑Fi 优先直连并使用 `local`，离家恢复当前模式 | 普通流量按所选模式分流 |

---

## 3. 公共核心架构与日常维护指南

修改以下公共模块时，请保持 `windows.json`、`linux.json`、`openwrt.json`、`android.json`、`iphone.json` 五端同步更新：

### 3.1 DNS 解析流水线 (`dns`)
1. **地址族**。五端 TUN 和 FakeIP 地址池均支持 IPv4 和 IPv6。DNS 拒绝 `HTTPS` 和 `SVCB`。Android 和 iPhone 按**物理接口是否真有公网 IPv6**（`network_interface_address` 判断 `2000::/3`）决定 AAAA：接口无公网 IPv6 时返回 `NOERROR` 空应答，有则正常解析，蜂窝与 Wi-Fi 各自独立判断。不支持 `default_interface_address` 的 Apple 图形客户端用同一能力判断。该判断不依赖 SSID，避免 iOS 切网后 `wifi_ssid` 条件滞留（[sing-box#1497](https://github.com/SagerNet/sing-box/issues/1497)）。内部域名查询采用 `prefer_ipv4`，也可使用 IPv6 地址。
2. **MagicDNS 与模式**。Tailscale 管理的名称优先交给 `ts-dns`，Android 在家庭 Wi-Fi 时优先使用 `local`。自定义 Headscale 控制域名由 Sub-Store 注入阿里 DoH 例外。Direct 模式的普通查询使用 `local`，Global 模式和常规兜底仅将 A 和 AAAA 交给 FakeIP。TXT、MX 等查询继续走可处理这些记录的解析规则。
3. **DoH 上游**。阿里 DoH 使用 IP 地址直连，Google DoH 通过 `🌍 Proxy`，国内及海外过滤表分别指定需要返回真实 IP 的域名。
4. **国内域名补充识别**。未命中已有分类的 A 和 AAAA 查询可先用 Google DoH 携带 `223.5.5.0/24` ECS 求值。应答 IP 命中国内 IPv4 或 IPv6 地址段时，再交给阿里 DoH 解析。该过程保持串行。

### 3.2 新增或调整分流规则
五端 sing-box 的业务域名分类来自 [V2Fly 社区域名库](https://github.com/v2fly/domain-list-community)，客户端直接订阅 [SagerNet 构建的 `.srs`](https://github.com/SagerNet/sing-geosite/tree/rule-set)。AI 使用 `geosite-category-ai-!cn`，先于 Google 和 Microsoft 匹配；微软和 Steam 的国内子集分别使用 `geosite-microsoft@cn`、`geosite-steam@cn`。Steam 商店与社区保留本地精确主机例外，PayPal 和加密货币域名交给 Wallet。

`ChinaIPs` 用于国内 IPv4／IPv6 应答与连接匹配，`geoip-telegram` 用于 Telegram 的字面 IP 连接。两份地址表均由 [Loyalsoldier/geoip](https://github.com/Loyalsoldier/geoip/tree/release/srs) 发布。`BlockAD` 继续使用 217heidai，FakeIP 例外由本仓库维护。

Loon 的 Steam 国内下载、游戏下载等业务继续订阅 [ACL4SSR 文本列表](https://github.com/ACL4SSR/ACL4SSR/tree/master/Clash)。AI 使用 [V2Fly 分类的 strict 文本版](https://surge.bojin.co/geosite/strict/category-ai-!cn)，排在 Google、GitHub 和 Microsoft 之前。[微软国内域名](https://surge.bojin.co/geosite/microsoft@cn)走直连，优先级在 OneDrive 之后、通用 Microsoft 之前。

新增业务分类时，先核对上游类别名称和大小写，再在五端同步修改以下位置。

1. 在 `route.rule_set` 的远程规则集中注册类别，确认对应的 `.srs` 已发布。
2. 在 `route.rules` 中把具体业务放在覆盖它的宽泛分类之前，例如 YouTube 先于 Google、OneDrive 先于 Microsoft。
3. 如需独立选择节点，在 `outbounds` 中增加策略组并将其加入 `🌐 Global`。

### 3.3 维护 FakeIP 过滤列表 (`rules/`)
- 若国内应用/网银/本地服务因 FakeIP 异常，将域名补充至 [`rules/fakeipfilter-cn.json`](file:///d:/Git/SingBox_Rules/rules/fakeipfilter-cn.json)。
- 若海外游戏/语音/STUN/NTP 服务因 FakeIP 异常，将域名补充至 [`rules/fakeipfilter-!cn.json`](file:///d:/Git/SingBox_Rules/rules/fakeipfilter-!cn.json)。
- 五端订阅本仓库 `main` 上的两份过滤表，须推送后客户端才会按更新周期获取。Fork 时可将对应 URL 指向自己的仓库。

---

## 4. Sub-Store 节点填充脚本参考

五端配置文件中的 `🌍 Proxy` 核心代理策略组默认留空 `"outbounds": []`，杜绝自动更新时默认回退到直连，统一通过 **Sub-Store** 远程脚本自动填充节点：

```text
https://gh-proxy.com/https://raw.githubusercontent.com/xream/scripts/main/surge/modules/sub-store-scripts/sing-box/template.js#type=组合订阅&name=singbox&outbound=🕳ℹ️手动选择|自动选择🏷ℹ️^(?!.*(?:官网|剩余|流量|套餐|免费|订阅|到期时间|直连|GB|Expire Date|Traffic|ExpireDate)).*🕳ℹ️香港手动🏷ℹ️^(?!.*(?:ZJ|zijian|自建)).*(🇭🇰|HK|hk|香港|港|HongKong)🕳ℹ️日本手动🏷ℹ️^(?!.*(?:ZJ|zijian|自建)).*(🇯🇵|JP|jp|日本|日|Japan)🕳ℹ️狮城手动🏷ℹ️^(?!.*(?:ZJ|zijian|自建)).*(新加坡|坡|狮城|SG|Singapore)🕳ℹ️美国手动🏷ℹ️^(?!.*(?:ZJ|zijian|自建|AUS|RUS)).*(🇺🇸|US|us|美国|美|United States)
```

### 参数修改说明
- `type=组合订阅`：若使用单条订阅请改为 `type=单条订阅`（或省略 `type` 参数）。
- `name=singbox`：需与你在 Sub-Store 中创建的订阅/组合订阅名称一致。
- `🕳ℹ️策略组名称🏷ℹ️正则表达式`：用于将匹配的节点注入对应策略组，如需排除或包含自建节点，可按需调整正则中的 `(?!.*(?:ZJ|zijian|自建))` 条件。

> [!TIP]
> **五端 Sub-Store 节点注入参考（支持业务组独立选节点）**：
> 当前配置已精简为统一 Emoji 英文命名，若希望 `🌍 Proxy` 拥有全部节点，且 `🤖 AI`、`📹 YouTube`、`🔍 Google` 等业务组也能单独点选具体节点，可在 Sub-Store 模板参数中指定：
> ```text
> #outbound=🕳ℹ️🌍 Proxy|🤖 AI|📹 YouTube|🔍 Google|🐙 GitHub|✈️ Telegram|💳 Wallet|🎮 Steam|Ⓜ️ Microsoft|☁️ OneDrive🏷ℹ️^(?!.*(?:官网|剩余|流量|套餐|免费|订阅|到期时间|直连|GB|Expire Date|Traffic|ExpireDate)).*
> ```
> 这样在 Web 面板中，每个业务组既能默认选择跟随 `🌍 Proxy`，也能直接勾选某个特定国家或线路的独立节点。

---

## 5. Sub-Store 动态配置 Tailscale / Headscale Endpoint (1.14 全特性) 脚本

五端配置文件模板中默认**不硬编码** `control_url`、`hostname`、`advertise_tags`、`auth_key`、`advertise_routes` 等私有信息与冗余规则，全部通过专属脚本 [`scripts/substore-endpoint.js`](file:///d:/Git/SingBox_Rules/scripts/substore-endpoint.js) 的 URL Hash 参数动态传入控制。

### 五端内置 1.14 精简架构与能力概览
- **零硬编码默认模板**：默认仅开启 `accept_routes: true`、`listen_port: 41641` 及平台对应的 `ssh_server: true`（`iphone.json` 因 iOS 沙盒限制不开启）。
- **原生 MagicDNS (`ts-dns`)**：启用 `accept_search_domain: true` 与 `preferred_by: "ts-dns"`，支持单标签短主机名直连。
- **Tailscale 出站范围**。五端先匹配本地网段，再检查 `preferred_by`。只有已知目标地址或全部 DNS 候选地址都属于 RFC 1918 私网、`100.64.0.0/10` 或 `fc00::/7` 时，才允许走 Tailscale。公私混合应答继续按普通路由处理，`mixed-in` 解析后也执行同一检查。
- **Tailnet 地址兜底**。本地直连与 Tailscale 匹配之后，如果目标 IP 或全部解析候选都在 `100.64.0.0/10`，其余连接会被拒绝。公私混合应答继续按普通规则处理。Android 家庭 Wi‑Fi 直连是前置例外。
- **本地子网优先**。本机回环和本设备发布的私有子网优先直连。在固定网关上，可用 `local_cidrs` 补充与远端重叠的本地网段，例如只在 LAN 使用的 IPv6 ULA。
- **全动态传参注入**：支持按需注入 `control_url`、`hostname`、`auth_key`、`advertise_routes` 及 ACL 标签（如 `tag:admin`、`tag:share`、`tag:relay`、`tag:user`）。

### 使用方法
在 Sub-Store 的【订阅产物 (Artifact)】中，为对应 Sing-box 配置添加该脚本作为处理脚本，并通过 URL Hash 传递你的私有配置参数：

```text
https://gh-proxy.com/https://raw.githubusercontent.com/RaphealK/SingBox_Rules/main/scripts/substore-endpoint.js#control_url=https://headscale.example.com&auth_key=tskey-auth-xxxxxx&advertise_routes=192.168.1.0/24&tags=tag:admin,tag:share,tag:relay,tag:user
```

### 脚本参数说明
- **控制面与身份**：
  - `control_url` / `url`: Headscale 控制面完整地址（传入后自动注入控制面域名直连 DNS 规则防 FakeIP 污染）
  - `auth_key` / `key`: Headscale 预授权 Key（不传则通过客户端或 Web 面板交互式登录）
  - `hostname`: 节点在控制面板显示的名称（不传则由 Sing-Box 1.14 自动使用系统主机名/设备名）
  - `tags` / `advertise_tags`: 逗号分隔的 ACL 标签列表，如 `tag:admin,tag:share,tag:relay,tag:user`（不传则作为个人设备，支持 Taildrop）
- **核心路由与中继控制**：
  - **是否广播内网地址** (`advertise_routes` / `routes`): 逗号分隔的广播内网子网 CIDR（如 `advertise_routes=192.168.1.0/24`）；不传或传 `false` 则不广播内网地址。
  - **额外本地网段** (`local_cidrs`) 接受逗号分隔的私网、CGNAT 或 ULA 前缀。发布私有子网的网关始终优先直连这些额外网段。其他客户端逐个比较目标与当前默认接口，两者均匹配同一前缀时才优先直连。客户端需要能向内核提供默认接口地址；前缀相同的两个 Wi-Fi 会得到相同结果。
  - **是否接收地址** (`accept_routes` / `accept`): 是否接收其他节点广播的子网路由，传 `true` 或 `false`（默认 `true`）。
  - **是否作为 Peer Relay 节点** (`peer_relay` / `relay` / `relay_server_port`):
    - 传 `peer_relay=true`（或 `relay=true`）：启用 Peer Relay 并默认监听 `40000` 端口；
    - 传具体端口号如 `peer_relay=40000`（或 `relay_server_port=40000`）：启用并监听指定端口；
    - 配合 `relay_endpoints` / `relay_server_static_endpoints`（如 `relay_endpoints=198.51.100.1:40000`）：指定静态公网中继地址；
    - 不传或传 `false`：不作为 Peer Relay 节点。
- **其他可选参数**：
  - `listen_port`: WireGuard P2P 监听 UDP 端口（默认 `41641`）
  - `ssh_server`: 是否启用内置 Tailscale SSH/SFTP 服务端（`true` 或 `false`）
  - `taildrop_directory` / `taildrop`: Taildrop 文件接收保存目录
  - `state_directory`: 状态持久化目录
  - `advertise_exit_node`: 是否将本节点广播为出口节点（`true` 或 `false`）
  - `exit_node` 指定出口节点名称或 IP。显式传 `none` 可清除已有设置。
  - `tag` 设置 Endpoint 标签，默认 `tailscale-ep`。

### Windows、Linux 和 OpenWrt 的监听地址

模板中的混合代理和管理 API 默认只监听 `127.0.0.1`。需要从局域网或 Tailnet 访问时，在 Sub-Store 里按设备设置下列参数，并让防火墙只允许可信来源访问。生成后的配置包含认证信息，请通过私有渠道下发。

- `api_listen` 指定本机的私网、Tailnet 或 ULA IP。开启非回环监听必须同时提供至少 16 个字符的 `api_secret`。也可单独给回环 API 设置密钥。
- `mixed_listen` 指定本机的私网、Tailnet 或 ULA IP，并同时提供 `mixed_username` 和 `mixed_password`。脚本创建一个带认证的入站，沿用本机混合代理的端口和路由规则。系统代理仍可通过 `127.0.0.1:7890` 连接。

### Loon 订阅

Loon 模板默认启用 [Real IP 与 DNS 分流插件](rules/loon-real-ip.plugin)。需要为域名返回真实 IP 时，在插件的 `[General]` 中更新 `real-ip`。需要指定该域名的 DNS 上游时，再更新插件的 `[Host]`。插件随仓库 `main` 分支发布，可在 Loon 中单独更新。

Loon 与其 Tailnet 节点使用 `dual`，并启用 IPv6 虚拟接口。IPv6 直连和远端子网访问仍取决于接入网络及 Headscale 已批准的路由。

公开模板中的 `SelfHostNodes` 是停用的占位项。导入模板后，可填入 Sub-Store 上由集合生成的 Loon 分享链接，再启用订阅并在 `Proxy` 里选节点。本地可把含分享 token 的完整配置保存到被 Git 忽略的 `config/loon_iphone.local.conf` 中。

---

## 6. Linux / Ubuntu 自动化更新与零中断运维指南

针对 Ubuntu / Debian 等 Linux 设备，仓库提供了工业级自动化更新脚本 [`scripts/update-singbox.sh`](file:///d:/Git/SingBox_Rules/scripts/update-singbox.sh)，具备：
1. **防格式混淆**：自带 `User-Agent: sing-box` 请求头，防止 Sub-Store 下发错误的 Clash YAML 格式；
2. **代理双模回退**：直连拉取失败时自动尝试通过本地混合端口（`127.0.0.1:7890`）代理拉取；
3. **严格语法预检**：更新覆盖前自动运行 `sing-box check`，非法配置拒绝覆盖；
4. **配置重载**。脚本使用 `SIGHUP` 加载新配置，既有连接可能需要重连。
5. **故障自愈回滚**：若重载后服务异常，秒级自动还原上一次备份。

### 部署与使用
在 Linux 设备上直接下载部署：
```bash
sudo curl -fsSL "https://gh-proxy.com/https://raw.githubusercontent.com/RaphealK/SingBox_Rules/main/scripts/update-singbox.sh" -o /usr/local/bin/update-singbox.sh
sudo chmod +x /usr/local/bin/update-singbox.sh

# 首次绑定订阅 URL 并立即更新
sudo update-singbox.sh -u "你的SubStore链接或GitHub链接#noCache"

# 日常更新只需一行
sudo update-singbox.sh

# 遇故障一键回滚
sudo update-singbox.sh -r
```

---

## 7. OpenWrt 路由器原生 TUN 自动劫持与 dnsmasq 协同指南

OpenWrt 端配置采用最优雅、最纯粹的 **纯 TUN 原生透明代理架构**：无需在 Sing-Box 中配置任何特殊的 DNS 监听入站，也无需在 OpenWrt 中魔改 UCI 端口！

### 工作原理与设计优势
- **dnsmasq 维持系统默认状态**：`dnsmasq` 监听 53 端口，提供局域网 DHCP 和 `.lan` 内网名称解析。OpenWrt 模板将 `.lan` 查询优先交给 `local`，以便经 Tailnet 回家的 DNS 查询也能得到内网地址。
- **宿主机解析天然闭环**：路由器本地 `/etc/resolv.conf`（`127.0.0.1:53`）完美生效，`sysntpd` 自动授时与 `opkg update` 无需任何配置即可秒级响应；
- **TUN 内核级自动劫持 (`auto_redirect`)**：当 `dnsmasq` 或客户端向公网 DNS 发起查询时，UDP 53 流量在经过网络层 OUTPUT / PREROUTING 链时，会被 Sing-Box 的 TUN 驱动无感捕获并自动触发 `{"port": 53, "action": "hijack-dns"}`，统一享受 DoH 极速解析、FakeIP 分流；BlockAD 广告拦截在 **route 层** `reject` 生效（不再于 DNS 层返回 NXDOMAIN，避免小程序因解析失败报「网络异常」）；
- **零额外端口，零规则跳转**：彻底移除冗余的 5353 监听与 route-options 规则，全端架构高度纯净统一。

### OpenWrt 部署检查
只需确保 OpenWrt 自带的 `dnsmasq` 处于开启状态（监听 53 端口）即可自动形成闭环：
```bash
# 确认 dnsmasq 监听 53 端口并恢复原生状态
uci set dhcp.@dnsmasq[0].port='53'
uci commit dhcp
/etc/init.d/dnsmasq restart
```
