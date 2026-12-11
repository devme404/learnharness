# Dtudy 前端外观与交互架构重写计划（2026-12-11）

状态：设计决策已定稿，待确认启动 P0

## 结论先行

**当前前端问题的根源不是单纯的配色不好看，而是缺乏统一的设计语言，且信息架构在 fork 扩展后出现严重割裂。**

上游 LearnHarness 原本拥有一套鲜明且克制的视觉语言：等宽字体做界面 chrome、CMU Serif 做标题、单色、深色优先。fork 在 2026-12-08 提交 `f1b9e7fd`（"Editorial Instrument / Nordic Obsidian"）中又叠加了一层 shadcn 后台风格：Inter 字体、小号全大写标签、彩色徽章、卡片套卡片、大阴影；同时新增的 Today、Courses、Drills、Code 四个工作区与侧边栏各自独立拼装，导致**两种截然不同的审美在同一屏内相互冲突**，且任何一种都没有彻底贯彻。

**最终确定的改进策略（全量重写表现层）：**

1. **表现层整体重写，逻辑层保留**：重建三层设计令牌、字体排版体系、基础组件库、单一上下文侧栏外壳，以及全部工作区和会话页面（含 `chat.tsx`、`sidebar.tsx`、`question-dock.tsx` 等上游核心界面）；API、状态机、Agent 运行时与插件逻辑契约全部保留。
2. **先定原型与卫生，再铺代码**：P0 阶段在仓库内新建仅开发环境可访问的 `/dev/preview` 路由，用真实 Tailwind v4 + 新设计令牌渲染 Today、Courses、会话页（支持浅色/深色一键切换），同时隔离污染 `data/` 的测试并清理测试夹具数据。
3. **用工程机制防止风格再次腐化**：引入静态 token 检查脚本、组件展示画廊以及基于 Puppeteer + Chromium 的逐页 × 逐主题截图回归基线。

---

## 一、已锁定的 10 项核心设计决策（Decision Log）

| 编号 | 决策维度 | 最终决定 |
|---|---|---|
| 1 | **视觉方向** | **A. 安静的学术工作台（Quiet Academic Workbench）**：参考 Linear / Readwise Reader / Things 3，克制、低干扰、高可读 |
| 2 | **默认主题与色温** | **浅色优先**：新默认浅色主题为「温润纸感中性色」（`#FAFAF8` 极浅暖白底 + 细暖灰线 + 深炭黑墨水 + 沉静石板靛蓝点缀），配套「温润炭黑深色」作为对等第二套；保留全部 11 个预设主题与 JSON 导入/导出契约 |
| 3 | **导航外壳** | **单一上下文侧栏**：约 `240px` 宽，可折叠为 `56px` 图标栏；顶部为 5 个工作区入口，中部随当前路由切换上下文内容，替代原有的 344px 双栏结构 |
| 4 | **标题与字体** | **彻底移除 CMU Serif Bold**：所有页面与会话标题改用界面无衬线字体 `600` 字重；`JetBrains Mono` 严格仅限代码块、路径、命令与快捷键 |
| 5 | **界面语言与中文支持** | **保持英文界面，补齐系统 CJK 字体栈**：在 UI 与阅读字体栈中补充 `PingFang SC` / `Hiragino Sans GB` / `Noto Sans SC` / `Microsoft YaHei`，保证中英混排基线与字重统一 |
| 6 | **重写范围** | **全量重写全部表现层**：允许对 `chat.tsx`、`sidebar.tsx`、`question-dock.tsx` 等上游核心文件做结构性重写，不为了未来合并上游束手束脚；逻辑层与后端契约保留 |
| 7 | **会话消息排版** | **轻柔右对齐气泡**：用户回答/提问靠右、浅暖灰底、最大宽度约 `75%`（去掉左竖线和全大写 `YOU` 标签）；导师教学内容全宽左对齐无边框如讲义正文 |
| 8 | **数据卫生** | **纳入本次计划**：排查并隔离直接写入仓库 `data/` 的测试（已定位 `tests/subscription-background.test.ts` 等），清理本地 `data/chats` 中混入的约 270 条测试夹具会话 |
| 9 | **P0 验收形式** | **仓库内 `/dev/preview` 路由**：仅在开发环境启用，用真实 Tailwind v4 + 新令牌渲染 Today、Courses、会话页高保真原型并支持 Warm Paper Light / Warm Charcoal Dark 一键切换 |
| 10 | **视觉防腐机制** | 静态 token 检查脚本（接入 lint）+ 组件画廊 + Puppeteer/Chromium 逐页 × 逐主题截图回归基线 |

---

## 二、现状诊断（基于代码统计与 1440×900 实拍观察）

以下结论基于对代码库的静态审计，以及本地 `next dev` + 无头 Chromium 在 `1440×900` 分辨率下对 Ivory 浅色与 Default 深色两套主题全部核心页面（Today、Courses、Drills、Code、Graph、Settings、Command Palette、Chat）的实拍检查。

### 2.1 字体混用与中文策略缺失

| 角色 | 当前字体 | 实测问题 |
|---|---|---|
| 页面/会话标题 | CMU Serif **Bold**（仅打包 `700` 单字重） | LaTeX 教科书字体，粗而窄，放在现代桌面 UI 标题上显得笨重且年代感强；无其他字重，且无中文字形 |
| 界面文字 | Inter（fork 新增） | 与上游等宽界面风格直接冲突 |
| 元数据 | JetBrains Mono（`.tsx` 中出现 **210 次** `font-mono`） | 日期、计数、slug 全用等宽字体，造成满屏"终端噪音"；Today 页里程碑日期甚至被挤成 `2026-` / `12-09` 两行 |
| 阅读正文 | Source Sans 3（标题字重 **900**） | `900` 字重的 Black 体过于沉重，视觉压迫感强 |

此外，全局未指定中文 fallback 字体栈。课程标题（如"第 1 讲 · 放大器的基本概念…"）会落到系统随机默认字体上，与 CMU Serif、Inter 混排时基线与字重均不对齐。

### 2.2 字号阶梯失效与全大写噪音

- `app/globals.css` 声明了一套模块化字号阶梯，但组件中大量硬编码绕过：`text-[11px]` **117 处**、`text-[10px]` **24 处**、`text-[10.5px]` **6 处**。
- 全大写标签泛滥：`uppercase` **133 处**，`tracking-wide/wider/widest` **136 处**。`SESSIONS`、`COGNITIVE INBOX`、`MILESTONE HORIZON (1)`、`ACTIVE TERMS`、`PROBE ASSESSMENT` 等小号全大写标签充斥屏幕，呈现出强烈的 SaaS 管理后台噪音，层级只能靠弱色和拉大字距硬撑。

### 2.3 颜色、层次与装饰过载

- **卡片套卡片**：Today 右栏出现 `COGNITIVE INBOX` → `Upcoming Milestones` 外卡 → `Final term` 内卡的三层嵌套，叠加多层边框与阴影。
- **圆角与阴影失控**：5 级圆角（`rounded-sm/md/lg/xl/2xl` 共 **595 处**）混用；阴影 **100 处**，页内静态卡片甚至使用 `shadow-xl` / `shadow-lg`。
- **透明度替代色阶**：`text-muted-foreground/70`（51 处）、`/60`（20 处）、`/80`、`/40`、`/75`、`/50`、`/55`；`bg-background/80`（30 处）、`/60`、`/70`、`/50`、`/40` 等大量临时透明度调色，说明缺乏系统性的表面/墨水色阶。
- **徽章泛滥与语义矛盾**：几乎每行内容都挂着 `ACTIVE`、`OUTLINE`、`EXAM`、`ON TRACK` 等实心/描边胶囊，Courses 一屏内多达十几个徽章，视觉焦点严重分散；且出现矛盾状态展示（同一里程碑卡片上同时显示 `2d overdue` 与绿色 `ON TRACK`）。
- **原始 ID 裸露**：Today 页直接向用户展示内部 slug（如 `fundamentals_of_analog_circuits`）。

