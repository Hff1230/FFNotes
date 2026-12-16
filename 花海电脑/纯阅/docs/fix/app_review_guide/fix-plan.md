# 纯阅 · 评价引导（应用内评分弹窗）方案

> 立项：2026-10-28（用户需求原话「参考文档，添加评价引导，控制评价指引频率」，参考文档＝华为应用市场《应用评论服务 / 应用内评分弹窗》口径）
> 归属：`AppReview.ets`（新）+ `Reader.ets` / `Index.ets`（触发点 + 关于页入口）
> 铁律：先文档后改码；评价引导属**用户可见功能**，动它就要同批改 `changelog_*.txt`、抬版本号（版本号由用户当场定档）

## 一、官方能力与硬约束（以本机 SDK d.ts 为准，不照抄二手文档）

| 项 | 事实 | 取证 |
|---|---|---|
| 接口 | `commentManager.showCommentDialog(context): Promise<void>` | `<IDE>/sdk/default/hms/ets/api/@hms.core.appgalleryservice.commentManager.d.ts:41` |
| 门槛 | `@since 6.0.0(20)`、`@stagemodelonly`、`@syscap SystemCapability.AppGalleryService.Distribution.Comment` | 同文件 17~19 行 |
| 返回值 | `Promise<void>`，**不携带**任何「用户是否真的提交了评分」信息 | 同上 |
| 系统拦截错误码 | `1021500007` 本版本已评过 / `1021500008` 评论次数已达上限 / `1021500009` 一年内已评过 | 同文件 33~36 行 |
| 其他错误码 | `1021500001~006`（系统错误/服务失败/连不上应用市场/写参数失败/上下文无效/未登录华为账号） | 同文件 27~32 行 |
| 频率上限 | 同一用户**一年最多 3 次**；平台禁止以付费/奖励/第三方渠道操纵评分 | 参考文档（官方口径） |
| 环境限制 | **不支持模拟器**，只能真机；需设备上装应用市场且用户已同意其隐私协议 | 参考文档 |

→ 结论：**不能预先查询「用户是否评过」**，只能「直接调 → 按错误码回头标记」。所以本地状态机只管「我们问过几次」，系统状态机管「用户评没评」。

## 二、口径（用户可感知的行为）

1. **自动引导只在一个时机出现**：退出阅读页（＝一次完整阅读会话结束，官方推荐「核心功能使用完成后、体验良好时」）。冷启动只做「计数与状态维护」，**不在启动时弹**（启动弹最容易让人反感）。
2. **关于页放一个常驻主动入口**：「给纯阅评分」一行，用户自己点才拉起（不受频率闸限制，系统自己会拦已评过的）。
3. **分流**：关于页紧邻一行已有「联系反馈」（邮箱），不满意的人走反馈、满意的走评分；不做「好评返现/送奖励」类诱导（平台红线，会下架）。
4. 全静默失败：任何异常只落日志，**绝不影响开书/翻页/退出**。

## 三、频率闸（本次「控制评价指引频率」的实体）

状态存 `settings` 表（`DBHelper.getSetting/setSetting`），键前缀 `review*`：

| 键 | 含义 |
|---|---|
| `reviewDays` | 累计使用天数（跨自然日 +1） |
| `reviewDay` | 上一次计入的日期 `YYYY-MM-DD` |
| `reviewSessions` | 已完成的阅读会话数（退出阅读页 +1） |
| `reviewAskAt` | 上次自动引导时间戳（ms，0=从未） |
| `reviewYear` / `reviewYearCount` | 本自然年已自动引导次数 |
| `reviewDone` | `1` = 系统报「已评过/达上限」⇒ 永久停止自动引导 |
| `reviewMuted` | `1` = 用户点过「不再提示」⇒ 永久停止自动引导 |

纯函数闸（`AppReviewGate.decide(state)`，可离线跑、有门禁单测），**任一不满足即不问**：

1. `done || muted` ⇒ 不问（why=`done`/`muted`）
2. 本自然年已问 ≥ **3** 次 ⇒ 不问（why=`year-cap`，与系统上限对齐）
3. 距上次 < **90 天** ⇒ 不问（why=`gap`）
4. 累计使用天数 < **2** ⇒ 不问（why=`days`）
5. 已完成阅读会话 < **3** ⇒ 不问（why=`sessions`，避免刚装就弹）
6. 同一进程内最多触发 1 次（内存闸，防双入口叠加）

