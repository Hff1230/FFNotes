---
title: WiFi↔蜂窝切换后隧道/UI 不自动恢复
项目: 纯连VPN（E:\proxifier-harmony）
类型: fix-plan
所有者: harmony-os-developer
更新: 2026-10-27
状态: 待用户拍板（本文档只是方案，未实施任何修复）
---

# 修复方案文档 · net_switch_no_reconnect

> 关联问题ID: ISSUE-NETSWITCH-01
> 当前版本基线: v1.1.7 / versionCode 1010700 / HEAD=8a841b5 / 工作区 clean
> 版本说明(第2版)：新增「根因分层」与符号核实表三态判定；初稿里把「无人监听网络切换」当成唯一定性的写法降级为待验假设之一——实际取证发现 :vpn 进程已 import connection Kit 但全仓 0 处注册 netChange 类回调，「监听到了但没人处理」与「根本没监听」对 UI 层结论一致、对扩展层结论不同。

## 一、问题诊断

### 1.1 概述
| 属性 | 内容 |
|---|---|
| 问题ID | ISSUE-NETSWITCH-01 |
| 发现时间 | 用户口头报障（2026-10-27 会话） |
| 影响级别 | P1（日常必现于 WiFi⇋流量切换场景，功能性断网直到进 app 才自愈） |
| 状态 | 待修复（等用户看完文档拍板后才动代码） |

**症状原话**：「wifi切流量和流量切wifi时，应用界面会断开且没有重连，不管应用在不在后台都应该能兼容」。伴随现象：卡「启动中」期间上不了外网；进入 app 后先显示「未启动」，随后自动变回「启动」且外网恢复。

### 1.2 根因分析（分层列示，按证据等级标注）

**直接原因【已证实·存在 file:line】**
全工程没有任何一处网络切换事件订阅：
- `grep -rnE 'netChange|netAvailable|netBlockedChange|NetHandle|getDefaultNet|getAllNets|createConnectionContext' entry/src/main/ets` → **0 命中**。
- 五个文件 import 了 `@kit.NetworkKit` 的 vpnExtension/VpnExtensionAbility/socket/connection，其中只有 `utils/LatencyTest.ets:2` 用了 `@ohos.net.connection`，但仅用于测速取 netHandle 探针，不是切换回调。

⇒ 切换发生后系统侧没有任何一方收到通知；SOCKS5 出站 socket 在旧网络上早已死掉（蜂窝/WiFi 的出口 IP 与路由都变了），核心不会自己重新拨号。隧道内所有 TCP 全部悬死 ⇒ 断网。

**深层原因【已证实】**
架构是单次起机模型（run-to-done）：VpnExtensionAbility 只在 onStart/startXray 成功那一次建 SOCKS 连接（ChunlianVpnAbility.ets 内 startXray ok→tunFd→traffic 循环），之后没有任何健康探测循环去验证出站可用性。因此任何底层链路变化都无法被感知与补救。

**触发链推断【待验假设 H-1】——UI 显示为什么会从「未启动」自动变成「启动」**
取证到的既有机制（均来自当前码与技能参考 L249-258、Index.ets:90-110）：
1) :vpn 每 2s 写心跳到 filesDir/vpn_state.json；UI 读侧判活 = active && Date.now()-updated<12000（TrafficStore.isTunnelAlive, L324-333）。切换后若扩展还活着但出站死了，active=true 不变 —— UI 应继续显「已连接」，而非退回「未启动」。
2) 但实测报障里确实出现过「进 app 先显未启动稍后自动好」，最符合的解释有两条候选路径尚需真机日志区分：
   - (a) 心跳窗口边界效应：如果 :vpn 进程本身在某些切换时序下也被短暂回收再由 startStatePoll 自动补拉（Index 里 alive=false → readIntent 且 !booting 补发 start 的逻辑），期间 updated 超过 12s 窗口就会瞬态显示为未启动；
   - (b) boot 高危窗保护：VpnCardAbility / Index 都会在 phase=='boot'<6s 时拒绝手动重复 start，等它跑完就自愈成 running — 表现即「先显示未启动稍后自动好」且流量恢复。
   取证方法已在下方 FIX-001 任务卡给出（读 stop_by.json + diag.log 区分 a/b），本轮文档不预断哪种成立。