### 2.4 布局与信息架构缺陷

- **双层导航常驻浪费空间**：`56px` 图标栏（`AppRail`）+ `288px` 会话侧栏（`Sidebar`）合计 **344px**，占 `1440px` 视口宽度的 **24%**；在 Courses、Drills、Code 页面中，会话列表与当前任务毫无关系却始终占据空间。
- **侧栏内部重复**：顶部 `TEACH / PRACTICE / EXPLORE` 三个新建按钮正下方紧跟着 `TEACH / PRACTICE / SIDECAR / ALL` 四个过滤 Tab。
- **Today 页 CTA 重复**：`Add a provider key` ×2、`Negotiate Schedule` ×2、`Quick Ask` ×2 在首屏顶部约 `200px` 高度内同时出现两次。
- **列宽与对齐无规律**：Today 为 `max-w-6xl`，Drills 为居中约 `620px`，Code 为双栏；会话页的 transcript 铺满可用宽度，而底部输入框（composer）却居中限制在约 `700px`，导致正文与输入区左右错位。
- **跨页结构不一致**：Graph 页没有 TopBar 标题而其余工作区均有；全应用空状态存在至少 4 种彼此不同的版式（衬线标题/无衬线标题/圆形图标/无图标）。

### 2.5 组件体系薄弱与巨型文件耦合

- `components/ui/` 目前仅有 10 个基础原语（`button`、`button-group`、`collapsible`、`glyph-mark`、`hint`、`input`、`separator`、`status-badge`、`textarea`、`tooltip`），**缺少** `Card`、`Badge`、`Tabs`、`SegmentedControl`、`Sheet`、`Dialog`、`Select`、`EmptyState`、`PageHeader`、`ListRow`、`SettingRow` 等高频组件，导致各页面各自手写。
- 5 个 harness 抽屉（`curriculum-manager-drawer.tsx` 1032 行、`reading-summary-drawer.tsx` 570 行、`local-projects-drawer.tsx` 527 行、`schedule-negotiate-drawer.tsx` 469 行、`maintenance-panel-drawer.tsx`）各自实现外壳与弹层逻辑。
- `.editorial-card`（12 处）/ `.editorial-panel`（16 处）/ `.editorial-pill`（5 处）/ `.editorial-hero`（2 处）全局 CSS 类与 Tailwind utility 并行，形成两套写法。
- 巨型文件将数据获取、状态机与视图渲染混在一起：`chat.tsx`（3533 行）、`graph-view.tsx`（1961 行）、`courses-workspace.tsx`（1514 行）、`question-dock.tsx`（1212 行）、`sidebar.tsx`（1202 行）、`today-queue-home.tsx`（963 行）。修改任何外观都需要穿过大量业务逻辑，是风格长期难以统一的结构性原因。

### 2.6 细节缺陷与数据卫生问题

- **Settings 焦点框泄漏**：打开 Settings 对话框时，由于默认焦点管理落在了标题元素上，`"Settings"` 标题周围会出现明显焦点外框。
- **Settings 行高与字号混乱**：同一面板内 `ChatGPT` 为 16px 无衬线、`Deepgram` 为 12px、`not set` 为等宽字体，缺乏行组件规范。
- **用户消息辨识度弱**：会话页的用户消息采用"左竖线 + 浅灰底"引用块样式，与导师回复的视觉区分不够自然。
- **测试夹具污染仓库 `data/`**：`data/chats` 中混入了约 **270 个**测试夹具会话（如 `Fixture mixed queue`、`Probe handoff with background off`、`steer: idle`），直接导致本地启动应用时侧栏观感极差。已定位到未完全隔离 `LH_DATA_DIR` 的测试入口之一为 `tests/subscription-background.test.ts`。

---

## 三、设计方向对比与选型

| 维度 | **A. 安静的学术工作台（已选定）** | B. 回归"仪器/终端" | C. 温暖笔记本 |
|---|---|---|---|
| **参考气质** | Linear、Readwise Reader、Things 3 | 上游 LearnHarness 原版、Warp | Notion、Craft、Obsidian 默认主题 |
| **字体策略** | 单一无衬线 + 系统 CJK 配对；衬线仅保留为阅读正文的设置可选项 | 等宽做界面，衬线做标题 | 圆润无衬线，较大字号 |
| **色彩层级** | 低饱和中性色 + 1 个沉静强调色，靠细线与微弱底色差分层，不用阴影 | 单色，几乎零彩色 | 暖色纸张底，柔和彩色标签 |
| **信息密度** | 中等（既适合日程/课程表格，又不压抑阅读） | 高 | 低 |
| **选型结论** | **采用**：长时间学习不累眼；中英混排最稳；最适合承担多课程、日程、复习、代码答辩与长文阅读的综合工作台 | 放弃：等宽美学无法承载中文课程名与高频仪表列表 | 放弃：列表效率低，整体易显幼稚 |

---

## 四、设计系统 v2 详细规格

### 4.1 三层色彩令牌与插件兼容层

在 `src/core/themes.ts` 与 `app/globals.css` 建立清晰的三层令牌架构：

```text
Layer 1: 主题 12 原色 (ThemeFile JSON 契约保持不变)
   ↓  通过 OKLCH / color-mix(in oklab, ...) 自动推导
Layer 2: 语义令牌 (页面与 UI 组件唯一消费的接口)
   - 表面: --surface-canvas, --surface-subtle, --surface-elevated, --surface-hover, --surface-active
   - 墨水: --ink-primary, --ink-secondary, --ink-tertiary, --ink-on-accent
   - 边框: --border-subtle, --border-default, --border-strong
   - 强调: --accent-solid, --accent-subtle, --accent-border, --accent-fg
   - 状态: success / warning / danger / info × { fg, subtle, border }
   ↓  映射导出
Layer 3: 兼容层 (保障 core-plugins/* 与 Pele/Streamdown 零破坏)
   - --background, --foreground, --card, --popover, --muted, --muted-foreground
   - --border, --input, --accent, --ring, --lh-accent, --font-ui, --font-mono, --pele-*
```

- **禁止**在业务组件中写 `text-muted-foreground/70` 或 `bg-background/80` 等临时透明度来拼凑色阶；透明度仅允许用于弹窗 Backdrop 遮罩或拖拽悬浮反馈。
- **保留** 11 个内置预设主题与 JSON 导入/导出格式（`docs/themes.md` 契约完全不变）。

### 4.2 新默认双主题色板基准

以下色值作为 P0 `/dev/preview` 实测微调的基准规范：

- **Warm Paper（新默认浅色主题，取代旧 Default 作为默认启动主题）**：
  - `background`: `#FAFAF8`（极浅暖白纸底）
  - `surface`: `#F4F3EF`（侧栏与次级表面；高架卡片使用 `#FFFFFF` 配 `#E6E4DD` 细线）
  - `border`: `#E5E3DC`
  - `text`: `#1C1B18`（温润深炭黑墨水）
  - `textMuted`: `#6B685F`
  - `accent`: `#3B5B8C`（沉静石板靛蓝）
  - `success`: `#2E7D5B` / `warning`: `#B8731E` / `error`: `#C4454D`