参数集中在 `REVIEW_LIMITS`，要放宽只改常量。

## 四、改动落点

| 文件 | 改动 |
|---|---|
| `entry/src/main/ets/utils/AppReview.ets` | 新增：`AppReviewGate`（纯判定，零依赖）+ `AppReview`（读写 settings、调 `showCommentDialog`、错误码处理、hilog/dlog） |
| `entry/src/main/ets/pages/Reader.ets` | `aboutToDisappear()` 尾部 `void AppReview.onReaderExit(ctx, db)`；关于面板加「给纯阅评分」行 |
| `entry/src/main/ets/pages/Index.ets` | `aboutToAppear()` 尾部 `void AppReview.onShelfAppear(ctx, db)`（只计数/维护天数，不弹）；关于页加「给纯阅评分」行 |
| `resources/<lang>/element/string.json` ×11（base + 10 语言） | 新键 `review_entry_title` / `review_entry_hint` / `review_thanks` / `review_unavailable` |
| `rawfile/changelog_<lang>.txt` ×10 | 版本更新内容里加一条「可以给纯阅评分了（一年最多提醒 3 次，不喜欢可以在关于页关掉）」 |

回滚方式：`git revert` 本轮提交；`AppReview.ets` 删除后两个页面的调用点各 1 行、字符串键 4 个 —— 无数据迁移、无库结构变更。

## 五、验收判据（进 04，不接受「看起来好了」）

1. **编译即证**：`python tools/check_both.py` 两包绿（自用版 + 上架版）且上架版 needles 零命中。
2. **闸门离线单测**：`python tools/review_gate_selftest.py` —— 用 Node 跑 `AppReview.ets` 的 `AppReviewGate`（复制成 `.ts`），逐条断言 6 条闸 + 反向对照（把 `MAX_PER_YEAR` 改成 99 / `GAP_DAYS` 改成 0 必须变红）。
3. **真机调用链**：上架版或自用版装机后，关于页点「给纯阅评分」→ `hilog -x | grep appreview` 出现 `show|res=ok`（拉起）或 `show|res=err code=10215000xx`（设备侧原因，含未登录华为账号/非应用市场安装），**不许闪退**。
4. **频率可证**：真机 `cat /data/app/el2/100/base/com.longxia.huaweireader/haps/entry/preferences/settings` 不行时改烧库判据 —— 退出阅读页后 `settings` 表出现 `reviewSessions` 递增、`reviewDay` 为当天；同日第二次退出不再弹（内存闸 + 90 天闸）。
5. **不改坏红线**：阅读进度、听书、退出保存三条路径回归（`tts_save.txt` 的 `save|…|off=` 仍递增、`exit-reader` 行仍在）。

## 六、限制与已知不可验项

- **模拟器不支持**该接口 ⇒ 模拟器上只能验「不崩、不误弹、计数正确」，不能验弹窗外观。
- 「用户是否真的提交了评分」应用侧永远无法得知（官方无回调）；`reviewAskAt` 记录的是「我们问过」，不是「用户评了」。
- 测试阶段的评分会继承到正式上架评分（官方口径）⇒ 测试期不要用真机反复点评分。

## 七、口径变更与实测证据（2026-10-28）

### 口径变更（用户追加）
**自用版不需要评价模块** ⇒ 评价引导只进**上架版**：`AppReview.enabled()` = `!BuildProfile.ENABLE_BOOK_SOURCE`，
自用版四个入口（`onShelfAppear` / `onReaderExit` / `askNow` / `setMuted`）全部零行为；页面侧「给纯阅评分」
整块 UI 与两处调用点各再判一次 `BuildProfile.ENABLE_BOOK_SOURCE`（漏判也不会在自用版出现）。
副作用：8 个 `review_*` 字符串仍在自用版 `resources.index` 里（纯资源、无渲染、无调用）；
若要连文件一起从自用版包里删掉，得给自用版新加一道裁剪（现有裁剪只做「上架版去书源」这一个方向），未做。

