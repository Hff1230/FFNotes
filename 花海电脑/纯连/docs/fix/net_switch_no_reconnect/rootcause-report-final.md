---
title: VPN 掉线根因终报 · continuous task FAIL 与 Xray 配置解析失败两断链接入完整因果链
项目: 纯连VPN（E:\proxifier-harmony, com.ventobyte.proxifier）
类型: rootcause-report-final
所有者: harmony-os-developer
更新: 2026-10-28
状态: 终稿（本轮纯只读取证，未动任何源码/构建文件/设备；E盘零写入，本文件为唯一落盘产物）
---

# rootcause-report-final · 两断链补锚 + 因果排序

> 采信基线:方案三件套(fix-plan.md / implementation-checklist.md / test-strategy.md)与
> `C:/FFH/workspace_netfix_b/report_B.md`(146行,三词 0 命中 + LatencyTest 例外条款)已通读。
> 本轮所有行号均在本轮树上**亲自 grep/通读复核过**,每条可按 file:line 复现原文。
> 设备侧数据(diag.log/engine.log)本轮无访问通道,凡涉设备实测一律标 **【未确认·待装机复现】**。

## 结论速览

| 断链 | 判定 | 首要锚点 |
|---|---|---|
| Q1 连续任务申请失败循环 | **次要根因(排第二)** —— 摧毁"后台自愈层"的执行权,不直接杀隧道 | EntryAbility.ets:175-180 |
| Q2 Xray 配置解析失败→restart 循环 | **首要根因(排第一)** —— 核心起不来 + 状态闭环谎报 alive 堵死全部自愈 | XrayConfigBuilder.ets:260 / ChunlianVpnAbility.ets:285,306,431-470 |

因果先后:Q2 在时序与因果上均居先(每次 startXrayCore/healthCheck 节拍即在场,开机即生效);
Q1 从 beginKeepAlive 起持续在场但只是使能层。两链交互关系见 §3。

---

## §1 Q1 「continuous task FAIL x1958次」判定出处与申请点

### 1.1 判定出处(日志行是谁写的)

- 写入点 `entry/src/main/ets/entryability/EntryAbility.ets:180`:
  `this.log('continuous task FAIL ' + JSON.stringify(e));`
- 经 `EntryAbility.ets:28-41 log()` 追加写入 `filesDir/diag.log`,行格式为 `hh + ' entry ' + line`
  (:36)。同成功分支对照 `:178 this.log('continuous task started');`
- **x1958 计数本身来自设备 diag.log 的 grep 计数,本轮无设备数据 → 【未确认·待装机复现】**
  (复现口径:`grep -c 'continuous task FAIL' diag.log`)。

### 1.2 申请点与 mode

- 申请点 `EntryAbility.ets:175-176`:
  ```
  backgroundTaskManager.startBackgroundRunning(this.context,
    backgroundTaskManager.BackgroundMode.DATA_TRANSFER, agent).then(() => {
  ```
- 声明值 `entry/src/main/module.json5:29`: `"backgroundModes": ["dataTransfer"],`
  (位于 abilities→EntryAbility 块内 :22-37)。权限 `module.json5:15`
  `ohos.permission.KEEP_BACKGROUND_RUNNING`,usedScene abilities ["EntryAbility"]。
- **mode 对齐核验**:声明侧 `dataTransfer`(小写字符串)与申请侧 `BackgroundMode.DATA_TRANSFER`
  一致 → 「声明 backgroundModes 与申请枚举不匹配」这一 9800005 成因可以排除。
- 注释佐证 `EntryAbility.ets:15`:`*   1. 申请 dataTransfer 长时任务（长时任务只能 UIAbility 申请）`;
  反证 `ChunlianVpnAbility.ets:146-147`:`// 长时任务不在这里申请：扩展进程无资格（实测 BusinessError 401）`
  ——所以 :vpn 扩展进程侧不可能持有长时任务,后台保活只能仰仗 UI 侧 EntryAbility 这一申请点。

### 1.3 9800005 与两个缺失的平台契约(全仓 grep 亲自复核)

- `9800005`:**全仓 0 命中**(.ets/.ts/.json5 全扫)。它是运行时 BusinessError 码,只会出现在
  设备 diag.log 的 `JSON.stringify(e)` 里;具体码值与含义 → 【未确认·待装机复现】。
- `updateBackgroundRunning`:**全仓 0 命中** → dataTransfer 长时任务从不更新进度。
  平台口径为该类任务需持续更新进度否则约 10 分钟被系统取消 → 本仓代码层面无法排除此取消路径,
  设备侧表现 → 【未确认·待装机复现】。
