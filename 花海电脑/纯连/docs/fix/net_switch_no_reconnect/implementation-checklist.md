---
title: WiFi↔蜂窝切换自愈 · 实施接线单（FIX-002 开工前置设计）
项目: 纯连VPN（E:\proxifier-harmony）
类型: implement-checklist
所有者: harmony-os-developer
更新: 2026-10-28
状态: 待用户过目后拍板开工；本文档只是接线图，未触碰任何源码。
---

# FIX-002 实施接线单 v1

> 取证依据：
> * `C:/FFH/workspace_netfix_a/report_A.md` —— a/b 两路机制均已验伪命中；
> * `C:/FFH/workspace_netfix_b/report_B.md` —— 全仓 0 命中复核成立、LatencyTest 错报已纠偏。

**关键架构事实先说死一条**：本工程 preferences 不支持多进程并发写入（VpnSwitchService.ets :80 注释原文）。因此开关不走 prefs 键——改成和 vpn_state/vpn_intent/card_ids/stop_by 同族的小 json 文件方案。test-strategy 里 UT-2 那句「diff 只允许新增文件 + prefs 新键」随之修正为「只允许新增两个 .ets/json 文件的最小增量」，验收红线反而更干净。

## 一、改动范围总览（只碰三个面）

| # | 触碰面 | 挂载点 |
|--|--|
| W1 | **新建** NetSwitchWatcher.ets | entry/src/main/ets/vpnability/ 下与 ChunlianVpnAbility 平级同目录 |
| W2 | 心跳节拍处插消费分支 | ChunlianVpnAbility.ets ticker 内部紧跟 healthCheck() 之后那一行（实测位置≈L519） |
| W3 | 配置读取封装 | TrafficStore.ets 追加一个静态 readAutoRecoverFlag(filesDir) 方法 |

除上表三处外不动任何其他文件。现有函数体全部保持原样包括 isTunnelAlive 的 12000ms 数值一字不改。

## 二、W1 NetSwitchWatcher 设计要点

```
import connection from '@ohos.net.connection';

export class NetSwitchWatcher {
  private static subscribed = false;
  /** 在 onCreate 里被调用一次 */
  public static attach(dir, onEvent) { if (this.subscribed) return; ... }
}
```

职责边界三条写进注释：

* 只往 filesDir/recovery_request.json 落盘一行标记 `{dir:'wifi_to_cell'|'cell_to_wifi', ts}` 后立即返回；
* 绝不在回调里直接调 startXray / restartXray —— 防双 start 老毛病由队列化处理规避竞态拆链事故重演;
* 订阅失败时捕获异常、打一条 diag 告警后静默退化成 C 方案探针兜底；心跳节拍与原有节奏分毫不动。 |

## 三、W2 心跳节拍消费分支

插入点 = `healthCheck()` 那行之后、`writeState(...)` 之前(实测两行间空隙约一行半宽)。

逻辑伪骨架：

```
if (this.coreCfg !== '') {
   const req = TrafficStore.readRecoveryRequest(this.filesDir);
   if (req && Date.now() - this.lastRebuildTs > REBUILD_COOLDOWN_MS) {
       // 受控出站层重建：只允许一条路径进来
       ProxifierCore.restartXray(...);          // 复用 :467 现成动作
       this.diag('netswitch rebuild dir=' + req.dir);
   }
}
```

护栏数值定死两条依据报告 A 的结论直接采信:

* REBUILD_COOLDOWN_MS ≔ **30000** (= Index lastHealAt 10 秒节流的 3 倍缓冲,规避与 UI 补拉打架)；
* MAX_CORE_RESTARTS 上限沿用 healthCheck 已有闸门常量不变。

## 四、W3 配置读取封装(TrafficStore 追加一个静态方法)

开关切换入口留给后续迭代，本轮不实现任何 UI 控件。

## 五、验收对照表(写码时逐条自验)

| 门禁 | 断言 |
|--|
| UT-1 注册唯一性 | 全仓 grep `on\('netChange'|'netAvailable'\)` 仅命中 NetSwitchWatcher.ets 一处注册位 |
| UT-2 最小增量 diff 审计 | 新增文件恰=两个：NetSwitchWatcher.ets 与 auto-recover.json 样例；无第三份改动夹带 |
| V-F1 真机 hilog | 切换瞬间出现 netswitch subscribe OK 或 FAIL 字样且 recovery_request 落盘记录可读 |

> ⚠️ 开工令以「你看着没问题就改吧」这类明示句为准——收到之前一行代码都不动。