### 模拟器实测（Pixel/1080×1920，`127.0.0.1:5555`，API 26）
| 步骤 | 结果 |
|---|---|
| 自用版（default product）关于页 `dumpLayout` | 只有 开发者/版本/支持格式/包名/联系反馈/诊断日志，**无**「给纯阅评分」「不再提醒」 |
| 临时把 `build-profile.json5` default 的 `ENABLE_BOOK_SOURCE` 置 `false` 重建（复现上架版 UI） | 关于页出现「给纯阅评分 / 不再提醒 / 你的评价是对纯阅最大的支持 · 一年最多提醒 3 次」 |
| 点上「给纯阅评分」 | `hilog`：`appreview: show\|src=manual\|res=err\|code=1021500006\|already=0\|msg=The user has not signed in to their HUAWEI ID.` —— 调用链通、错误码被正确分类、**不崩溃**、不误标 `reviewDone` |
| 打开《使用说明》→ 返回书架 | `appreview: gate\|scene=exit\|ask=0\|why=days\|days=1\|sess=1\|y=0\|gap=-1`（首日不弹，符合闸门） |
| 启动时 | `appreview: day\|n=1\|d=2026-10-28`（天数计数一次，不弹） |

> 验完立刻把 `build-profile.json5` 还原（`git diff` 空），并重跑 `check_both` 两包绿。

### 门禁结果
- `python tools/review_gate_selftest.py` → **GREEN**：生产码 20 案例全过；反向对照（`MAX_PER_YEAR=99` / `GAP_DAYS=0`）6 条变红 = 有牙。
- `python tools/check_both.py` → 两包绿（自用版 4.40MB / 上架版构建 OK + 产物零书源痕迹）。
- `i18n_key_crosscheck.py` → PASS（11 语言 204 键；新键 8 个无缺、无死键告警新增）。

### 本轮未做（等用户拍板）
1. 版本号与 10 份 `changelog_*.txt`（属用户可见功能，按版本铁律等定档，不许擅自抬）。
2. 真机验收（`showCommentDialog` 不支持模拟器；上架版包只能用 AGC 渠道，真机需装自用版以外的正式包）。

## 八、FIX-AR-01：已评价/不再提醒状态重启失效（2026-10-28 用户报）

**用户原话**：「点前往评分提示你已评价过；关闭应用后重新启动主界面、关于还是出现评价相关展示。应该本地持久化。」

### 定位（先取证，不改码）
1. 关掉应用数据里的持久化**是好的**：模拟器上勾「不再提醒」→ 强杀 → 拉库
   `/data/app/el2/100/database/com.longxia.huaweireader/entry/rdb/reader.db`（+ `-wal` 一起拉，否则看不到最新行）
   → `sqlite3 reader.db "select skey,svalue from settings"` 得 `reviewMuted|1`。⇒ 写侧没问题，**读侧有问题**。
2. 冷启动后书架「前往评分」仍在（`dumpLayout` 命中）。**回主屏再回前台**（= 第二次 `onPageShow`，此时库已就绪）
   → 入口消失。⇒ 读逻辑没错，是**读得太早**。
3. 真因：`Index.aboutToAppear()` 是 `async`，`await this.db.init()` 要等 `getRdbStore` + 若干 `executeSql`；
   ArkUI **不等** `aboutToAppear` 的 await，`onPageShow()` 先跑 ⇒ 那里读 `reviewMuted/reviewDone`、
   调 `Satisfaction.boot()` 时 `this.store === null` ⇒ `DBHelper.requireStore()` 抛错 ⇒ 被 `catch` 吞成 `false`
   ⇒ 「没静音 / 没评过」⇒ 入口复活，且书架/关于页此后**不再重读**，整场会话都是错的。
   关于页那行只看 `@StorageLink('satisfactionStopped')`，同一个失败让它一起错。

### 修法（三处，全部围绕「库就绪后才读」）
| 文件 | 改动 |
|---|---|
| `utils/Satisfaction.ets` | `boot()` 增加硬闸：`if (!db.isReady())` ⇒ 记 `boot\|skip=db-not-ready` 后**直接 return，不广播任何状态**（宁可保留上次结论，也不许把持久化状态读成 false）；成功路径补 `boot\|done=…\|on=…\|stopped=…` 日志 |
| `pages/Index.ets` | 新增 `syncReviewUI()`（先 `waitDbReady()` 最多 20×150ms，再读 `isMuted/isDone` + `Satisfaction.boot`）；`aboutToAppear` 在 `await db.init()` **之后** `await` 它；`onPageShow`/打开关于页都改调它；`aboutToAppear` 同步段先 `AppStorage.setOrCreate('satisfactionStopped', true)`（读到真值前保守隐藏，不闪入口） |
| `pages/Reader.ets` | 打开关于面板改调本地 `syncReviewUI()`（同样先等库就绪再读） |