- `continuousTaskCancel`:**全仓 0 命中** → 任务被取消时无监听、无再申请动作。

### 1.4 FAIL 风暴的自持机制(代码层可证)

- `lastTaskAt` **只在成功分支更新**(`EntryAbility.ets:177 this.lastTaskAt = Date.now();`),
  FAIL 时永远停留在 0 → 5s 保活节拍(`:141 }, 5000);`)里
  `:135 else if (Date.now() - this.lastTaskAt > 300000) { this.requestTask(); }` **每拍都成立**
  → 每 5s 重申请一次 → 再 FAIL → 死循环。
- 1958 × 5s ≈ 2.7 小时量级,与「keep timer 存续期间 100% 失败率」自洽(算术推算,非设备实测 → 未确认)。
- requestTask 的全部触发点:`EntryAbility.ets:113`(beginKeepAlive 首次)、`:134`(heal 路径)、
  `:136`(5 分钟定期,见上)。

## §2 Q2 「Xray配置解析失败→restart循环」全链 f:line 索引

### 2.1 配置生成点(哪个 ts 文件拼的)

- 调用点 `ChunlianVpnAbility.ets:279`:
  `const cfg: string = buildTunConfig(profile, proxyIps, LOG_LEVEL, smartDirect);`
- 拼装体 `entry/src/main/ets/utils/XrayConfigBuilder.ets:230`
  `export function buildTunConfig(p: ProfileItem, proxyIps: Array<string>, logLevel: string, smartDirect: boolean): string`
  ——全字符串拼接式 JSON(文件头注释 :3 自述 "ArkTS strict-mode compliant: JSON built via strings")。
- smartDirect 取值 `ChunlianVpnAbility.ets:273-278`(默认 true,`ProfileStore.getSmartDirect()` prefs 读),
  UI 开关 `Whitelist.ets:168-171`。

### 2.2 具体坏字段

- **坏字段本体 `XrayConfigBuilder.ets:260`**:
  ```
  (smartDirect ? `{"domain":["geosite:microsoft","geosite:apple","geosite:steam"],"outboundTag":"direct"},` : '') +
  ```
  即 smartDirect=true 时把 `geosite:microsoft/apple/steam` 三分类写进 routing 规则。
- 恒定字段(不受 smartDirect 闸保护):`:259` `{"domain":["geosite:cn"],"outboundTag":"direct"},`
  与 `:266` DNS servers 的 `"domains":["geosite:cn"]` → **即使降级配置也要求 geosite.dat 里有 CN 分类**。
- 历史实证 `release/1.1.7/说明.md:7-9` 原文:
  ```
  config error ... illegal domain rule: geosite:microsoft
  failed to check code MICROSOFT from geosite.dat > EOF
  healthCheck 连续重启 12 次全失败 → VPN 显示开着但完全不通。
  ```
  (`:11-13` 原因:设备 filesDir 里的 geosite.dat 还是老版本只有 CN 分类,旧文件 1.79MB 落在
  「合理区间」内,prepareGeodata 只按大小判断就认为「已就绪」)。

### 2.3 rawfile geosite json 版本闸逻辑(现码)

- 版本常量 `ChunlianVpnAbility.ets:34`: `const GEODATA_VERSION: string = '2026-10-26-v3';`
- 版本闸 `:333-334`:
  ```
  const installed: string = this.geodataVersion(dir);
  const force: boolean = installed !== GEODATA_VERSION;
  ```
  读侧 `:370-378 geodataVersion()` 读 `filesDir/geodata.version`(:372),无文件返回 ''。
- 尺寸窗口 `:324-325`: `minSize=[100*1024, 300*1024], maxSize=[2*1024*1024, 4*1024*1024]`。
- 包内 rawfile 实体(本轮实测):`geoip.dat 343022 B`、`geosite.dat 1855542 B`
  (1855542B≈1.77MB,落在 [300KB,4MB] 窗口内 → 仅版本号不匹配才强制重拷,尺寸闸永远放行)。
- **残余风险点 A**:`prepareGeodata` 的 catch `:364-367` 异常时 `return ''` → assetDir='' 传给核心
  → geosite:cn/geoip:cn 全部加载失败 → 连降级配置(:260 为空、但 :259/:266 仍要 CN 分类)也起不来。