- **Warm Charcoal（对等深色主题，更新默认深色外观）**：
  - `background`: `#141413`（温润炭黑，替代冷蓝黑 `#0b0d12`）
  - `surface`: `#1C1B19`
  - `border`: `#2C2A27`
  - `text`: `#ECEAE4`
  - `textMuted`: `#9A968C`
  - `accent`: `#7D9CE0`（暗底高可读石板靛蓝）
  - `success`: `#4BB584` / `warning`: `#E09F42` / `error`: `#E56B73`

### 4.3 必须同步维护的主题契约文件

修改默认主题与预设色板时，以下文件及单测必须同步更新以保持一致性校验通过：
- `src/core/themes.ts`（`DEFAULT_THEME_ID`、`BUILTIN_THEMES`、`themeVars`）
- `app/globals.css`（`:root` 默认变量必须与 `themeVars(DEFAULT_THEME)` 完全一致）
- `electron/appearance-chrome.cjs`（`PRESET_APPEARANCE` 必须与 `BUILTIN_THEMES` 保持同步，确保 Electron 原生窗口首帧底色与标题栏图标对比度正确）
- `tests/themes.test.ts` 与 `tests/appearance-chrome.test.ts`
- `docs/themes.md`

### 4.4 字体与排版规则

在 `app/layout.tsx` 与 `app/globals.css` 重建排版系统：

| 角色 | 字体栈与规则 |
|---|---|
| **UI 界面** | `Inter, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif` |
| **数字与日期** | 与 UI 字体一致，启用 `tabular-nums`（**全面禁止使用 `font-mono` 显示日期、时长、分数、数量**） |
| **代码与命令** | `JetBrains Mono, ui-monospace, SFMono-Regular, monospace`（严格仅限代码块、行内代码、路径、CLI 命令、快捷键） |
| **页面与会话标题** | 使用 UI 字体 `600` 字重，**彻底移除 `lh-cmu`（CMU Serif Bold）字体文件及 `.font-title { font-weight: 900 }` 规则** |
| **阅读正文** | 默认 `Source Sans 3` + 同套 CJK 字体栈（`16px` 字号，`1.65` 行高，正文内标题字重降为 `650` / `700`）；保留 Appearance 设置中的阅读字号、列宽与可选衬线切换 |

- **字号阶梯**：`12px / 13px / 14px / 16px / 20px / 24px / 30px`；禁止在组件中使用 `text-[10px]` / `text-[11px]` 等任意像素值。
- **字重约束**：UI 界面仅用 `400`（正文）/ `500`（标签与次级操作）/ `600`（标题与强调）。
- **去噪清理**：全面删除 `.editorial-card`、`.editorial-panel`、`.editorial-pill`、`.editorial-hero` 全局类；全大写（`uppercase`）严格限制在侧栏/设置一级分组小标题（`11.5px`，微弱字距），其余状态、按钮、Tab 一律采用正常大小写。

### 4.5 形状、层次、状态与动效

- **圆角 3 级**：`6px`（按钮、输入框、列表高亮项）/ `10px`（卡片、气泡、弹层）/ `14px`（模态框、命令面板）。
- **海拔 3 级**：页内元素**零阴影**，完全依靠 `1px` 细线（`--border-subtle`）与表面层级差建立层次；Popover/下拉菜单使用轻阴影；Dialog/CommandPalette 使用中阴影 + 柔化遮罩。
- **防嵌套铁律**：页面内容区最多 **1 层**卡片容器，禁止在有边框卡片内部再套带边框卡片。
- **状态表达降噪**：常规状态（Active、Outline、On Track、Ready）统一改为 **`6px` 小圆点 + 低对比度文字**；实心或半透明状态胶囊仅保留给需要立即注意的异常（Overdue、Error、高危警示）。
- **动效与图标**：统一 `120ms` 微交互 / `200ms` 面板过渡曲线，严格遵守 `prefers-reduced-motion`；图标统一采用 `lucide-react`，常规 `16px`，`strokeWidth={1.6}`。

### 4.6 防腐机制

1. **静态风格检查脚本（`scripts/check-ui-tokens.mjs`，接入 `npm run lint`）**：自动扫描 `app/` 与 `components/`（白名单排除特定可视化/底层渲染文件），拦截 `text-[Npx]`、硬编码 `#hex` 色值、`shadow-lg/xl/2xl` 页内滥用、残留 `editorial-*` 类名以及白名单外的新增 `font-mono` / `uppercase`。
2. **组件展示画廊**：P1 完成后，将 `/dev/preview` 升级或映射到实时组件画廊（或与 `plugins/ui-showcase` 协同），集中检视所有原语在浅色/深色主题下的状态。
3. **截图回归基线（`scripts/ui-snapshots.mjs`）**：基于仓库已有 `puppeteer-core` + 系统 Chromium，一键抓取全核心路由 × `{Warm Paper Light, Warm Charcoal Dark, Catppuccin Mocha}` 的 1440×900 截图，每个阶段结束时用于验收对比。

---

## 五、信息架构与应用外壳重构

### 5.1 单一上下文侧栏（替代 344px 双栏）

```mermaid
flowchart LR
  subgraph Old["旧架构：双栏常驻 344px（占 24% 宽度）"]
    R["AppRail 56px<br/>(5 个工作区图标)"] --- S["Sidebar 288px<br/>(所有页面强制显示会话列表)"]
  end
  subgraph New["新架构：单一上下文侧栏 240px / 折叠 56px"]
    Top["顶部：品牌标识 + 折叠按钮（保留 Electron 红绿灯物理避让）"]
    Nav["主导航：Today / Courses / Graph / Drills / Code + New Session"]
    Ctx["上下文区（随路由变化）：<br/>• Today & Chat → 搜索 + 最近会话<br/>• Courses → 课程列表 & 学期切换<br/>• Code → 已连接仓库<br/>• Graph & Drills → 极简留白/自动收起"]
    Foot["底部工具区：Command Palette ⌘K · 后台任务指示 · Settings"]
    Top --> Nav --> Ctx --> Foot
  end
```

合并 `components/workspace/app-rail.tsx` 与 `components/sidebar.tsx` 为统一的 `AppSidebar`：
- **展开态 `240px` / 折叠态 `56px`**，窄窗口自动折叠并在放宽时恢复（延续原有响应式行为）。
- **保留 Electron 桌面集成**：继续保留 `.lh-lights-gutter`、`--lh-zoom` 物理常量缩放换算以及 `window.lh.expandWindow` IPC 调用。
- **消除侧栏内部重复**：将原来的 `TEACH` / `PRACTICE` / `EXPLORE` 三个新建按钮合并为一个清晰的 `+ New Session` 主按钮（配快捷下拉选模式），底部列表保留精简搜索框与轻量筛选（All / Teaching / Practice / Sidecar），去除大面积全大写胶囊栏。

### 5.2 统一 `PageHeader`（重构 `TopBar`）

基于 `components/top-bar.tsx` 重构为统一的 `PageHeader`：
- **保留核心机制**：固定 `56px`（`h-14`）高度、`.lh-drag` 窗口拖拽带、原生交互子元素自动 no-drag carve-out 规则、DOM 层叠顺序约定与 `drag={false}` 重命名退出机制。
- **视觉克制规则**：左侧为页面/会话标题（`20px / 600` 无衬线）+ 可选紧凑副标题/状态；右侧**最多 1 个主操作按钮** + 最多 2 个轻量辅助操作，其余次级功能收进 `⋯` 菜单。彻底杜绝同一页面出现重复 CTA。

### 5.3 三档标准内容宽度

| 宽度档位 | 宽度值 | 适用页面 |
|---|---|---|
| **Reading** | `max-w-[740px]` | 会话页（Transcript 与 Composer **严格同宽同轴对齐**）、阅读摘要抽屉 |
| **Workbench** | `max-w-[1120px]` | Today 工作台、Courses 工作台、Code 概览 |
| **Full-bleed** | `100%` | Graph 知识图谱画布、Code Defense Diff 双栏审阅 |