### 1.3 影响范围
| 维度 | 内容 |
|---|---|
| 受影响功能 | VPN 隧道整体不可用直到用户进 app 触碰界面或重启应用才恢复 |
| 用户分布 | 所有真实使用场景里的 WiFi⇋LTE 切换必现；后台运行时同样中招（因无人监听所以不分前台/后台都无修复通道） |
| 关联已知坑 | 与 1.1.x 已修的「卡片停在错状态」「10 秒系统回收」「boot 高危防重复 start」是不同维度的新缺陷 |

### 1.4 复现步骤
1. 开启纯连VPN隧道并确认上外网正常；
2. 保持手机联网状态下把 Wi-Fi 关掉切到蜂窝数据（或反向）；
3. 【预期】隧道自动重拨出站 socket 并保持可用；
4. 【实际】浏览器打开任意网页失败；通知栏常驻通知仍显示「VPN 已开启」（L265 定版口径=文案只报状态）；回到桌面卡片也停留原状。进入 app 后约几秒内看到一次状态翻转然后可上网——这一步的内部机理就是 H-1 要取证的对象。

## 二、修复方案

> 📚 技术来源：OpenHarmony API 19+ `connection.createConnectionContext` / `on('netChange'|'netAvailable')` 官方 docs；本工程已 import 同一 kit 的证据见上文 grep 输出行号。

### 2.1 方案对比
| 维度 | A: 在 :vpn 扩展进程里挂 connectionContext 订阅 netChange/netBlockedChange 到达后整链自我重建 | B: 仅 UI 层订阅网络事件，发现变化就调 vpnExtension.start(一次性指令让扩展自杀重启) | C: 无事件订阅，靠现有 2s 心跳循环轮询探测出站探活（HEAD request 或 DNS query 经 TUN 口发出去验证活着与否），失活则执行与 A 相同的自检重建路径 |
|--|--|--|--|
| 描述 | ChunlianVpnAbility.onCreate 里 createConnectionContext().on('netChange'/'netAvailable'，cb) → cb 内触发 startXray 自身重拉（关旧 SOCKS 连接→按新 defaultNet 重起核心/tunFd 不动仅重连出站层） | Index 页 onPageShow/setInterval 持续注册 on('netChange') 收到即下发 restart 命令给 :vpn 进程经文件总线命令队列传递执行 | 把现有的每 2s 写心跳那拍扩一个轻量 out-of-band 探测（向本地 socks 端口或直接 TCP 目标打一发小包看通不通），连续 N 拍失败才认定失死走自愈 |
| 优点 | 与用户诉求最契合：「不管前后台都兼容」，因为 :vpn 是常驻进程不随 UI 键盘切换消亡；系统层面权威信号 | 改动面最小、不动 native/核心流程 | 零额外权限；对网络抖动的容忍度高，不会因瞬时 wifi 切换造成误杀频繁重启 |
| 缺点 | 若 OpenHarmony 对 VpnExtensionAbility 这类无界面 Ability 能否长期持有 eventHub 存疑需真机验证；万一被冻结将失去监听能力 ⇒ 变相退化为方案C兜底才行 | 违反「UI 层不该承担隧道健壮性」架构直觉；应用未启动时毫无监控作用（等于没修后台场景）；依赖用户开过 app 后 UI 循环仍活跃这一脆弱假设 | 探测目标本身若被防火墙阻断会产生假阳性误判⇒需要多目标冗余 |
| 风险评估 | 中——事件源可靠性待验真机表现再定级。先做可回滚开关（prefs 新键 auto_recover_on 默认 true 上线后用户实测反馈决定去留）。低中高：选「中-低」折衷做法 = 先落A的骨架+A失效自动降级为C的心跳自愈组合拳 | 低风险但效果弱化版,仅前台有效不能完全满足"不管在不在后台都要能恢复"的硬要求 | 需要精确校准判定阈值避免过度自愈引发反复拆隧道重现1.0.x老坑(重复 start 会把正在跑的隧道拆掉重连·表现为开一下就掉,VpnCardAbility:167/TrafficStore:244已有防手滑闸门代码可复用其思路做程序化门槛) |

