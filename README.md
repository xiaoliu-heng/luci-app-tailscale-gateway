# Tailscale Gateway for LuCI

在 OpenWrt 上管理 Tailscale 设备，分别授权 Tailnet 访问本地网络和本地设备访问 Tailnet。还可配置优先上联、Exit Node 和条件 DNS。使用原生 LuCI、rpcd/ucode、UCI、procd、fw4，不增加管理端口，不复制 Tailscale 身份。

## 软件包

- `tailscale-gateway` 负责配置规划与事务、上联监测、远端子网同步、DNS 同步、状态采集与内存保护。
- `luci-app-tailscale-gateway` 提供概览、设备、访问权限、高级设置四个 LuCI 菜单。

源码版本为 `0.4.1-r1`。脚本和页面使用 noarch 包。目标路由器仍须安装适配自身架构的依赖。

## 安装与升级

从 [GitHub Releases](https://github.com/xiaoliu-heng/luci-app-tailscale-gateway/releases) 下载同一版本的两个 APK 和 `SHA256SUMS`（也可按下文从源码构建到 `dist/`），核对校验值后将两个 APK 放到目标路由器的 `/tmp/`。安装和升级都需要同时安装两个包。以下命令适用于已安装依赖的路由器。

```sh
apk verify --allow-untrusted /tmp/tailscale-gateway-0.4.1-r1.apk /tmp/luci-app-tailscale-gateway-0.4.1-r1.apk
apk add --allow-untrusted --network=no /tmp/tailscale-gateway-0.4.1-r1.apk /tmp/luci-app-tailscale-gateway-0.4.1-r1.apk
```

这些是本地构建、未签名的包，`--allow-untrusted` 仅作用于本次安装，不修改全局信任配置。其他路由器可先从自己的 OpenWrt 软件源安装依赖，再安装本地包。

安装后进入 **服务 → Tailscale 网关**。新安装默认为观察模式，安装本身不会接管网络策略。首次接管前先核对变更，再点击 **接管并应用**。检测到本项目旧脚本时，第一次只能按现状接管，后续再修改设置。

升级后刷新 LuCI 页面。升级保留 UCI 和所有权记录，rpcd 使用 reload 保留登录会话。从 `0.4.0` 或 `0.3.1` 升级无需重建授权或重新开启 SNAT，可直接在 **设备** 页设置[设备别名](#设备别名)。从 `0.3.1` 升级时，请通过新的四个菜单重新打开页面并更新书签。更早版本的配置兼容性见[授权配置升级](#授权配置升级)。

前提：fw4、TUN 网络模式、rpcd-mod-ucode、ucode 的 fs/uci/ubus/digest 模块、ip-full、jsonfilter，以及 flock 和 coreutils-timeout。DNS 同步需要可读取 `tailscale dns status --json`，并选择监听 53 端口的 dnsmasq 实例。使用远端 Exit Node、userspace networking 和其他 DNS 服务的路由器不在首版接管范围。

## 功能与行为

| 菜单 | 管理内容 |
| --- | --- |
| 概览 | 查看节点状态、实际出口、DNS 最近成功时间、当前接口和配置漂移 |
| 设备 | 管理设备别名，登录、连接、断开、启停服务、注销，查看对端地址、连接方式和流量，执行 Ping |
| 访问权限 | 分别管理两个访问方向、逐条设置 SNAT、查看远端子网状态，配置子网发布与路由 |
| 高级设置 | 在 DNS、上联策略、内存保护、诊断与日志四个标签之间切换 |

修改访问权限、DNS 或上联策略后，点击 **查看变更**，核对影响范围和警告。需要逐项检查时展开技术详情，确认后点击 **保存并应用**。如果预览后又修改了设置，请重新查看变更。

访问权限的两个方向共用一份草稿，来回切换会保留修改。高级设置各标签独立保存，切换前会提示处理未应用的修改。

### 设备别名

进入 **服务 → Tailscale 网关 → 设备**，展开 **设备别名**。在设备所在行查看、修改或清除别名。每条别名单独保存，无需应用网关配置。

- 本地设备按 MAC 地址识别。列表中还没有该设备时，点击 **添加别名**，手动录入 MAC 地址和别名。访问权限页需要 LuCI 提供 IP 和 MAC 的对应关系，同一地址出现多个设备时只显示 IP。
- Tailnet 节点按节点 ID 识别。点击节点旁的 **别名** 即可编辑。已离线的记录也可以在 **已设别名** 中找到。
- 可按名称、地址或标识搜索，最多保存 256 条记录。每个别名支持 1 到 48 个字符，可用中文。要删除，点击 **清除别名** 再确认。

别名只在本插件的 **设备** 和 **访问权限** 页显示，原地址仍会保留。清除别名后恢复显示 Tailscale 或 LuCI 提供的名称，没有名称时显示地址。

网关将别名保存在 `/etc/tailscale-gateway/device-aliases.json`。修改别名不会更改主机名、Tailscale 节点名、DHCP、DNS、`/etc/ethers`、SNAT 或访问授权。授权规则仍按地址匹配，设备更换 IP 后请核对相关规则。

### 分别配置两个访问方向

进入 **服务 → Tailscale 网关 → 访问权限**，按发起连接的一方选择设置。单向访问只需开启对应方向。已有连接的响应由 fw4 连接跟踪处理。

| 发起方向 | 允许范围 | 关闭后的行为 |
| --- | --- | --- |
| Tailnet 访问本地 | 每条授权单独指定来源、本地出口、目标和是否启用 SNAT | 撤销反向放行和配套 SNAT，保留各行设置、子网发布和本地发起的访问 |
| 本地访问 Tailnet | 选择本地来源接口和 Tailnet 目标网段。远端子网另有开关，沿用本地来源接口 | 撤销对应的 IPv4 转发与 SNAT，保留反向授权 |

**本地发起访问** 仅支持 IPv4。启用后使用 SNAT，远端 ACL 看到网关的 Tailnet 身份。修改本地来源接口不会改变反向允许规则。

要允许一个 Tailnet 节点访问一台本地服务器，先在 **访问权限 → 路由与高级设置** 发布包含该服务器的子网，应用后在 Tailscale 控制台批准路由并为来源设备授权。然后开启 **Tailnet 访问本地**，点击 **添加授权**，按下表示例填写并查看变更。

| Tailnet 来源 | 本地出口 | 本地目标 |
| --- | --- | --- |
| `100.96.0.7` | `lab` | `192.0.2.10` |

该示例要求发布的子网包含 `192.0.2.10`，例如 `192.0.2.0/24`。来源和目标也可以填写 CIDR。单个 IP 按 /32 或 /128 处理。来源和目标必须使用相同地址族。来源 `*` 放行来自 Tailscale 区域的全部来源，可能包括经远端子网路由的流量。每行单独匹配，新增发布网段不会为它自动创建允许规则。

授权列表优先显示主机到主机的授权。来源和出口相同的多条网段授权会自动折叠，展开后可逐条查看。折叠只影响显示，每条授权保留独立的目标和 SNAT 设置。点击 **详情** 可编辑来源、出口和目标，或选择 **移除授权**。

- 选择具体接口时，规则同时匹配目标区域和实际出口设备。多个 VLAN 共享同一区域时可以只放行其中一个。若修改了接口对应的设备，请重新查看变更并应用。
- 选择“整个区域”时，规则按区域和目标地址匹配。选用这项前请确认区域中的所有出口都符合预期。
- **路由与高级设置** 还可控制对网关本机服务的访问、提供 Exit Node、选择互联网出口区域、设置路由例外以及指定 Tailscale 接口与防火墙区域。提供 Exit Node 时，发布子网的反向限制优先于插件的互联网通用转发。预览会提示新增的限制和可能影响结果的手工规则。
- 反向规则允许匹配地址的所有协议。需要限制端口时，请核对现有 fw4 规则和顺序。

### 反向访问的回程与 SNAT

默认保留来源地址。目标设备也运行 Tailscale，或回包经其他网关离开时，可在对应授权上打开 **SNAT** 开关。目标设备会看到网关的出口 IP，无法通过来源 IP 区分原始节点。请先确认本地防火墙和日志对该地址的处理。

- 开启并应用后，插件为该行生成一条 IPv4 或 IPv6 MASQUERADE 规则，匹配来源、目标、出口区域以及选定的出口设备。来源选 `*` 时，SNAT 只匹配 `100.64.0.0/10` 或 `fd7a:115c:a1e0::/48`，不会把普通 LAN 客户端一并转换。
- 关闭开关只撤销该行的 SNAT，保留放行。删除该行会一并移除放行和 SNAT。其他重叠规则、出口区域的地址伪装以及已建立的连接仍可能影响结果。请用新连接验证。
- 已有手工 MASQUERADE 时，先开启 SNAT，再点击 **查看变更**。对于来源、目标、协议和区域匹配的简单规则，可点 **预览替换手工 SNAT**。核对删除和新增的差异，再点击 **保存并应用**。原规则覆盖整个区域而新规则选择单个接口时，转换范围会缩小到该接口。未选中的规则会保留。带端口、时间等附加条件的规则不会自动替换。

### 授权配置升级

**从 0.3.x 升级** 时保留每行的 SNAT 状态。原有三列授权和新建规则均默认关闭 SNAT。启用后在对应 UCI 行末追加 `snat`，例如 `list inbound_rules '100.96.0.7/32 lab 192.0.2.10/32 snat'`。回退到不支持 SNAT 标志的版本（如 `0.3.0`）前，先回滚替换事务或清除所有行的 SNAT 标志并应用，确认回程可用。

**从 0.2.x 升级** 时，在首次保存前，页面按旧版所有权记录中的实际允许规则显示反向授权，保留原有区域和目的网段。检查 `*`、整个区域及手工例外后查看变更并应用。保存后使用 UCI schema 2，`access.sources` 只用于本地方向，`access.inbound_rules` 每行保存一条反向授权，格式为 `来源 出口 目标 [snat]`。接口用逻辑接口名，区域用 `@区域名`。手工规则不会被自动接管或删除，可能继续放行或阻断访问。旧版不知道新字段，回退软件包前先回滚配置。

### 远端子网

在 **访问权限 → 本地访问 Tailnet** 开启 **自动放行远端子网**，沿用所选的 LAN / VLAN。应用后在同一处查看远端子网状态。此开关同时启用 Tailscale 原生 `accept-routes`。Tailscale 负责路由安装、撤回和子网路由器选择，插件只同步转发与 SNAT。关闭本地访问远端子网的开关会保留路由接收。关闭“接受远端子网路由”会同时关闭本地访问远端子网的功能。

同步在开机、Tailscale 状态/网段变化、接口或路由变化以及防火墙重载时触发，合并两秒内的连续事件；每 300 秒兜底核对。对比内核中的实际集合，内容一致时不执行 nft 写入；重载清空或外部修改集合后仍会恢复。只放行 Peer AllowedIPs/PrimaryRoutes 中、同时已安装到表 52 / TUN 的 IPv4 子网，不接收 Exit Node 默认路由或重复处理 Tailscale 节点地址。主路由表的非默认路由（含直连网络）、本机发布网段、本地优先网段和手动排除项有重叠时，整条远端路由排除。选定 LAN 通过提前的策略规则优先查询主路由表的非默认路由，避免远端同名网段覆盖本地连接。若要某个网段走办公室出口，应配置“优先使用本地路由的网段”；“额外排除网段”只是不自动放行，不改写 Tailscale 路由。

已识别的远端目的网段保留出口保护：路由撤回时拒绝向其他上联转发，已建立的连接也经过保护链。历史网段跨重启保留，只有网段集合变化时写入闪存；在排除列表加入该网段或关闭功能可清除对应保护。防火墙重载后同步进程会恢复动态集合；状态/路由读取失败则清空放行集合并显示错误。保护适用于经过路由器转发的这些目的网段，路由器自身发起的连接不在此保护链内。

自动子网功能需要关闭防火墙 flow offloading；不管理 IPv6 远端子网。fw4 的 UCI NAT 不支持 ipset 匹配，因此 SNAT 和出口保护由插件拥有的 nft include 实现。UI“已放行”表示路由和本地规则就绪，不代表远端主机/端口已实测可达；仍需控制台批准和允许路由器身份访问的 Tailnet ACL。

## 高级设置

切换标签时，如果有未应用的修改，请选择 **继续编辑** 或 **放弃并切换**。可将常用标签加入浏览器书签。四个标签分别对应路径 `advanced#dns`、`advanced#uplink`、`advanced#memory` 和 `advanced#diagnostics`。

### DNS

在 **DNS** 标签选择 dnsmasq 实例，管理 MagicDNS 与 Split DNS 条件同步。可以预览生成规则、立即同步、暂停更新或关闭并清理托管规则。

开机、Tailscale 事件和接口变化会触发同步，正常检查间隔作为兜底周期（默认 300 秒）。连续失败从配置的重试间隔开始退避，上限为兜底周期和重试间隔中的较大值。有效的规则删除会清理托管条目。读取失败、未登录、非法域名、不支持的 DoH 上游或 DNS 回环会保留最后有效规则。未改变的规则不写闪存、不 reload dnsmasq。默认 DNS 上游及手工条件规则保留。更换 dnsmasq 实例须先在原实例关闭并清理规则，再选择新实例。完整 Tailnet 域名可用，短主机名仍依赖客户端搜索域。

事件订阅使用本机 `tailscale debug watch-ipn`、`ip monitor` 和 `nft monitor`，不会定期请求云端管理 API。过滤端点、流量统计、上联探测专用路由表和插件自身的集合元素更新，避免重复同步。事件流结束后自动重连，失败等待从 2 秒退避到 60 秒；不支持该订阅接口的 Tailscale 版本继续依靠兜底检查。Tailscale 事件属于非稳定接口，升级后仍需验证兼容性。后台状态采集同样每 300 秒运行，打开 LuCI 时按需刷新。USB/WAN 探测间隔独立，仍默认 10 秒。

### 上联策略

在 **上联策略** 标签分别选择 IPv4 和 IPv6 优先接口，调整探测间隔、失败与恢复阈值和专用路由表。普通流量保持系统路由的优先级。Tailscale 传输与 Exit Node 转发共用插件的专用表。优先链路不可用时退回系统路由。IPv4 和 IPv6 分别探测，优先 IPv4 可用但优先 IPv6 不可用时阻断该专用表的 IPv6。默认在出口改变后重连 tailscaled，以重建已有连接，切换可能短暂中断。

### 内存保护

内存保护使用独立的 `/etc/config/tailscale_memory` 与 `tailscale-memory-guard` 服务，不需要接管网关路由即可使用。新安装默认关闭；升级和开发部署保留已有配置。启用后默认每 10 秒只读取 `/proc`，RSS 达到 96 MiB，或系统可用内存不超过 80 MiB 且 Tailscale RSS 至少 48 MiB 时，通过现有本地 socket 请求普通 Go GC；每次最多两次，触发间隔至少 60 秒。它不重启 tailscaled、不改变 Tailscale 偏好或网络配置。

保存设置只修改保护配置并更新保护进程；未变化的健康设置不重新加载服务。页面刷新保留草稿，并通过独立配置版本拒绝并发覆盖。失败时恢复原配置和保护服务状态。回收次数、观测峰值与冷却时间在保护服务重新加载后保留；tailscaled 更换 PID 或启动时间时重新计数。状态与回收日志仅保存在 `/tmp/tailscale-memory/`，日志有大小限制，不按检查周期写闪存。

在线 GC 依赖 Tailscale 的 `debug localapi GET pprof?name=heap&gc=1` 接口；版本不支持时保留进程并显示回收失败。正在使用的内存无法靠 GC 强制释放，因此保护不是 RSS 硬上限。若已有启动脚本和配置提供 `GOMEMLIMIT` / `GOGC`，页面分别显示启动配置和当前进程环境；预算尚未生效时明确提示下次正常启动。本插件不修改 Tailscale 启动脚本或自动重启它来设置 Go 预算。

### 诊断与日志

在 **诊断与日志** 标签查询路由和 DNS，运行 netcheck，检查 fw4 规则、服务状态与日志。这里也提供导出、回滚最近一次应用和撤销接管的入口。

## 配置所有权与恢复

- 设置：`/etc/config/tailscale_gateway`；Tailscale 原生偏好仍通过官方 CLI 维护。
- 资源记录和应用事务：`/etc/tailscale-gateway/`，权限 0700。
- 临时状态与异步任务：`/var/run/tailscale-gateway/`，不在周期采集时写闪存。
- 应用先检查配置版本、待提交 UCI、策略路由冲突与 fw4；失败仅恢复仍与本次候选一致的文件，避免覆盖并发编辑。
- “撤销这次应用”恢复一次事务；“撤销接管”恢复首次接管前的托管资源、原生偏好和旧服务状态。两者均不删除 Tailscale 身份。

卸载前，请进入 **高级设置 → 诊断与日志**，依次点击 **预览撤销接管** 和 **撤销接管**。确认回到观察模式后再执行 `apk del luci-app-tailscale-gateway tailscale-gateway`。

APK 的卸载钩子无法可靠阻止删除。如果直接卸载仍在托管的核心包，钩子停止扩展工作进程，保留 UCI/DNS 资源及 `/etc/tailscale-gateway/uninstall-recovery.tar.gz` 恢复代码；重新安装同版后再撤销接管。直接删包不等于清理网络策略。不要在插件之外修改托管项后强行覆盖冲突。

## 开发与验证

```sh
python3 scripts/package.py          # 可重复构建两个 noarch APK
python3 scripts/source-package.py   # 生成不含实机快照的源码包，更新校验值
python3 scripts/check.py openwrt    # 本地 JS/shell/JSON + 远端 ucode 编译
python3 tests/run.py openwrt        # /tmp 隔离 UCI、命令替身，绝不调用真实策略变更
python3 tests/firewall.py openwrt   # 隔离 UCI，经设备 fw4 渲染与 nft -c 检查
python3 tests/worker.py openwrt     # 实际 BusyBox 调度、事件合并、锁重试与退避
python3 tests/dns.py                # 实际 ucode/UCI/dnsmasq 解析器，隔离 DNS 配置
python3 tests/uplink.py             # 真实控制循环，模拟探测/路由，不触碰网络
node tests/ui.cjs                   # 延迟 RPC 下的编辑保留、预览失效、应用锁定
node tests/aliases-ui.cjs           # 设备别名的显示、单条保存与清除
node tests/advanced-ui.cjs          # 四个菜单、标签切换、草稿保护与加载失败恢复
node tests/summary.cjs              # 授权变更摘要、SNAT 替换与顺序变化
node tests/memory-ui.cjs            # 内存设置草稿、只读权限、校验与异步保存
python3 tests/memory-worker.py openwrt # 实际 BusyBox 内存保护循环，隔离 proc 与 CLI
```

`scripts/deploy.py` 是开发期间的文件覆盖安装器；正式部署使用 APK。测试 host 默认 SSH 别名 `openwrt`，DNS 测试同样使用该别名。

OpenWrt SDK 构建入口分别在 `packages/*/Makefile`。把两个目录放入 SDK 的 `package/`，启用 LuCI feed，选择两个包及依赖后执行 `make package/tailscale-gateway/compile package/luci-app-tailscale-gateway/compile V=s`。本仓库的 APK 由 Python 按 [apk-tools v2 包格式](https://github.com/alpinelinux/apk-tools/blob/master/doc/apk-v2.5.scd)生成。SDK/IPK 构建尚未验证。

已通过的测试与复现方法见 [验证范围](docs/VALIDATION.md)。实机快照、后台截图、认证信息及环境专用脚本不随仓库或源码包分发；提交排障信息前请阅读 [安全与隐私说明](SECURITY.md)。

软件许可证：GPL-2.0-only。