---

## 六、逐页重写蓝图

### 1. Today（`components/home.tsx` + `components/harness/today-queue-home.tsx`）
- **去重与瘦身**：Header 仅保留 `Negotiate Schedule`（次级按钮）；`Quick Ask` 由全局侧栏与 `⌘K` 承载，不再重复堆在 Header 和首屏；未配置模型 Key 时顶部仅保留一行克制的横幅提示，去掉重复按钮。
- **主栏（有任务态）**：
  - 顶部单张 **「Up Next」聚焦卡**（展示最高优先级学习项、课程的**可读显示名称**而非原始 slug、预估分钟数、明确的主按钮 `Start Session`）。
  - 下方为紧凑**时间线队列**，用细横线分隔队列条目，取消多层卡片套框。
- **右栏（轻分组，零嵌套框）**：
  - Daily Budget 细进度条 + `tabular-nums` 时长。
  - Energy 分段器（Recovery / Steady / Sprint，改用标准 `SegmentedControl`）。
  - Upcoming Milestones 紧凑清单，**修复语义矛盾**：过期项（如 `2d overdue`）不再错误显示绿色 `ON TRACK`，而是依据截止状态准确展示警示圆点与剩余/逾期天数。
- **首次使用空态**：重做为干净的 **3 步入驻清单**（1. Connect an AI provider → 2. Import a course syllabus → 3. Start your first session），已完成项自动勾选置灰。

### 2. Courses（`components/workspace/courses-workspace.tsx`）
- **主从结构升级**：课程与学期列表移入侧栏上下文区（并在窄屏/折叠时在 Header 提供轻量课程切换器），释放主区全部宽度。
- **单行课程概览带**：课程标题、学期范围、考试倒计时、目标留存率与整体进度细条整合为顶部一道清晰的信息带，替代原先上下堆叠的大卡片。
- **高密度紧凑章节列表**：单行高度收紧至约 `44px`（`1440×900` 一屏可浏览 **14–16 章**，相比旧版 5 章大幅提升），完整保留已有的吸顶模块分组头；每行展示 `章节序号 + 章节名称 + 状态圆点 + 概念计数`，`Materialize` 与 `Study Chapter` 操作平时轻量化或悬停显现，消除满屏按钮墙。

### 3. 会话页与核心学习交互（`components/chat.tsx`、`composer.tsx`、`question-dock.tsx`）
- **结构拆解**：将 3533 行的 `chat.tsx` 拆分为职责清晰的表现模块与 hooks：`SessionHeader`、`TranscriptStream`、`MessageTurn`、`ComposerBar`、`SessionStudioSheet` 及状态 hooks。
- **会话头部**：无衬线 `600` 会话标题（支持原地点击重命名）；学习阶段（Probing → Planning → Teaching）改用细步进指示；`Plan`、`Recall`、`Exam Mode`、`Studio` 收拢为统一风格的紧凑工具按钮组 + Tooltip。
- **对话流（严格 `max-w-[740px]` 居中）**：
  - **用户消息**：**轻柔右对齐气泡**（最大宽度 `75%`、极浅暖灰底 `--surface-subtle`、圆角 `10px`、无重边框、无左竖线、无全大写 `YOU` 标签）。
  - **导师正文**：全宽左对齐无边框如讲义正文，完整保留 KaTeX 数学公式、代码块、表格、Pele 图表、引用芯片与流式渲染能力，并切换至新色阶与字体行高。
  - **工具/探测折叠行**：精简为轻量单行结构（去全大写胶囊框）。
- **底部输入区（Composer）**：与上方 Transcript **严格对齐 `740px` 左右边界**；将多行输入域、附件按钮、听写控制、模型/推理档位选择器与发送按钮统一封装进**同一个圆角容器**内（底栏集成操作行），不再漂浮拆分成两排零散按钮；Token 与费用计费信息以极低对比度小字居中置于容器下方。
- **问题停靠栏与测验卡（`question-dock.tsx`、`answered-card.tsx`、`parsons-order-card.tsx` 等）**：保留全部键盘导览（↑/↓/1-9/←/→）与交互逻辑，重写视觉样式：统一 `10px` 圆角、选项行选中态采用强调色细边 + 极浅底色、置信度滑块改用主题强调色。

### 4. Graph（`components/workspace/graph-workspace.tsx` + `components/graph-view.tsx`）
- 保留力导向/簇图画布交互与渲染引擎；顶部控制栏重构为统一的悬浮工具条（新版 `SegmentedControl` 切换 Canvas/Table 与 Clusters/Memory/Frontier + 搜索框 + `Chains` / `Import`）。
- 空态改为居中安静引导卡片（图标 + 简明说明 + `Import Notes` / `Start a Session` 双入口）。
- 重点校对浅色主题（Warm Paper）下的节点填充、连线透明度与文字对比度，确保浅底清晰通透。

### 5. Drills（`components/workspace/drills-workspace.tsx`）与 Code（`components/workspace/code-workspace.tsx`）
- **Drills**：练习进行中自动收起侧栏进入**专注模式**（顶部极细进度线 + `tabular-nums` 计时器，居中单卡 + 底部快捷键提示），统计摘要移至本轮结束结算页；无题目空态居中展示简洁引导与预编译按钮，去掉空转统计栏。
- **Code**：无连接仓库时展示单列清晰引导（一步绑定仓库表单 + 可复制 CLI 命令卡片）；已有仓库后，左侧栏显示已绑定仓库，主区展示干净的快照时间线与全宽 Diff 审阅视图。

### 6. Settings、5 个 Harness 抽屉与对话框
- **Settings（`components/settings/*`）**：
  - 修复打开弹窗时 `<h1>Settings</h1>` 出现默认焦点外框的缺陷（焦点落在无视觉框的对话框容器或合理首交互控件上）。
  - 抽象并全量应用 `SettingRow`（左侧标题 `14px/500` + 说明 `12.5px` 次级墨水，右侧统一对齐的控件），彻底拉齐 Providers、Agent、Appearance、Local Engine 各页字号、行距与控件高度。
- **5 个 Harness 抽屉**（`curriculum-manager-drawer`、`reading-summary-drawer`、`schedule-negotiate-drawer`、`local-projects-drawer`、`maintenance-panel-drawer`）：全部迁移至统一的 `Sheet` 基础组件，统一头部、滚动主体、底部操作栏、层级栈与 `Esc` 关闭行为。

---

## 七、技术路线、组件清单与测试策略

### 7.1 保留的底座与契约
- **框架与核心依赖**：Next.js 16（App Router）/ React 19 / Tailwind CSS v4 / Radix UI / `cmdk` / `streamdown` / `motion` / KaTeX / Pele。
- **向后兼容契约**：`ThemeFile` 12 色 JSON 结构、Appearance 个性化设置字段、Plugin CSS 变量契约、`TopBar` Electron 窗口拖拽与缩放机制。

### 7.2 补齐 `components/ui/` 基础组件库
在保留并重构现有 10 个原语的基础上，新增标准化基础组件（全部基于 Radix + CVA + 语义令牌）：
- `PageHeader`（含 Electron 拖拽与红绿灯避让支持）
- `Card`（结构层面约束禁止嵌套）
- `StatusDot`、`Badge`（克制版，常规隐藏底色、异常才高亮）
- `Tabs`、`SegmentedControl`
- `Sheet`（统一右侧/居中抽屉外壳）、`Dialog`
- `Select`、`Menu`（基于 Radix DropdownMenu）
- `EmptyState`、`ListRow`、`SettingRow`
- `Kbd`、`ProgressBar`、`Stat`

