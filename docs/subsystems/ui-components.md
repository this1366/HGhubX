# UI 组件统一规范

所有用户可见的界面都先复用仓库已有组件。页面负责业务状态和内容组合，公共组件负责主题、尺寸、交互与无障碍语义。下表不是组件白名单；未列出的控件也须先在 `src/shared/ui/` 或对应子系统查找同类，再决定是否扩展，不在业务页面复制另一套。

## 按用途选组件

| 用途 | 首选实现与边界 |
| --- | --- |
| 操作按钮、图标按钮 | [`Button`](../../src/shared/ui/ios/controls.tsx)；用 `variant` 表示主操作、次操作、轻量操作或危险操作。图标复用 [`icons.tsx`](../../src/shared/ui/icons.tsx)，纯图标操作必须有可访问名称。 |
| 输入、表单与搜索 | [`Input`、`TextArea`、`Form`](../../src/shared/ui/ios/controls.tsx)；本地列表筛选复用 [`LocalSearchInput`](../../src/shared/ui/LocalSearchInput.tsx)，远程搜索沿用业务搜索入口。原生 `type=file` 可在组件内部保留给系统文件选择器。 |
| 选择、开关与筛选 | 单选字段用 [`SourceSelect`](../../src/shared/ui/SourceSelect.tsx)，桌面用锚定列表，手机默认用底部 `Sheet`。少量并列切换用 [`SegmentedControl`](../../src/shared/ui/ios/controls.tsx)，布尔设置用 [`Toggle`](../../src/shared/ui/ui.tsx)，视频排序复用 [`VideoSortMenu`](../../src/shared/ui/VideoSortMenu.tsx)。动作菜单与表单单选的语义不同；不新增原生 `<select>` 或自制单选弹层。 |
| 对话框、确认、抽屉与引导 | [`Modal`、`Sheet`、`GuideFrame`](../../src/shared/ui/ios/overlays.tsx) 承接焦点与返回栈；标题和确认复用 [`DialogHeader`、`ConfirmDialog`](../../src/shared/ui/ui.tsx)。打开时隔离底层，关闭时恢复有效焦点，`Escape` 与系统返回键优先关闭顶层，不穿透退页。 |
| 容器、卡片、封面与列表 | 普通面板用 [`Surface`](../../src/shared/ui/ios/controls.tsx)；内容卡片复用 [`MediaCard`、`RowCard`、`RankRow`](../../src/shared/ui/cards.tsx)，图片和头像复用 [`Img`、`Avatar`](../../src/shared/ui/ui.tsx)，横向列表与大网格分别复用 [`HorizontalShelf`](../../src/shared/ui/HorizontalShelf.tsx) 和 [`VirtualMediaGrid`](../../src/shared/ui/VirtualMediaGrid.tsx)。卡片长按由 `MediaCard` 统一收口：长按进入多选或菜单后，紧随的松手点击一律被消费（阻断默认与冒泡），只切换选中、不得打开详情；抑制只在长按尚未触发时随 `pointercancel` 或超阈值 `pointermove` 解除，并由下一次按下清理，保证之后的正常单击仍能打开。带多选长按的页面还须在卡片容器最外层挂一次捕获阶段兜底，覆盖多选工具条插入后卡片换位、点击落到相邻卡片的情形。 |
| 加载、空态、错误、提示与进度 | [`Loader`](../../src/shared/ui/ios/effects.tsx) 或共享骨架屏负责加载；[`Empty`、`ToastHost`](../../src/shared/ui/ui.tsx) 负责空态和反馈；线路或站点恢复复用 [`ErrorRecoveryActions`](../../src/shared/ui/ErrorRecoveryActions.tsx)。播放器缓冲及传输进度沿用各自的 [`BufferingIndicator`](../../src/features/playback/BufferingIndicator.tsx) 和 [`SourceTransferProgressCard`](../../src/shared/ui/SourceTransferProgressCard.tsx)。 |
| 其他业务组合 | 标签、导航、媒体控制等优先复用现有同类组件，例如 [`ContentTags`](../../src/shared/ui/ContentTags.tsx) 与 [`TagBlockMenu`](../../src/shared/ui/TagBlockMenu.tsx)。跨功能复用的基础行为放入 `src/shared/ui/`，不反向依赖业务页面。 |
| 设置页可拖行与大栏目 | 设置项行跨分组搬运走 [`useSettingsRowDrag`](../../src/shared/ui/hooks/useSettingsRowDrag.ts)（复用「播放设置」磁贴长按抬起/跟手换位语义）：分组外层挂 `data-settings-group`、可拖行挂 `data-settings-row-slot` 并接 `onPointerDown`；长按行空白/图标/标题抬起（避开开关、按钮、输入等交互控件），拖到任意分组区块实时落位，成为目标组即展开（折叠组不再「丢进去看不见」），落点取指针下首个行之前否则组尾，尾随 click 捕获阶段一次性抑制；门控不满足的行不渲染但保留槽位，搜索态禁用拖拽。顶层大栏目走 [`useSettingsGroupDrag`](../../src/shared/ui/hooks/useSettingsGroupDrag.ts)：长按组标题原地松手弹「重命名」，按住移动拖到别的组即重排（渲染侧按 `settingsGroupOrder` 注入 flex `order`，DOM 结构不变）；组显示名可自定义存 `settingsGroupNames`（仅改显示名，内部键/路由/搜索不变）。非默认布局时通用组显示「恢复默认布局」一键还原行落位+组顺序+组名；持久化 `hghubx_app_v1.settingsRowSlots/settingsGroupOrder/settingsGroupNames`。不在业务页另造同类拖拽引擎。 |

## 平台和评审规则

- 标准版共享语义组件和主题变量，主题与端形态差异在组件或样式层处理，不在页面硬编码颜色、复制组件外观。Android 原生主题及 WebView 降级见[平台壳](platform-shells.md)。
- TV 是独立版，复用 [`TvModal`、`TvStatus`、`TvCard`、`TvCoverImg`](../../src/tv/ui.tsx) 和[遥控器焦点管理](../../src/tv/remote.ts)；不把触屏 `Sheet` 或普通网页下拉直接搬到 TV。
- 系统文件选择、窗口壳、首启协议与专用媒体手势控件可保留必要的原生语义和平台桥接。新增或修改例外时，须在对应子系统说明原因并验证相关交互。组件内部使用原生标签承载语义，不等于业务页面可以自行复制组件；既有专用菜单不按外观批量替换。
- 评审检查已选、禁用、加载、空态与错误；桌面检查键鼠，手机检查触控和窄屏，TV 检查遥控器。主题切换不丢对比度，可见文案和无障碍名称统一用语义 i18n。来源、权限、发送条件等业务规则仍由调用方负责。
- 查找旧表单选择控件可用 `rg -n '<(select|datalist)\b' src src-tauri`；审查自定义菜单、按钮或弹层还须核对其用途和焦点行为，不能只按标签判定。
