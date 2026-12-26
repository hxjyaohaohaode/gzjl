# 时序 · 个人与团队年度报告

年报入口在工作台顶栏。点击入口、登录后的小卡片或访问 `/annual/2026` 即可查看。轻点滑钮、拖到右侧、回车或空格都能开启。上下滑动、滚轮、方向键和底部箭头都能翻页。退出后入口仍在顶栏。

## 时间和范围

- 这一期按北京时间计算。沿用 2026 年 12 月 15 日的开放日。2026 年 12 月 31 日 23:59 整分钟计入，2027 年 1 月 1 日 00:00 起定稿，1 月 3 日 12:00 关闭。关闭后按钮与打开的报告一起消失，接口返回 410。服务端校验每次请求。
- 自动邀请会避让计时、已打开的弹窗和正在进行的操作。会话存储只记住组织和成员是否已看到邀请。工时、原文和金额随报告关闭释放。
- 登录用户查看本人。拥有组织级团队分析权限的负责人可在邀请上切换团队版和个人版。团队只含汇总，个人版按现有权限显示本人记录和结算。用户在查看期间被撤权后不能沿用之前的授权。

## 数据来源

`/api/me` 提供身份和服务器时间。`/api/annual/2026` 接受 `scope=self` 或 `scope=organization`。服务端读取同一份投影，客户端不指定成员或服务器日期。工作台实时变更、重新进入前台均可触发刷新，年内每 15 秒补查。当前页和音乐连续保留。

- 工作时间按 2026 年内的实际记录计算，扣除休息。跨界时间按有效区间计入，不引用跨年描述。日均只除以有有效记录的天数。计时器时长和实际操作天数分别统计。只比较同一节点不同日期的真实进度填报。
- 项目汇总取有实际工作的项目。主要项目的节点和成员按当前访问权限过滤，个人版只保留本人节点。团队交集只表示同一天都留下了记录。
- 个人结算限完整落在年度内的已结算周期，按最新有效批次、币种分组后取整到分。奖励和补贴取正值明细，报销按费用日期计入已批准笔数。
- `0019_yearbook.sql` 创建年度投影和定稿表。跨年后第一次读取或第一次相关写入前，在同一事务固定所有账号的数据。到期后的下一次相关写入清除临时定稿。需在截止时间前应用该迁移才能保留跨年后的首次修订前状态。

## 根据事实选择内容

| 场景 | 读者会看到什么 |
| --- | --- |
| 没有可展示工时 | 打招呼和祝福。已有核实的个人结算或报销时单独保留。 |
| 有一条记录或少量工作日 | 读到具体日期、项目或原话，略过全年习惯推断和空月份。 |
| 同一任务有进展 | 两个不同日期、相同节点、较晚填报值更高，才展示两次填报的日期与进度。 |
| 夜间工作较多 | 至少三个有记录的日期，22 时至次日 6 时占三成以上，且峰值在该时段，才提示休息。 |
| 月份间有空档 | 只呈现有记录的月份。不推测缺席原因或做出勤比较。 |
| 学习、项目、同伴等线索更强 | 各自调整章节先后、主数据、插图和回应。节气和节日由平台日历按实际日期匹配。 |
| 组织负责人 | 看团队全景、项目阶段、伙伴投入、审批和本人审核，无个人排名。 |

`model.ts` 决定场景与顺序，`voices.ts` 提供 9 种情形各 3 组开场、回应、祝愿。同一账号同一年度稳定选句，事实变化可以改变情形。常规回顾还有 15 类工作主题的专属表达。内容通过本地规则匹配，无在线生成服务或第三方业务数据传输。

## 交互与资源

- 邀请卡使用 [Liquid Glass Slide to Confirm](https://liquidglass.onemorethink.dev/)，短拖会回弹。用 [Date Reel](https://liquidglass.onemorethink.dev/docs/date-reel) 翻看本年度任意已过去的一天，或跳到第一天、工时最多的一天和最近一次。[Action Button](https://liquidglass.onemorethink.dev/docs/action-button) 的水滴合入按钮后生成并预览纪念卡。三个源组件均由 `scripts/yearbook-glass.jsx` 挂载。构建依赖、版本和源码提交号见 `scripts/build-yearbook-glass.mjs`，运行 `node scripts/build-yearbook-glass.mjs <liquid-glass仓库> <独立依赖目录>` 重新打包。
- [Tear Ticket](https://reactbits.dev/micro/tear-ticket) 的票根在结算页自动撕下，正文留在原位。[Fold Text](https://reactbits.dev/text-animations/fold-text) 的折叠字效用于标题。翻到最后一页时，当年的真实数据出现在一张纸上，自动揉起、抛出，再迎接新年。`node scripts/yearbook-paper.mjs` 用 [Paper Crumple](https://reactbits.dev/micro/paper-crumple) 的网格约束预计算纸的形变，浏览器只在过渡期间绘制纹理。减少动态效果时直接进入新年。
- [Canvas UI](https://canvasui.dev/components) 的 Ripple 与 Heatmap Reveal 思路分别用于触点波纹、逐日格与周分布揭示。月份片过渡为真实的小时刻度，可拖动表盘查看。
- [React Bits](https://reactbits.dev/c/components) 的 Blur Text、CountUp、Card Swap、Glare Hover、Folder 和 Fold Send 用于数字、文件夹、光泽与收藏过程。总工时正向首次入场采用一次落印与短促位移，其他章节保留轻动效。
- [Uiverse](https://uiverse.io/elements) 的 zanina-yassine、doniaskima 和 Nawsome 按钮交互启发了边缘高光、重看文字与收卡动作。素材各自独立透明，组件自己的运动参数在 `public/yearbook/motion.js`，跨页衔接在 `continuity.js`。
- 本地 [Anime.js](https://github.com/juliangarnier/anime) 和字体、参考组件许可在 `public/yearbook/media` 下。配乐在开启动作后淡入，支持循环、静音与切后台暂停。开启系统减少动态效果时保留数据与交互。
- 纪念卡以白名单重新绘制，只用年份、主题、祝愿和独立插图。卡片不读取界面截图，不带姓名、工时、金额、项目和工作原文。

## 验收

在已有平台开发环境中构建共享包和数据库包后，运行以下检查。数据库验收请使用隔离实例。

```sh
pnpm --filter @workbench/web lint
pnpm --filter @workbench/web test
pnpm --filter @workbench/web build
pnpm --filter @workbench/server typecheck
pnpm exec playwright test -c playwright.accounts.config.ts
pnpm --filter @workbench/server exec vitest run src/work/lifecycle.integration.test.ts src/work/lifecycle.driver.test.ts --testTimeout=55000
```

用两个不同成员分别打开同一年度，再用负责人打开。核对称呼、页数、日期、金额权限、退出与重进、切换账号、减少动态效果、静音和导出的卡片。正式入口不包含匿名审阅样例、固定姓名、固定年数或演示选择器。