### 7.3 巨型组件解耦原则
所有超过 600 行的重型工作区与对话文件，重写时必须执行**数据与视图分离**：
- 数据获取（`fetch`）、SSE 事件订阅（`useNotifyHub`）、键盘监听与状态转换收拢到独立 hook（如 `use-today-queue.ts`、`use-courses-workspace.ts`、`use-chat-session.ts`）。
- 视图层保持纯展示 Props 驱动，便于在 `/dev/preview` 与单元测试中直接渲染验收。

### 7.4 测试调整与数据卫生隔离
- **样式断言解耦**：仓内约 28 个直接断言旧 Tailwind 类名（`font-title`、`editorial-*`、`rounded-*` 等）的测试文件，同步迁移为基于 `data-testid`、ARIA 角色或结构语义的断言。
- **数据卫生修复**：彻底排查所有调用读写存储的测试（包括 `tests/subscription-background.test.ts` 等），确保全部通过临时目录注入 `LH_DATA_DIR` 运行；清理仓库 `data/chats` 中误写入的约 270 条测试夹具会话，保留真实课程数据。
- **实施前文档核对**：严格遵守 `AGENTS.md` 规范，动手修改 Next.js 字体、Layout 或路由前先查阅 `node_modules/next/dist/docs/` 中的对应版本说明。

---

## 八、分阶段实施路线图（P0–P6）

```mermaid
flowchart LR
  P0["P0 原型定稿与数据卫生<br/>/dev/preview 浅深切换 + 隔离测试<br/>1–2 天"] --> P1["P1 设计系统地基<br/>三层令牌 + 字体 + UI 库 + Lint<br/>2–3 天"]
  P1 --> P2["P2 外壳与单侧栏重构<br/>合并 Rail/Sidebar + PageHeader<br/>2 天"]
  P2 --> P3["P3 四大工作区整页重写<br/>Today / Courses / Drills / Code<br/>4–5 天"]
  P3 --> P4["P4 会话页与学习交互重写<br/>chat / composer / question-dock<br/>4–5 天"]
  P4 --> P5["P5 Graph / Settings / 抽屉<br/>悬浮条 + SettingRow + Sheet<br/>3 天"]
  P5 --> P6["P6 全量打磨与回归<br/>11 主题 QA + 插件 + 构建验收<br/>2 天"]
```

| 阶段 | 预估周期 | 核心交付 | 阶段验收标准 |
|---|---|---|---|
| **P0：原型定稿与数据卫生** | 1–2 天 | 1. 新建仅开发环境可用的 `/dev/preview` 路由，渲染 Today、Courses、会话页高保真原型（支持 Warm Paper Light / Warm Charcoal Dark 切换）<br>2. 修复污染 `data/` 的测试隔离并清理 `data/chats` 夹具 | 浏览器实看色温、字号、留白、单侧栏与右对齐气泡定稿无异议；`npm test` 不再修改仓库 `data/` |
| **P1：设计系统地基** | 2–3 天 | 落地三层令牌（`themes.ts` + `globals.css` + `appearance-chrome.cjs`）、新字体栈（去 CMU Serif + 补 CJK）、补齐 `components/ui/*` 全套原语、落地 `check-ui-tokens.mjs` 与 `ui-snapshots.mjs` | `typecheck`、`themes.test.ts`、`appearance-chrome.test.ts` 全绿；`/dev/preview` 切换为真实组件库展示画廊 |
| **P2：外壳与单侧栏重构** | 2 天 | 合并 `app-rail.tsx` 与 `sidebar.tsx` 为 240px/56px 单一上下文侧栏；重构 `PageHeader`；同步 `CommandPalette` 视觉 | 折叠/展开、窄窗自动折叠、`⌘K` / `⌘,` 正常；Electron 拖拽与红绿灯避让无退化 |
| **P3：四大工作区整页重写** | 4–5 天 | 拆解并重写 Today、Courses、Drills、Code（修复 slug 裸露与 overdue/ON TRACK 矛盾） | 逐页 × 浅/深色截图验收通过；所有课程导入、队列调度、训练、Code Defense 读写回归通过 |
| **P4：会话页与核心交互重写** | 4–5 天 | 拆解并重写 `chat.tsx`、`composer.tsx`、`question-dock.tsx` 与答题卡；落地 `740px` 同宽对齐、右对齐气泡与统一 Composer | 长对话流畅；KaTeX/代码块/Pele 图表/流式输出/键盘做题与听写全部正常 |
| **P5：Graph / Settings / 抽屉** | 3 天 | 重写 Graph 悬浮工具条与空态并校对浅色对比度；统一 Settings `SettingRow` 并修焦点框；5 个 Harness 抽屉迁至 `Sheet` | 所有弹窗/抽屉层级与键盘 Esc 行为一致，焦点环干净，浅色 Graph 清晰可读 |
| **P6：全量打磨与回归验收** | 2 天 | 11 套预设主题 + 自定义主题导出验收；`plugins/ui-showcase` 与 4 个核心插件回归；移除临时开发预览入口或锁定仅 dev 可见；全量 `typecheck` + `lint` + `test` + `build` | 全测试绿灯、无控制台报错、1440×900 浅/深双默认主题及第三方主题截图基线无缺陷 |

---

## 九、关键风险与缓解措施

| 风险 | 影响 | 缓解措施 |
|---|---|---|
| **插件样式契约破坏** | `core-plugins/*` 或社区插件依赖旧 shadcn/LH 变量名导致渲染异常 | 在 `globals.css` 保留完整 Layer 3 兼容变量映射；P6 使用 `plugins/ui-showcase` 与 4 个内置插件做完整视觉回归 |
| **Electron 原生壳退化** | 隐藏标题栏下的窗口拖拽失效、macOS 红绿灯与文字重叠、缩放错位 | 严格保留 `TopBar` 的 `.lh-drag` DOM 顺序规则、自动 no-drag carve-out 与 `--lh-zoom` 物理常量换算；在 Electron 桌面端实测验收 |
| **主题同步单测失败** | `themes.test.ts` 与 `appearance-chrome.test.ts` 校验预设列表、首帧样式与 Electron 启动色不一致 | 建立单次变更同步清单：`src/core/themes.ts`、`app/globals.css` `:root`、`electron/appearance-chrome.cjs` 必须同批修改并立即跑对应测试 |
| **长对话渲染性能下降** | 大面积阴影、模糊或动画导致千行级会话卡顿 | 页内全面禁用模糊（`backdrop-filter`）与重阴影；Transcript 渲染沿用既有 `data-session-surface` 与流式增量隔离机制 |
| **跨平台中文渲染差异** | macOS / Windows / Linux 系统默认中文字体度量与字重表现不同 | 字体栈同时覆盖 `PingFang SC`、`Hiragino Sans GB`、`Noto Sans SC`、`Microsoft YaHei`；在目标桌面环境实拍核对基线与换行 |

---

## 十、实施进度与记录

> 本节是执行日志：每个阶段完成后记录交付、文件、验证与落地过程中补充的决定。计划正文保留为设计契约，遇到正文未覆盖的细节时，以这里的记录为准。

### P0 — 原型定稿与数据卫生（已完成 2026-12-11）

**交付**