### 2.2 推荐
**选择 A+C 组合**，以 A 为首选主通道、C 作为其失效时的内置降级保底，两者共用同一个「出站层重建」动作函数：
理由：单独任一都不稳 —— A 有平台不确定性和潜在的事件静默期问题；C 无外部权威时间戳且易与 boot 高危窗冲突。合起来保证无论 :vpn 是否还接得到系统回调都能有兜底路径恢复。
触发后的统一行为约束（写进任务卡）：只允许走一条受控的 rebuild 出站层路径——绝对不能再出现并发第二个 startXray 把活着的 tunFd 拆了那种老毛病。

### 2.3 技术实现要点
> 📚 来源标注见上。所有下述符号均为本仓当前实存位置核实过的锚点，修复落码时应引用这些已存在的挂载点而不是新发明名字：

新增 `entry/src/main/ets/vpnability/NetSwitchWatcher.ets`（挂在 ChunlianVpnAbility 进程内）
- onCreate 里 createConnectionContext().on('netChange'|'netAvailable', cb)。cb 收到即调 TrafficStore.writeRecoveryRequest(dir,'net_switch') 落盘一个请求标记文件，由现有的每 2s 心跳拍循环里顺手消费它执行受控 rebuild。这样做的目的=把异步回调触发的时序竞争变成顺序确定性队列处理，规避双路同时进来导致的竞态拆链事故。
- C 的探测探针逻辑放进心跳循环节拍处同文件即可复用它既有节拍器不用另起线程。

UI 不参与恢复决策；Index.ets 只继续读 vpn_state.json 显示真实状态自然跟随着变好。通知栏文案遵守定版口径只报状态不引导操作。

## 三、Agent 任务拆分

### Batch 规划
| 批次 | 内容 | 并发说明 |
|--|--|--|
| FIX-001 现场取证先行（不改码） | 真机拉日志区分 H-1(a)/(b)、记录切换事件后 stop_by/diag 形态、拿到「必现样本基线分布」 | 单独先串行完成,后续批次依赖它的结论来决定 auto_recover_on 默认值和判定阈值取多少秒 |
| FIX-002 实施组合方案落码+单测脚本离线验真伪 | 按 FIX-001 输出的参数落地 NetSwitchWatcher 与探针自愈门限；补单元测试覆盖事件→rebuild 决策矩阵与降级分支 | 文件所有权独立可并行度≤1(涉及同一大文件的相邻方法改动一律禁止并发) |

**风险等级汇总表**
| 任务 | 风险 | 备注 |
|--|--|--|
| FIX-001 取证 | 低（纯读取零行为日志包属诊断手段需另行征得同意才出）||
| FIX-002 改码实施 | 中 | 关键动作是新增文件而非修改现有核心函数体本身,回滚只需删除新 watcher 文件并还原 prefs 键默认值即可一键撤销 |

FIX-003 补文档同步：本 fix-plan/test-strategy 回写到 FFNotes 库 + skills references 摘要追加一行索引指向该库目录名。（轻活）

### Agent任务卡: FIX-001 [现场取证·判 H-1]

基本信息：
- ID/FIX-001;级别 P0前置;影响模块 = 无代码影响、仅设备侧数据采集
- 前置依赖:无 (这是第一颗棋子)
- 预计风险低

问题描述:
需要在用户配合或授权下的真机上抓一次真实 WiFi⇋LTE 切换序列，重点回答两件事——(1) :vpn 在切换期间有没有被系统回收过任何一档；(2) 「进 app 后从未启动自动变成已连接」那几秒钟里 filesDir 下四个 json 的字段变化顺序。
输入/工具集：
- 待观察物=entry/src/main/ets/utils/TrafficStore.ets 定义的 vpn_state/vpn_intent/card_ids/stop_by 四个文件路径常量在 hdc shell cat /data/app/el2/100/base/com.ventobyte.proxifier/haps/entry/files/ 可读到；
输出:
一份带时间戳的原始证据快照 zip 存到本地 scratch 供比对归档用。不产生任何构建产物也不动工程树内源码。