- **残余风险点 B**:`:285 this.coreCfg = cfg;` 在 `:289 ProxifierCore.startXray(...)` **之前**赋值,
  两次尝试都失败后 coreCfg=cfg2 非空 → healthCheck 永远走「原地 restart」分支(拿同一份坏配置),
  **不再**走 boot-retry 分支重新跑 startXrayCore 换新配置。
- 降级分支 `:290-298`(1.1.7 新增,现码在):
  `if (err !== '' && smartDirect) { ... const cfg2: string = buildTunConfig(profile, proxyIps, LOG_LEVEL, false); ... }`
  伴随 diag `:294 'smartDirect config failed, fallback without geo categories: ' + err`。
  代码注释 `:291-293` 与 geodata 闸注释 `:329-332` 原文自述此场景(与 1.1.7 日志互相印证)。

### 2.4 restart 判定函数与状态闭环

restart 判定函数 = `ChunlianVpnAbility.ets:431 healthCheck()`,节拍来源 `:499-524 startTicker()`
(`setInterval(..., 2000)` :523,每 2s 调 `:516 this.healthCheck();`)。

| 闭环节点 | file:line | 原文(节选) |
|---|---|---|
| boot 兜底闸 | ChunlianVpnAbility.ets:432 | `if (this.coreCfg === '') {` |
| intent 闸 | :436 | `if (!this.readIntentDesired()) return;` |
| boot 重试上限 | :438 + :30 | `if (this.bootRetries > MAX_BOOT_RETRIES) return;`(`MAX_BOOT_RETRIES: number = 25`) |
| fd 泄漏闸 | :461 + :27 | `const leaking: boolean = fds >= FD_LIMIT;`(`FD_LIMIT: number = 1200`) |
| restart 放行条件 | :462-463 | `if (alive && !leaking) return;` / `if (this.coreRestarts >= MAX_CORE_RESTARTS) return;` |
| 上限 | :28 | `const MAX_CORE_RESTARTS: number = 50;` |
| 计数器从不归零 | :49/:464 | grep `coreRestarts` 全仓 6 处:仅 :49 初始化 0、:464 自增,**无任何 reset** |
| restart 动作 | :467 → ProxifierCore.ets:73-80 | `ProxifierCore.restartXray(this.coreCfg, this.coreTunFd, ...)`(stopXray→同 cfg 再 startXray) |
| 失败标记 | :469 | `if (err !== '') this.diag('health restart FAIL ' + err);` |
| **谎报节点①** | :306 | `TrafficStore.writeState(this.filesDir, true);` —— 在 :289/:297 两次 startXray 均 err!=='' 时**仍无条件**写 active=true |
| **谎报节点②** | :586 + :518 | `this.tunActive = true;`(tun fd 建立即置,与核心生死脱钩)→ 节拍 `TrafficStore.writeState(this.filesDir, this.tunActive, this.tunActive ? 'on' : 'boot');` 每 2s 刷新心跳 |
| 判活读侧 | TrafficStore.ets:324-337 | `isTunnelAlive` = `s.active !== true → false`(:332) + `(Date.now() - s.updated) < 12000`(:333) |
| 判活窗口常量 | TrafficStore.ets:333 | 12 秒(与 fix-plan L42 口径一致,isBooting 6s 窗口 :248-261) |

**状态闭环结论**:配置解析失败 → 核心没起,但 :306 无条件写 true、:586/:518 让心跳持续为
`active=true` → `isTunnelAlive` 恒为真 → 下游全部自愈入口看不到故障:

- a路 `Index.ets:95`:`if (desired && !alive && !booting && Date.now() - this.lastHealAt > 10000)`
  (四重门槛亲验::90 alive、:93 desired、:94 booting、:97-102 want cmd='resume'、:103
  `vpnExtension.startVpnExtensionAbility(w)`、节拍 3000ms :122)——**行号与既有证据一致,仍有效**。
- b路 `EntryAbility.ets:130`:`if (!alive && !booting) { this.heals++; ... this.startVpn(); this.requestTask(); }`
  (:128 alive、:129 booting、节拍 5000ms :141)。
- 卡片第二道闸亲验仍有效:`VpnCardAbility.ets:173-178`
  `if (TrafficStore.isBooting(dir)) { ... NotifyHelper.note('card resume: booting, wait'); ... return; }`
  (:173 判定、:175 原文,注意实际字符串带逗号 `booting, wait`);:166-171 为 alive 闸。

→ 这就是 1.1.7「VPN 显示开着但完全不通」的机理:故障被状态闭环**对内对外都藏起来了**。

## §3 两个 failure 的因果先后与首要根因排序