- 新增仅开发环境可访问的 `/dev/preview`（`app/dev/preview/page.tsx`，生产构建调用 `notFound()`）：
  - `components/dev-preview/preview-app.tsx`：全屏原型外壳，路由切换（Today / Courses / Session）与 Warm Paper ↔ Warm Charcoal 一键切换。
  - `components/dev-preview/preview-shell.tsx`：240px/56px 单一上下文侧栏原型、56px `PageHeader` 原型、状态圆点、进度条、分段控制器等原型原语。
  - `components/dev-preview/preview-today.tsx`：单张 Up Next 聚焦卡 + 细线时间线队列 + 右栏（Daily Budget / Energy 分段器 / Milestones，过期项显示红色 `2d overdue` 且不再出现绿色 ON TRACK）+ 三步入驻空态。
  - `components/dev-preview/preview-courses.tsx`：单行课程概览带 + 吸顶模块标题 + 44px 紧凑章节行（1440×900 实测 14 行）+ 悬停操作。
  - `components/dev-preview/preview-session.tsx`：740px transcript 与 composer 同轴、用户消息右对齐 75% 气泡、导师正文无边框、单一圆角 composer 容器（操作行内嵌，计费信息置底）。
  - `components/dev-preview/preview-themes.ts`：两套基准色板，P1 迁入 `src/core/themes.ts` 后删除。
- 语义令牌层（Layer 2）落地于 `app/globals.css`（`:root` 与 `.lh-theme` 双作用域，便于原型/未来画廊局部换肤）：表面 5 级、墨水 4 级、边框 3 级、强调 4 级、状态 4×3、3 级圆角与 3 级海拔，全部由 Layer 1/3 变量 `color-mix` 派生，主题 JSON 契约不变。
- 测试数据隔离（`tests/setup/isolated-data.ts` + `package.json` 的 `test` 预加载）：`--import` 在测试文件静态导入之前注入临时 `LH_DATA_DIR`/`LH_AUTH_FILE`，每个测试文件独立进程、退出即清理。定位根因：`tests/subscription-background.test.ts` 等文件在模块体内才设置 `LH_DATA_DIR`，但其静态导入（如 `src/agent/models.ts` → `config.ts`）已经在求值阶段把 `PATHS` 固定到仓库 `data/`。
- 清理本地 `data/chats` 中 285 条测试夹具会话（10 种夹具标题，均为测试产物；备份于 `/tmp/lh-data-fixtures-*.tgz`），并移除引用这些会话的 114 条 job 记录。

**验证**

- `npm run typecheck` 通过。
- 逐文件隔离验证：`tsx --import ./tests/setup/isolated-data.ts --test tests/activity-feed.test.ts tests/chat-flow.test.ts`（43 项全绿），运行前后 `data/chats` 均为 0。
- 全量 `npm test` 基线在改动前为 EXIT 0；改动后的全量回归在 P6 统一执行。
- `/dev/preview` 以 1440×900 无头 Chromium 实拍浅色/深色、Today/Courses/Session，色温、字阶、留白、单侧栏与右对齐气泡均按规格呈现，控制台无页面错误。

**落地时补充的决定**

1. **主题 id 策略**：`default`（旧深色）被 `warm-charcoal` 取代，新增 `warm-paper` 并成为 `DEFAULT_THEME_ID`；其余 11 个预设 id/色值原样保留，共 13 个内置主题。旧记录中的 `theme: "default"` 解析到新的默认浅色主题（与「浅色优先」一致），下一次外观保存会写回 `warm-paper`。
2. **主题契约未给出的三个墨水色**（`bold`/`italic`/`code`）按同一色族推导：Warm Paper `#0E0D0B` / `#4A4740` / `#35507A`，Warm Charcoal `#FBFAF6` / `#C7C2B7` / `#9FBBEA`。
3. **语义令牌命名**：在计划正文之外补 `--accent-ink`（强调色文字）与 `--text-…` 之外的 3 级圆角/海拔令牌；`--border-subtle` 保留既有拼写以避免大规模改名。
4. **原型外壳**：由于根布局对全部路由套了 `AppShell`，`/dev/preview` 以 `fixed inset-0 z-[100]` 覆盖旧外壳，而不是重构根布局；P6 移除或锁定该入口时一并处理。

### P1 — 设计系统地基（已完成 2026-12-11）

**交付**

- **三层令牌落地**：`src/core/themes.ts` 新增 `warm-paper`（默认，浅色）与 `warm-charcoal`（深色）两个内置主题并保留其余 11 个预设置；`DEFAULT_THEME_ID = "warm-paper"`；`FACTORY_SETTINGS.appearance.theme = "warm-paper"`。`app/globals.css` 的 `:root` 等于 `themeVars(Warm Paper)`、`.dark` 等于 `themeVars(Warm Charcoal)`，层 2 语义令牌（表面/墨水/边框/强调/状态/圆角/海拔）由层 3 兼容变量 `color-mix` 派生。`electron/appearance-chrome.cjs` 的 `PRESET_APPEARANCE` 同步，并新增 `DEFAULT_APPEARANCE` 让原生首帧就是浅色默认；`themes.test.ts` 同时钉住 `:root` 与 `.dark` 两份字面量。
- **字体与排版**：删除 `public/fonts/cmunbx.ttf`（含 OFL）与 `lh-cmu` 字体面；`.font-title` 改为 UI 无衬线 `600` + `-0.011em`；移除「Session names in serif」设置项（字段保留在记录/sanitizer 中以兼容旧配置）。UI 与阅读字体栈补齐 `PingFang SC` / `Hiragino Sans GB` / `Noto Sans SC` / `Microsoft YaHei`。字号阶梯统一为 `12/13/14/16/20/24/30`，214 处 `text-[Npx]` 全部映射到阶梯；正文标题默认字重 `650`。
- **形状与层次降噪**：圆角收敛为 `rounded-control`(6) / `rounded-card`(10) / `rounded-overlay`(14)，全局替换 461 处旧阶梯；`shadow-lg/xl/2xl` 全部改为 `--shadow-popover` 令牌；删除 `.editorial-card/.editorial-panel/.editorial-pill/.editorial-hero` 及 34 处调用；`StatusBadge` 默认改为「6px 圆点 + 次级文字」，`variant="chip"` 仅保留给插件徽章公开契约与必须打断的异常态；新增 `StatusDot`/`Badge`。
- **组件库**：新增 `Card`、`Badge`/`StatusDot`/`CounterBadge`、`SegmentedControl`、`EmptyState`、`ListRow`、`Kbd`/`ProgressBar`/`Stat`、`SettingRow`、`Sheet`（基于 `HostDialog`，继承 Esc 所有权、焦点返回、滚动锁定与遮罩关闭契约）。
- **防腐机制**：`scripts/check-ui-tokens.mjs` 接入 `npm run lint` —— 硬规则拦截任意像素字号、`editorial-*`、非阶梯圆角、深阴影、硬编码 hex（画布渲染白名单除外）；软规则（`font-mono`/`uppercase`/小阴影/透明度拼凑）以 `scripts/ui-token-baseline.json` 冻结，只允许下降。`scripts/ui-snapshots.mjs` 以 puppeteer-core + 系统 Chromium 抓取核心路由 × 主题矩阵（`npm run snapshots:ui`），主题以注入 CSS 变量实现，不写用户设置。
- **组件画廊**：`/dev/preview` 新增 Gallery 页，实时渲染全部原语在浅/深默认主题下的常态与异常态。

**验证**

- `npm run typecheck` 通过；`npm run lint`（ESLint + token 检查）通过。
- `npm test` 全绿：6038 项、0 失败；运行后仓库 `data/chats` 仍为 0（隔离生效）。
- 1440×900 实拍 `/dev/preview` 的 Today/Courses/Session/Gallery × Warm Paper/Warm Charcoal，控制台无页面错误。
- `scripts/ui-snapshots.mjs` 已对 `/`、`/courses` 实际出图；P3–P6 逐阶段补齐矩阵。

**落地时补充的决定**