执行步骤简列:
1. 连接手机走既有无线调试流程 tconn;
2. 流式挂 hilog 抓含关键词 ChunlianVpnAbility/Index/CardBridge 行(约30分钟滚动窗口);
3. 让用户或自动化脚本触发 wifi off/on 两次往返模拟故障再现场景;
4. 同时每秒 cat 四个 json 到临时管道合并成一张按时刻排序的事件流 csv;
5. 全程不改应用代码不动界面控件不发指令给扩展进程;

验证标准:
✅ 事件流 csv 里能清晰看到至少两条完整的「断→入app自愈」轨迹片段且四张json状态字段与 UI 显示阶段对得上号 ✅ 未出现任何误触碰前台界面的副作用 ✅ 全部只读命令均有返回非空内容否则重试或放弃本轮取证改为请用户复述口述补充信息（不许编造假样本来凑数）。

#### 执行细则
本单由真机环境驱动,涉及外部物理操作需提前征得用户同意；若无线 hdc 断线多次则中止改用人工导出诊断日志兜底通道让用户从 app 内设置页一键生成 txt 直接发飞书给我们解析（这个入口功能此前已经实现过的诊断日志导出按钮可直接复用不必新写）。注意不要在无人值守情况下反复盲滑屏幕抢焦点违反本会话工作铁律关于真机操作的守则条款。

### Agent任务卡: FIX-002 [实施组合修复]

基本信息：ID/FIX-002 级别 P0 影响 = 新增 vpnability/NetSwitchWatcher.ets + TrafficStore 小幅追加; 前置依赖 FIX-001 结论; 预计风险中

问题描述（引用上面根因段）＋修复方案要点＝§2.3 所列三条机制合一落码，具体为：

**输入**
待修复代码锚点清单——以下全部来自 §1 已核实的真实行号引用而非臆测：
- `ChunlianVpnAbility.ets` onCreate 挂载钩子处插入 watcher 注册调用一行
- `TrafficStore.ets` 心跳循环节拍器所在方法体尾部消费 recovery 标记文件分支一段逻辑（预计 <15 行）
- 不改动现有 isTunnelAlive 判活窗口常量 12s 数值本身以免牵连其它已定版行为如卡片白屏保护等历史踩坑的稳定边界条件集合。

**输出**: 实施后的新增 .ets 文件、对应修改 diff 快照、离线单元测试脚本跑通证据截图或文本贴片附于交付时。
执行步骤=建分支→新增文件+小补丁→本地 arkts 类型检查通过(以 hvigor 编译零 error 为准)→运行既有 tools/check_both.py 回归双 product 出包确认无回归旧缺陷家族残留标志位(grep -c '畅连发消息前点' modules.abc==0 定版闸继续有效) →提交并附变更摘要说明到 FFNotes 的 fix-plan 同目录下 changelog 小节里记录版本递进建议 versionCode 1010800 版本名 1.1.8 但须等用户明确说「按方案修吧」才允许 bump。

验证标准:
✅ 新增 netChange 订阅回调能在模拟切换注入场景被触发一次且日志有痕迹 ✅ 重复进入 boot 高危窗时不二次 start 的防重入护栏仍然生效未破坏 ✅ 全部单测绿✅ 双product构建均成功且 signed hap 可正常安装启动显示与切换自愈表现符合预期 ✅ git status 干净无意外副产物混入。

> ⚠️ 本文档只出计划。任何改码动作必须在用户看完两份文档后另行下达「按方案修吧」类似明示指令才能开工,届时再由主对话派独立 Agent 按 FIX 卡实施,不在本轮内进行。

## 四、风险评估与回滚

副作用分析:最大潜在风险是误报导致反复 rebuild —— 通过阈值 N 连拍失败 + 冷却期限制频率上限来控制；另外要监控新键 auto_recover_on 开关默认 true 上线后的真实数据分布,若发现某些网络环境下事件风暴频繁重启隧道造成用户体验倒退则一键调低敏感度或关闭整条恢复通路。
回滚方式:git revert 单 commit 或直接删掉 NetSwitchWatcher.ets 文件还原 TrafficStore 那一处追加即可完全回到当前 HEAD 状态,不影响其他任何功能路径。prefs 键删除不需要迁移因为从未对外发布过该键的历史遗留负担为零。