**排序:Q2(配置解析失败→restart 循环)排第一,Q1(continuous task FAIL)排第二。**

判定理由:

1. **单因致病性**:Q2 单方面即可让隧道整体失效(核心起不来,出站层根本不存在),并主动污染
   全部自愈通道赖以判定的唯一状态源 vpn_state.json(:306 无条件 writeState(true) + :586/:518
   tunActive 与核心生死脱钩)→ a路:95 与 b路:130 的 `!alive` 条件永不满足 → 自愈永久被堵死。
   Q1 单独发生时不碰隧道一分一毫——隧道照跑,只是失去了「后台保护」这一层。
2. **时序**:Q2 在每次 startXrayCore(开机/补拉即触发)与每 2s healthCheck 节拍上持续在场;
   Q1 从 beginKeepAlive(:110-142)起在场。故障现象「断网/假联机」的直接成因是 Q2。
3. **实证等级**:Q2 有真机日志级实证(1.1.7 说明.md:5-13,config error→12 次 restart 全失败→
   显示开着但不通)且两条修复(版本闸/降级)已落码但留有 §2.3 残余风险 A/B;Q1 的 1958 计数
   只有代码层自持机制(:177/:135 的 FAIL 风暴)可证,设备侧数值未确认。
4. **交互效应(为什么两个都要修)**:
   - Q1 好了、Q2 还在 → alive 依旧谎报为 true,Q1 恢复的 b路 heal 依旧不触发 → 无改善;
   - Q2 好了、Q1 还在 → 隧道正常时一切无恙;但后台一旦真出事(:vpn 被杀/fd 泄漏连坐),
     EntryAbility 无长时任务保护可被冻结 → 5s keep timer 停摆 → b路 heal 失效 →
     「不管在不在后台都该自愈」的后半句不成立,直到用户进 app 才被 a路救回。
   - 结论:Q2 是病根,Q1 是免疫缺陷;先 Q2 后 Q1 的顺序修复收益最大化。

## §4 完整因果链(两断链接入后的拼图)

```
[开机/补拉] onCreate → setupVpn :526 → createVpnConnection :532 → tun fd :582-586 (tunActive=true)
   → startXrayCore :208 → prepareGeodata :319 (版本闸 :333-334, 异常→assetDir='' :364-367)
   → buildTunConfig :279 → XrayConfigBuilder:260 坏字段(geosite:microsoft/apple/steam)
   → [Q2] 核心报 illegal domain rule → :290-298 降级 cfg2(仍含 geosite:cn :259/:266)再试
   → 仍失败 → :285 coreCfg=cfg2 已预赋值 + :306 writeState(true) 无条件 → 谎报 alive
   → healthCheck :431 每2s → :463 上限50内每2s restartXray 同一坏cfg(:467) → restart循环
   → a路 :95 / b路 :130 因 alive=true 全部静默 →「显示开着但完全不通」

[后台保活] beginKeepAlive :110 → requestTask :162 → startBackgroundRunning :175 (DATA_TRANSFER)
   → [Q1] FAIL(:180) → lastTaskAt 不更新(:177) → :135 每5s重申请 → FAIL 风暴(x1958,设备侧未确认)
   → 无 updateBackgroundRunning(0命中) + 无 continuousTaskCancel 监听(0命中)
   → UI 进程后台无任务保护 → 5s keep timer 可被冻结 → b路 heal 失效

[网络切换] WiFi⇋LTE → 出站 socket 悬死;全仓 netChange|netAvailable|netBlockedChange 0 命中
   (本轮独立复核,与 report_B §4 结论一致无漂移) → 无任何一方重建出站层 → 断网直到进 app
```

补拉方全枚举(全仓 `startVpnExtensionAbility` 7 处,FgWatch 为无障碍场景特例):
`FgWatchAbility.ets:115`(畅连离开后 resume)、`VpnCardAbility.ets:180/:191`(卡片手动+2s补一次)、
`EntryAbility.ets:155`(b路 heal/startVpn)、`Index.ets:103`(a路自动兜底)/`:611`(手动)、
`VpnSwitchService.ets:78`。后台常驻的只有 EntryAbility 与卡片进程,而卡片进程
`verify :205-213` 明确「不再补发 start」——所以后台自愈实际只剩 b路一条,Q1 直接打击的就是它。

## §5 修复建议 top3(排序即接线点与回滚)