1. 圆角/字号/透明度等机械替换涉及 100+ 文件，均以「令牌名替换 + 全量 `tsc`/测试」验证；`rounded`（4px 默认）仅保留在插件徽章 chip 契约中。
2. `sessionNameSerif` 字段与 `headingWeight` 的取值区间（100–900）保持不变，仅把默认值改为 `650`，避免破坏既有设置记录。
3. 旧的 `default` 主题 id 永久保留为保留字（不能被导入主题占用）；`src/core/themes.ts` 的 `isBuiltinThemeId` 同时识别它，避免旧选择的语义被劫持。

### P2 — 外壳与单侧栏重构（已完成 2026-12-11）

**交付**

- **单一上下文侧栏**：删除 `components/workspace/app-rail.tsx`，把 5 个工作区入口、路由上下文与底部工具合并进 `components/sidebar.tsx` 的 `AppSidebar`（`data-testid="app-sidebar"`）。展开 `240px`（`w-60`）、折叠 `56px`（`w-14`）图标栏，宽度过渡沿用 `sidebar-motion`；窄窗口 `SIDEBAR_AUTOCLOSE` 自动折叠/恢复与 `window.lh.expandWindow` 行为未变。
  - 上下文区随路由切换：Today/Chat → 搜索 + 筛选 + 会话树（原 `SessionsSidebar` 改为 `SessionsPanel`，文件夹拖拽、右键菜单、重命名、导出、删除与键盘搜索全部保留）；Courses → 按学期分组的课程列表 + Import；Code → 已连接仓库；Graph/Drills → 极简说明，不占用列表。
  - 新建入口合并为单一 `+ New session` 主按钮 + 模式下拉（Teach/Practice/Explore），原三个全大写按钮删除。
  - 底部工具：Activity（原 rail 的弹层与交互层契约整体迁入）、Command palette（⌘K）、Settings（⌘,）。
  - 侧栏头部保留 `.lh-drag` / `.lh-lights-gutter`；折叠态保留 `.lh-rail-top-clearance` 物理避让与 `--lh-zoom` 换算。
- **PageHeader**：`components/top-bar.tsx` 重构为 `components/page-header.tsx`（`PageHeader`），高度 56px（`h-14`），标题 `20px/600` + 可选副标题，右侧最多 1 主 + 2 轻量操作；`.lh-drag`、原生交互自动 no-drag、`drag={false}` 重命名逃生口、`sidebarToggle` 原样保留。Today / Courses / Drills / Code / 插件视图 / Chain 表 / 会话页全部改用新组件。
- **CommandPalette**：换用 `rounded-overlay` + `--shadow-dialog`，去掉模糊与全大写分组标题，行高/字号对齐新阶梯。
- **测试迁移**：`file-path-drop-zone` 与 `render-chain-table` 的旧类名/DOM 位置断言改为 `AppSidebar` 与 `h-14`；`render-editorial-overhaul` 的 AppRail 用例改为 AppSidebar（导航、活动、命令面板、设置入口）。

**验证**

- `npm run typecheck`、`npm run lint` 通过。
- `npm test` 6038 项全绿（P2 首轮两处旧断言已迁移）。
- 1440×900 实拍：展开/折叠两态、Courses 上下文、Today/Drills/Code 的 PageHeader；折叠态点击标题栏「Open sidebar」可恢复（`aria-label="Open sidebar"`，宽度回到 240）。
- Electron 物理常量仅做静态核对（`.lh-lights-gutter`、`.lh-rail-top-clearance`、`--lh-zoom` 仍在原位置）；桌面端实机验收留待 P6。

### P3 — 四大工作区整页重写（已完成 2026-12-11）

**Today（`home.tsx` + `today-queue-home.tsx`）**

- Header 只保留 `Negotiate schedule`；未配置模型时页面顶部只有一行提示 + 一个 `setup-cta`，删除重复的顶部按钮与首屏按钮。
- 主栏：单张「Up next」聚焦卡（课程可读名 + 预估分钟 + 记忆强度 + `Start session`），下方为细线分隔的时间线队列（`today-queue-list`），无卡片套卡片。
- 右栏：Daily budget 细进度条（`tabular-nums`）、Energy 改用 `SegmentedControl`、Upcoming Milestones 紧凑清单；**过期里程碑显示红色 `Nd overdue`，不再同时出现绿色 On Track**（`dueState` 只按日期判定 lateness，feasibility 另用圆点）。
- 空态改为三步工作台清单（Connect provider → Import syllabus → Start session）。
- 队列接口新增 `courseTitles`（`src/server/queue-service.ts`），Today 不再显示原始 slug，也不额外请求课程目录。

**Courses（`courses-workspace.tsx`）**

- 删除页面内 300px 课程栏：课程/学期列表进入侧栏上下文；`PageHeader` 增加紧凑课程切换器（`courses-course-switcher`，每个课程仍有 `workspace-course-<id>` 选项），窄屏/折叠侧栏仍可切换。
- 顶部单行课程概览带：标题、Active 圆点、学期与起止日期、最近里程碑倒计时、材料化进度与目标留存率。
- Milestone Horizon 改为单行紧凑卡（标题/课程/类型/读数/准确 lateness），修复 `2d overdue` 与 On Track 并存；无卡片嵌套。
- 章节行降到 44px：序号 + 标题 + 状态圆点 + 概念数 + 目标日期；Materialize/Study 悬停显现；吸顶模块标题改为无边框分组带。1440×900 实测 14 行可见（原 5 行）。
- 章节状态文案（Ready / Outline / L1 · Materialized / L0 · Skeleton）与全部 data-testid 保留。

**Drills（`drills-workspace.tsx`）**

- 进行中自动进入专注模式：新增 `useSidebarAutoCollapse`（临时折叠、不改持久偏好、离开即恢复）。
- 顶部统计卡改为一条细进度线 + 进度/计时（`tabular-nums`）；准确率/最佳连击/中位延迟只在结算页展示。
- 空态改用 `EmptyState`（保留 `drills-empty` 与预编译按钮）；结算页标题去全大写与等宽。

**Code（`code-workspace.tsx`）**

- 无仓库时改为单列居中的绑定引导（一步表单 + CLI 卡片），隐藏空的仓库列表与快照时间线；表单在无仓库时始终展开，隐藏无效的 Cancel/顶部切换。
- 有仓库时保留 320px 仓库列表 + 快照时间线/全宽 Diff；标题与分组去除全大写，计数改 `tabular-nums`。

**验证**

- `npm run typecheck`、`npm run lint`、`npm test`（6038 项，0 失败）全绿。
- 1440×900 实拍浅/深两套默认主题：Today 空态、Courses（真实中文课程数据，14 行）、Drills 空态、Code 绑定引导；无控制台页面错误。
- 迁移了两处旧断言：课程长列表改为切换器断言、Drills 空态 testid 由 `EmptyState` 承载。

### P4 — 会话页与核心学习交互重写（已完成 2026-12-11）

**交付**