### 验收（不接受「看起来好了」）
1. 模拟器：库内 `reviewMuted=1` → 冷启动 `dumpLayout` **无**「前往评分」；`hilog | grep satisfaction` 出现
   `boot|done=0|on=0|stopped=0`，**不许**出现 `boot|skip=db-not-ready`（冷启动这条路径上）。
2. 离线门禁（本轮新增）：`python tools/review_gate_selftest.py` 追加「冷启动持久化」用例 ——
   库未就绪 ⇒ 不广播；`done=1` ⇒ `stopped=1`；`muted=1` ⇒ `on=0`；反向对照（删掉 `isReady` 闸）必须变红。
3. 两包门禁 `python tools/check_both.py` 绿。
4. 真机：用户手机上重装后，点过「前往评分」得到「已评价过」→ 强杀重开 → 书架与关于页都不再出现评价入口。

### 实测（2026-10-28 模拟器 127.0.0.1:5555，上架版 UI 包）
| 步骤 | 修前 | 修后 |
|---|---|---|
| 勾「不再提醒」→ 强杀重开 | 书架「前往评分」**又出现** | 不再出现；`hilog`：`satisfaction: boot\|done=0\|on=0\|stopped=0`，无 `skip=db-not-ready` |
| 解锁「暖阳余晖」（1 次）→ 强杀重开 | 主题页头会回落成 `1 次 · 4/61 套`（像丢了） | 仍为 `0 次 · 5/61 套`；库内 `unlockUsed=1`、`unlockedThemeKeys=["g_sunset"]` |
| 强杀前后开「阅历」 | —— | 等级/成长值/看书时间/使用天数完全一致（`insReadMs=30005` 落库在） |

## 九、同批修：主题解锁与阅历也不能「重启就丢」（用户追加口径）

用户原话：「主题解锁及阅历相关数据都不能重启就丢失。」定位到**同一类病根**（读库早于 `db.init()` 完成），
另有两条会**真丢数据**的写法一起收掉：

| 位置 | 问题 | 改法 |
|---|---|---|
| `Index.onPageShow` | `ThemeUnlock.snapshot()` 与评价状态同批早读 ⇒ 读成空 ⇒ 已解锁皮肤全上锁、次数变 0 | 改走 `syncLocalStats()`：先 `waitDbReady()`，且 `snap.ok=false` 时**不覆盖**现有显示 |
| `ThemeUnlock.grantToday` | `catch { return 1 }` 会在读库失败时凭空造出「第 1 天」，把已存次数读成 0 | 库没就绪/读失败 ⇒ 返回 0 且**不写库**；新增 `keysOrNull()` 区分「没解锁」与「读不到」 |
| `ThemeUnlock.remain` | 读不全时仍按 `used=0 + keys=[]` 做封顶写回，会**永久压低**真实次数 | 读不全 ⇒ 只算不写；封顶写回只在两处读成功时做 |
| `Reader.loadReaderSetting` | 快照读失败 ⇒ `keys=[]` ⇒ 已解锁主题被判锁 ⇒ `themeIndex=0`（用户选的主题被重置） | `snap.ok` 为假时不判锁、不回落 |
| `Insight.load` / `flush` | 读失败一律吞成 0（显示「数据没了」）；flush 先清缓冲再写库，写失败时长永久丢 | `load` 库未就绪返回 `null`（页面跳过渲染）；`flush` 先写成功再扣缓冲，库未就绪整体不动 |

门禁：`tools/review_gate_selftest.py` 的「源码接线」一栏新增四条断言
（`syncLocalStats` 存在、`onPageShow` 里不许直接读 `ThemeUnlock.snapshot`、两个 utils 必须有 `isReady` 闸、
`Reader` 必须用 `snap.ok`），反向对照（删 await / 换回早读 / 拆解锁闸）必须变红 —— 实测 RED。