1. **FIX-RC1 配置失败不再谎报 alive + coreCfg 后置赋值**【最高优先,治 Q2 病根】
   - 接线点:`ChunlianVpnAbility.ets:285`(coreCfg 改为 startXray 成功后赋值)与 `:304-307`
     (writeState/writeIntent 按 err 结果写,失败写 `writeState(false,'boot')` 交还给 boot-retry
     与 a/b 路判活)。
   - 回滚:单 hunk revert——恢复 :285 预赋值与 :306 无条件 writeState 即回到现状。
2. **FIX-RC2 dataTransfer 长时任务契约补齐**【次优先,治 Q1】
   - 接线点:`EntryAbility.ets:162-185` requestTask 成功分支后周期调
     `updateBackgroundRunning(DATA_TRANSFER, progress)`(可挂 :115-141 的 5s 节拍内)+
     continuousTaskCancel 监听,取消即再 requestTask;落码前先装机取证 9800005 与 10 分钟取消行为。
   - 回滚:删除新增的 update 调用与监听两处,单 commit revert。
3. **FIX-RC3 网络切换自愈(既定 A+C 组合方案)**【治 ISSUE-NETSWITCH-01 本体,方案已备】
   - 接线点:按 implementation-checklist W1/W2——新建 `NetSwitchWatcher.ets` 订阅 netChange 落盘
     recovery_request;`ChunlianVpnAbility.ets:516` healthCheck 之后那一行消费标记受控 restart。
   - 回滚:删 NetSwitchWatcher.ets + 还原 TrafficStore 追加(fix-plan §四 已写死,prefs 键无历史负担)。

## §6 待装机复现验证项(设备侧数据本轮全部缺失,如实申报)

- diag.log 中 `'continuous task FAIL'` 计数是否=1958,`JSON.stringify(e)` 的 code 是否 9800005;
- diag.log 是否出现 `'startXray err='`(:300)、`'smartDirect config failed'`(:294)、
  `'health restart #N'`(:466)及其节拍是否≈2s;engine.log(.prev) 是否有
  `illegal domain rule`/`failed to check code ... > EOF` 原文;
- 设备 `filesDir/geodata.version` 实际内容 vs 包内 `2026-10-26-v3`;设备 geosite.dat 是否真含
  microsoft/apple/steam 分类(包内 rawfile geosite.dat=1855542B 的分类覆盖无法静态确认);
- DATA_TRANSFER 长时任务无进度更新是否在 ~10 分钟被取消(本仓 0 处 updateBackgroundRunning,
  只能装机观察);连续任务被取消后 EntryAbility 后台冻结的实测窗口;
- WiFi⇋LTE 切换后四 json(vpn_state/vpn_intent/card_ids/stop_by)字段轨迹(FIX-001 既有口径)。

## §7 本轮复核记录(检索方法与漂移说明)

- 三词复核:`netChange|netAvailable|netBlockedChange` 在 E:/proxifier-harmony 全仓
  (.ets/.ts/.json5 全部文件、含大小写不敏感通道)**0 命中**——report_B §4 结论无漂移,本轮独立成立。
- **LatencyTest 例外条款(口径亲自阅后)**:report_B §3 写「当前树内不存在该文件」,**本轮树上
  `entry/src/main/ets/utils/LatencyTest.ets` 实存**(历史状态漂移,以本轮为准)。其 :2
  `import connection from '@ohos.net.connection';`、:43 `await connection.getAddressesByName(host);`
  ——仅用于测速 DNS 解析探针,非切换回调;且该文件不含三关键词 → 三词 0 命中统计口径不受影响。
  此后若该文件新增任一 token,按 report_B 约定单独列示行号。
- a路/b路/状态函数行号逐一亲验:Index.ets:90/:93/:94/:95/:97-103/:122;
  EntryAbility.ets:128-134/:141;VpnCardAbility.ets:166-178;TrafficStore.ets:248-261/:324-337
  ——与既有证据(fix-plan §1.2、任务简报)一致,无漂移。
- 新增锚点均为本轮首次取证:EntryAbility.ets:15/:113/:123/:128-136/:155/:162-185;
  module.json5:15/:29;ChunlianVpnAbility.ets:30/:34/:279/:285/:290-298/:304-307/:306/:333-334/:364-367/:431-470/:516-523/:586;
  XrayConfigBuilder.ets:230/:259/:260/:266;ProxifierCore.ets:73-80;rawfile geoip.dat 343022B / geosite.dat 1855542B。

*Report end. — 任务A收工,E盘全程只读,未 patch / 未 build / 未 git / 未 hdc;唯一写入=本文件。*