- **用户消息**：`chat.tsx` 中的「文档行」（左竖线 + 全大写 YOU + 全宽底带）改为**轻柔右对齐气泡**：`max-w-[75%]`、`rounded-card`、`bg-surface-subtle`、无边框/无标签；学习者文本仍走纯文本路径（不套 LaTeX）。该回合抽为 `components/session/user-turn.tsx`（首个从 chat.tsx 拆出的表现模块）。
- **会话头部**：标题 30px → `20px / 600`；Probing/Planning/Teaching 由单枚全大写 chip 改为 `PhaseStepper`（细线连接、当前阶段主墨色）；Plan/Recall/Exam/Studio/Code Diff 统一为安静 ghost 工具按钮（无胶囊、无全大写、共享 active 态）。
- **同轴 740px**：`.lh-transcript-column` 改为 `min(var(--lh-transcript-max, 46.25rem), 46.25rem)`，`COLUMN` 与 `DOCK` 同为 `max-w-[46.25rem] px-4`，transcript 与 composer 左右边界严格对齐；Appearance 的宽度设置仍可收窄，但不能突破阅读测度。
- **Composer**：stats/dictate/model 行从容器外移入同一个圆角容器（`border-t` 分隔的底栏操作行），shell 改为 `rounded-card` + `border-subtle`、去掉页面阴影；模型/思考触发器改为安静文字按钮；计费与上下文以低对比度小字留在容器底行。
- **问题停靠栏**：选项行统一 `rounded-card`，选中态改为强调色细边 + `accent-subtle` 底、键盘行走用同色 ring；选项标记选中时使用 `accent-solid` 实心；置信度滑块与轨道改用主题强调色（移除与主题脱节的红→绿固定六档）；“你的回答/思考”标签去除全大写。
- **阶段接缝**：保留点线分隔（旧契约），标签去胶囊化。

**验证**

- `npm run typecheck`、`npm run lint`、`npm test`（6038 项，0 失败）全绿。
- 1440×900 实拍：会话页空态与 Warm Paper 注入下的页头、740px 轴、一体化 composer、安静工具组；`getComputedStyle` 核对标题/正文/统计行为 Inter + CJK 栈。
- 迁移旧断言：模型触发器 token（`text-ink-primary`）、stats 触发器圆角、transcript 宽度 CSS 契约、PhaseChip 去大写。

**未完成/后续**

- `chat.tsx` 仍约 3300 行；本轮拆出了用户回合与阶段步进器，`SessionHeader`/`TranscriptStream`/`ComposerBar` 的进一步拆分留待后续迭代（行为与契约已由现有测试覆盖）。
- 长对话性能回归（P6）尚未跑真机大数据集。

### P5 — Graph / Settings / 抽屉（已完成 2026-12-11）

**交付**

- **Graph**：悬浮工具条改用 `SegmentedControl`（Canvas/Table、Clusters/Memory/Frontier），去除边框容器、`backdrop-blur` 与 `shadow-lg`；搜索、Chains、Import 外壳统一为 `surface-elevated` + 细线；图例改用语义状态色（`success/accent/warning/danger/ink-tertiary`），浅色主题下不再使用旧冷色调 hex。空态在 GraphView 内新增 `Import notes` / `Start a session` 双入口（保留原有文案与图标），删除了未触发的重复覆盖卡。
- **Settings**：修复打开弹窗时标题 `Settings` 出现焦点外框（标题保留 `tabIndex=-1` 作为无障碍焦点落点，但内联 `outline: none`）；框架改为 `rounded-overlay` + `--shadow-dialog` + `surface-canvas`，头部 56px。`SettingsRow` 统一为「14px/500 主墨 + 13px 次级说明」并加行分隔线；Providers/Claude Code/Theme/Prompt 的标签同步到同一字阶；本地引擎、订阅与键位的控件行保持一致高度。
- **抽屉**：新增 `components/ui/sheet.tsx`（基于 `HostDialog`，继承 Esc 所有权、焦点返回、背景 inert 与滚动锁定），`schedule-negotiate-drawer` 已迁移：去除手写 portal/backdrop/Esc 监听，标题与关闭由 Sheet 提供（保留 `schedule-negotiate-drawer`、`negotiate-close-btn`、`negotiate-input` 等 testid）。
- 其余四个 harness 抽屉（curriculum-manager / reading-summary / local-projects / maintenance）统一了外壳视觉（`surface-canvas`、`border-subtle`、`--shadow-dialog`、去模糊遮罩、16/600 标题），Esc/遮罩逻辑暂留原实现。
- 插件问题卡（`plugin-question-dock`）的 thinking 框同步为新的选项/输入令牌（`rounded-card`、`border-subtle`、`surface-canvas`、强调色焦点边、去全大写）。

**验证**

- `npm run typecheck`、`npm run lint`、`npm test`（6038 项，0 失败）全绿。
- 1440×900 实拍 Graph（空态 + 悬浮工具条）与 Settings（Providers 页、无标题焦点环）；浅色下工具条/图例对比度正常。
- 迁移的旧断言：graph 工具条 testid 仍由 `SegmentedControl` 输出；插件 thinking 框的类名断言更新到新令牌；Settings 标签/触发器字体契约更新。

**未完成/后续**

- 另外四个抽屉的 `HostDialog` 迁移被 SSR 测试契约挡住：这些组件用 `renderToStaticMarkup` 断言打开态标记，而 `HostDialog` 在 SSR 无 portal 时返回 null。迁移需要先把对应测试改成带 `InteractionLayersProvider` 的挂载式断言（并补 `getComputedStyle`/`MutationObserver` shim）。本轮完成了视觉与交互外壳统一，迁移清单保留在 P6 收尾项。

### P6 — 全量打磨与回归验收（已完成 2026-12-11）

**验证矩阵**

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm run lint`（ESLint + `check-ui-tokens.mjs`） | 通过；软规则基线 104 文件 |
| `npm test` | **6038 项 / 0 失败**（P0 基线同为 EXIT 0；`data/chats` 运行前后均为 0） |
| `npm run build` | 成功（13 个路由 + `/dev/preview`） |
| 生产构建 `/dev/preview` | **404**（`next start` 实测；开发态 200） |
| 截图基线 | `scripts/ui-snapshots.mjs` 6 路由 × {Warm Paper, Warm Charcoal, Catppuccin Mocha} = 18 张 1440×900，无控制台/页面错误 |
| 主题契约 | `themes.test.ts` 钉住 `:root`/`.dark` 与 13 个预设；JSON 导入/导出、覆盖色、自定义主题删除回退均有测试 |
| 对比度 | 新默认：Warm Paper 正文 16.5:1 / 次级 5.3:1 / 强调 6.6:1；Warm Charcoal 15.3 / 6.3 / 6.8。其余 11 个预设保持原色（部分旧预设次级墨水低于 4.5:1，属既有主题保真，不改色板） |
| 插件 | 插件 API、徽章契约（`variant="chip"` 保留 15% oklab）、问题卡/树/Markdown/Worker 结果等测试全绿；`npm run build` 同时构建 4 个核心插件 |

**交付收尾**

- `/dev/preview` 保持仅开发可见（生产 404），内部升级为「原型 + 组件画廊」；`scripts/ui-snapshots.mjs` 与 token 检查脚本已接入文档。
- 文档同步：`docs/themes.md`（13 预设、默认 Warm Paper、`default` 保留字）、`docs/development.md`（测试隔离、预览、快照与 token 检查）。
- 计划文档新增 P0–P6 实施记录与决策补充。

**遗留项（非阻塞，建议后续迭代）**

1. `curriculum-manager` / `reading-summary` / `local-projects` / `maintenance` 四个抽屉仍用自带 portal/遮罩/Esc（视觉已统一）；迁移到 `Sheet` 需先把其 `renderToStaticMarkup` 打开态断言改成带 providers 的挂载式测试。
2. `chat.tsx` 仍偏大（本轮拆出 `UserTurn` 与 `PhaseStepper`）；继续拆 `SessionHeader`/`TranscriptStream`/`ComposerBar` 属结构优化，不改变已验收行为。
3. Electron 桌面端实机验收（拖拽带、红绿灯避让、`--lh-zoom`）只做了静态契约核对；需在目标桌面环境跑一次。
4. 千行级长对话的性能回归未跑真实大数据集；本轮未引入模糊/重阴影，风险已按计划降低。
