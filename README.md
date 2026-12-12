# Tailscale Gateway for LuCI

通过 OpenWrt 后台管理 Tailscale 节点、优先上联、LAN 访问 Tailnet、Exit Node 和条件 DNS。使用原生 LuCI、rpcd/ucode、UCI、procd、fw4，不增加管理端口，不复制 Tailscale 身份。

## 软件包

- `tailscale-gateway`：配置规划与事务、上联监测、远端子网同步、DNS 同步、状态采集与内存保护。
- `luci-app-tailscale-gateway`：概览、节点与连接、上联策略、访问与路由、DNS、内存保护、诊断与日志。

当前版本 `0.3.1-r1`。本版在 OpenWrt 25.12.6 上进行了隔离测试和配置预览，早期版本在 OpenWrt SNAPSHOT 上部署过。脚本和页面使用 noarch 包。目标路由器仍须安装适配自身架构的依赖。

## 安装

从 [GitHub Releases](https://github.com/xiaoliu-heng/luci-app-tailscale-gateway/releases) 下载同一版本的两个 APK 和 `SHA256SUMS`（也可按下文从源码构建到 `dist/`），核对校验值后将两个 APK 放到目标路由器。在依赖已安装时运行：

```sh
apk verify --allow-untrusted /tmp/tailscale-gateway-0.3.1-r1.apk /tmp/luci-app-tailscale-gateway-0.3.1-r1.apk
apk add --allow-untrusted --network=no /tmp/tailscale-gateway-0.3.1-r1.apk /tmp/luci-app-tailscale-gateway-0.3.1-r1.apk
```

这些是本地构建、未签名的包，`--allow-untrusted` 仅作用于本次安装，不修改全局信任配置。其他路由器可先从自己的 OpenWrt 软件源安装依赖，再安装本地包。

安装后进入 **服务 → Tailscale 网关**。初始为观察模式，安装本身不会接管网络策略。配置完成后点击“预览接管当前配置”，检查差异，再应用。检测到本项目旧脚本时，第一次只能按现状接管，后续再修改设置。升级保留 UCI 和所有权记录；rpcd 使用 reload 保留登录会话。

前提：fw4、TUN 网络模式、rpcd-mod-ucode、ucode 的 fs/uci/ubus/digest 模块、ip-full、jsonfilter，以及 flock 和 coreutils-timeout。DNS 同步需要可读取 `tailscale dns status --json`，并选择监听 53 端口的 dnsmasq 实例。使用远端 Exit Node、userspace networking 和其他 DNS 服务的路由器不在首版接管范围。

## 功能与行为

| 页面 | 管理内容 |
| --- | --- |
| 概览 | 节点状态、实际出口、DNS 最近成功、当前接口和配置漂移 |
| 节点与连接 | 登录、连接、断开、服务启停、注销；Peer 地址、直连/中继/空闲、流量与 Ping |
| 上联策略 | 分别选择 IPv4/IPv6 优先接口，探测与失败/恢复阈值，专用路由表 |
| 访问与路由 | 独立的双向授权、逐条反向 SNAT、远端子网、Exit Node、子网发布和本地路由例外 |
| DNS | MagicDNS 与 Split DNS 条件同步、实例选择、暂停、清理、手动同步与生成预览 |
| 内存保护 | 当前 RSS、进程历史峰值、系统可用内存、回收结果；独立开关、阈值、检查间隔与冷却时间 |
| 诊断与日志 | 路由、DNS、netcheck、fw4、服务状态、日志、导出、最近应用回滚和撤销接管 |

普通流量保持系统路由的优先级。Tailscale 传输与 Exit Node 转发共用插件的专用表；首版不是全局多 WAN 管理器。优先链路不可用时退回系统路由。优先 IPv4 可用但优先 IPv6 不可用时阻断该专用表的 IPv6；IPv4/IPv6 分别探测。默认在出口改变后重连 tailscaled，以重建已有连接，因此切换可能短暂中断。

### 分别配置两个访问方向

在 **服务 → Tailscale 网关 → 访问与路由** 中，按发起连接的一方选择设置。只需访问对端的设备不必同时开启两个方向。已有连接的响应由 fw4 连接跟踪处理。

| 发起方向 | 允许范围 | 关闭后的行为 |
| --- | --- | --- |
| 本地网络 → Tailnet | 选择本地来源接口和 Tailnet 目标网段。远端子网另有开关，沿用本地来源接口 | 撤销对应的 IPv4 转发与 SNAT，保留反向授权 |
| Tailnet → 本地网络 | 每条规则单独指定来源、本地出口、目标和是否启用 SNAT | 撤销反向放行和配套 SNAT，保留各行设置、子网发布和本地发起的访问 |

**本地发起访问** 仅支持 IPv4。启用后使用 SNAT，远端 ACL 看到网关的 Tailnet 身份。修改本地来源接口不会改变反向允许规则。

**从 Tailnet 访问本地设备** 先发布本地子网，在 Tailscale 控制台批准并为来源设备授权。启用反向规则，点击“添加允许规则”。例如，只允许一个节点访问一台服务器时可以填写下表。

| Tailnet 来源 | 本地出口 | 本地目标 |
| --- | --- | --- |
| `100.96.0.7` | `lab` | `192.0.2.10` |

该示例要求发布的子网包含 `192.0.2.10`，例如 `192.0.2.0/24`。来源和目标也可以填写 CIDR。单个 IP 按 /32 或 /128 处理。来源和目标必须使用相同地址族。来源 `*` 放行来自 Tailscale 区域的全部来源，可能包括经远端子网路由的流量。每行单独匹配，新增发布网段不会为它自动创建允许规则。

- 选择具体接口时，规则同时匹配目标区域和实际出口设备。多个 VLAN 共享同一区域时可以只放行其中一个。若修改了接口对应的设备，请重新预览并应用。
- 选择“整个区域”时，规则按区域和目标地址匹配。选用这项前请确认区域中的所有出口都符合预期。
- 访问路由器本机由“允许 Tailnet 访问路由器服务”控制。提供 Exit Node 时，发布子网的反向限制优先于插件的互联网通用转发。预览会提示新增的限制和可能影响结果的手工规则。
- 反向规则允许匹配地址的所有协议。需要限制端口时，请核对现有 fw4 规则和顺序。

### 反向访问的回程与 SNAT

默认保留来源地址。目标设备也运行 Tailscale，或回包经其他网关离开时，可在对应行勾选 **启用 SNAT**。目标设备会看到网关的出口 IP，无法通过来源 IP 区分原始节点。请先确认本地防火墙和日志对该地址的处理。

- 勾选后，插件为该行生成一条 IPv4 或 IPv6 MASQUERADE 规则，匹配来源、目标、出口区域以及选定的出口设备。来源选 `*` 时，SNAT 只匹配 `100.64.0.0/10` 或 `fd7a:115c:a1e0::/48`，不会把普通 LAN 客户端一并转换。
- 取消勾选只撤销该行的 SNAT，保留放行。删除该行会一并移除放行和 SNAT。其他重叠规则、出口区域的地址伪装以及已建立的连接仍可能影响结果。请用新连接验证。
- 已有手工 MASQUERADE 时，先勾选 SNAT，再点击 **预览并应用**。对于来源、目标、协议和区域匹配的简单规则，可点 **预览替换手工 SNAT**。核对删除和新增的差异，再保存。原规则覆盖整个区域而新规则选择单个接口时，转换范围会缩小到该接口。未选中的规则会保留。带端口、时间等附加条件的规则不会自动替换。

**从 0.3.0 升级** 时同时更新两个软件包并刷新页面。原有三列授权和新建规则均默认关闭 SNAT。启用后在对应 UCI 行末追加 `snat`，例如 `list inbound_rules '100.96.0.7/32 lab 192.0.2.10/32 snat'`。回退软件包前，先回滚替换事务或清除所有行的 SNAT 标志并应用，确认回程可用。

**从 0.2.x 升级** 时一起升级两个包并重新加载页面。在首次保存前，页面按旧版所有权记录中的实际允许规则显示反向授权，保留原有区域和目的网段。检查 `*`、整个区域及手工例外后预览并应用。保存后使用 UCI schema 2，`access.sources` 只用于本地方向，`access.inbound_rules` 每行保存一条反向授权，格式为 `来源 出口 目标`。接口用逻辑接口名，区域用 `@区域名`。手工规则不会被自动接管或删除，可能继续放行或阻断访问。旧版不知道新字段，回退软件包前先回滚配置。

### 远端子网和 DNS

远端子网在 **访问与路由 → LAN 访问远端子网 → 自动放行远端子网** 开启，沿用上方选择的 LAN / VLAN。此开关同时启用 Tailscale 原生 `accept-routes`；路由安装、撤回和子网路由器选择由 Tailscale 维护，插件只同步转发与 SNAT。关闭 LAN 访问开关保留路由接收；关闭“接受远端子网路由”会同时关闭 LAN 远端访问。

同步在开机、Tailscale 状态/网段变化、接口或路由变化以及防火墙重载时触发，合并两秒内的连续事件；每 300 秒兜底核对。对比内核中的实际集合，内容一致时不执行 nft 写入；重载清空或外部修改集合后仍会恢复。只放行 Peer AllowedIPs/PrimaryRoutes 中、同时已安装到表 52 / TUN 的 IPv4 子网，不接收 Exit Node 默认路由或重复处理 Tailscale 节点地址。主路由表的非默认路由（含直连网络）、本机发布网段、本地优先网段和手动排除项有重叠时，整条远端路由排除。选定 LAN 通过提前的策略规则优先查询主路由表的非默认路由，避免远端同名网段覆盖本地连接。若要某个网段走办公室出口，应配置“优先使用本地路由的网段”；“额外排除网段”只是不自动放行，不改写 Tailscale 路由。

已识别的远端目的网段保留出口保护：路由撤回时拒绝向其他上联转发，已建立的连接也经过保护链。历史网段跨重启保留，只有网段集合变化时写入闪存；在排除列表加入该网段或关闭功能可清除对应保护。防火墙重载后同步进程会恢复动态集合；状态/路由读取失败则清空放行集合并显示错误。保护适用于经过路由器转发的这些目的网段，路由器自身发起的连接不在此保护链内。

自动子网功能需要关闭防火墙 flow offloading；不管理 IPv6 远端子网。fw4 的 UCI NAT 不支持 ipset 匹配，因此 SNAT 和出口保护由插件拥有的 nft include 实现。UI“已放行”表示路由和本地规则就绪，不代表远端主机/端口已实测可达；仍需控制台批准和允许路由器身份访问的 Tailnet ACL。

DNS 通过开机、Tailscale 事件和接口变化触发同步，正常检查间隔作为兜底周期（默认 300 秒）；连续失败从配置的重试间隔开始退避，上限为兜底周期和重试间隔中的较大值。有效的规则删除会清理托管条目；读取失败、未登录、非法域名、不支持的 DoH 上游或 DNS 回环会保留最后有效规则。未改变的规则不写闪存、不 reload dnsmasq；默认 DNS 上游及手工条件规则保留。更换 dnsmasq 实例须先在原实例关闭并清理规则，再选择新实例。完整 Tailnet 域名可用，短主机名仍依赖客户端搜索域。

事件订阅使用本机 `tailscale debug watch-ipn`、`ip monitor` 和 `nft monitor`，不会定期请求云端管理 API。过滤端点、流量统计、上联探测专用路由表和插件自身的集合元素更新，避免重复同步。事件流结束后自动重连，失败等待从 2 秒退避到 60 秒；不支持该订阅接口的 Tailscale 版本继续依靠兜底检查。Tailscale 事件属于非稳定接口，升级后仍需验证兼容性。后台状态采集同样每 300 秒运行，打开 LuCI 时按需刷新。USB/WAN 探测间隔独立，仍默认 10 秒。

## 配置所有权与恢复

内存保护使用独立的 `/etc/config/tailscale_memory` 与 `tailscale-memory-guard` 服务，不需要接管网关路由即可使用。新安装默认关闭；升级和开发部署保留已有配置。启用后默认每 10 秒只读取 `/proc`，RSS 达到 96 MiB，或系统可用内存不超过 80 MiB 且 Tailscale RSS 至少 48 MiB 时，通过现有本地 socket 请求普通 Go GC；每次最多两次，触发间隔至少 60 秒。它不重启 tailscaled、不改变 Tailscale 偏好或网络配置。

保存设置只修改保护配置并更新保护进程；未变化的健康设置不重新加载服务。页面刷新保留草稿，并通过独立配置版本拒绝并发覆盖。失败时恢复原配置和保护服务状态。回收次数、观测峰值与冷却时间在保护服务重新加载后保留；tailscaled 更换 PID 或启动时间时重新计数。状态与回收日志仅保存在 `/tmp/tailscale-memory/`，日志有大小限制，不按检查周期写闪存。

在线 GC 依赖 Tailscale 的 `debug localapi GET pprof?name=heap&gc=1` 接口；版本不支持时保留进程并显示回收失败。正在使用的内存无法靠 GC 强制释放，因此保护不是 RSS 硬上限。若已有启动脚本和配置提供 `GOMEMLIMIT` / `GOGC`，页面分别显示启动配置和当前进程环境；预算尚未生效时明确提示下次正常启动。本插件不修改 Tailscale 启动脚本或自动重启它来设置 Go 预算。

- 设置：`/etc/config/tailscale_gateway`；Tailscale 原生偏好仍通过官方 CLI 维护。
- 资源记录和应用事务：`/etc/tailscale-gateway/`，权限 0700。
- 临时状态与异步任务：`/var/run/tailscale-gateway/`，不在周期采集时写闪存。
- 应用先检查配置版本、待提交 UCI、策略路由冲突与 fw4；失败仅恢复仍与本次候选一致的文件，避免覆盖并发编辑。
- “撤销这次应用”恢复一次事务；“撤销接管”恢复首次接管前的托管资源、原生偏好和旧服务状态。两者均不删除 Tailscale 身份。

**推荐卸载顺序：** 诊断页“预览撤销接管” → “撤销接管” → 确认回到观察模式 → `apk del luci-app-tailscale-gateway tailscale-gateway`。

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
node tests/memory-ui.cjs            # 内存设置草稿、只读权限、校验与异步保存
python3 tests/memory-worker.py openwrt # 实际 BusyBox 内存保护循环，隔离 proc 与 CLI
```

`scripts/deploy.py` 是开发期间的文件覆盖安装器；正式部署使用 APK。测试 host 默认 SSH 别名 `openwrt`，DNS 测试同样使用该别名。

OpenWrt SDK 构建入口分别在 `packages/*/Makefile`。把两个目录放入 SDK 的 `package/`，启用 LuCI feed，选择两个包及依赖后执行 `make package/tailscale-gateway/compile package/luci-app-tailscale-gateway/compile V=s`。当前交付的 APK 由 Python 按 [apk-tools v2 包格式](https://github.com/alpinelinux/apk-tools/blob/master/doc/apk-v2.5.scd)生成，已用目标设备的 apk-tools 3 校验、安装和升级；未声称 SDK/IPK 构建已经通过。

已通过的测试与复现方法见 [验证范围](docs/VALIDATION.md)。实机快照、后台截图、认证信息及环境专用脚本不随仓库或源码包分发；提交排障信息前请阅读 [安全与隐私说明](SECURITY.md)。

软件许可证：GPL-2.0-only。
