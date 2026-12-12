---
name: bid-demo-system
description: 根据技术规范、评分标准和已确认的实施计划，搭建或调整可操作的投标演示系统，交付可重复调用的独立启动入口、可复位的数据和供录屏接手的浏览器页面。适用于系统搭建、启动交付和演示验收。
---

# 投标演示系统搭建与交付

## 把评分要求落实到业务操作

以用户本次委托确定范围。从附件提取功能和证据要求，区分评分原文、实施建议和待确认事项。仅询问故障原因时，只读检查命令、配置、监听、日志和脚本副作用，说明已证实的现象与仍缺的证据。

为每个需要演示的评分点填写一行，作为开发和验收共用的清单。

| 评分原文及出处 | 业务场景 | 页面初始状态 | 用户操作 | 可观察结果 | 需要展示的证据 |
|---|---|---|---|---|---|

## 先选界面，再确认菜单和首屏

需要新设计或重做 UI 时，先以同一业务场景和同一组字段给出多个可选择的视觉方案。用户希望看图时提供实际预览图，注明各方案在导航、信息密度、主操作位置上的区别。用户选定后沿用该方案；若随后要调整菜单或 Tab 数量，先说明拆分理由、每个入口解决的业务问题和对应功能。页签数按业务流程决定。

系统名称取自业务用途。逐项审查浏览器标题、页头、菜单、侧栏底部和页头右侧。评分编号留在对照清单；移除仅为录制添加的“演示环境”“本地演示样例数据”“演示在线服务”等装饰文案。样例数据的来源及模拟范围在交付说明中如实标明，保留项目明确要求的披露。需要证明网络请求时，由操作人在 F12 的 Network 中查看，页面里不另设模拟请求记录面板。

逐页写清“刚进入时看到什么、执行哪个动作、动作后新增什么”。查询页只显示发起查询所需的输入或合理默认项，待用户选择、点击查询后再加载结果；区分“尚未查询”和“查询无结果”。监控总览可直接展示当前指标。首次进入每个菜单实际操作一次，检查筛选条件、结果及其出现时机。

## 逐项决定哪些时间可以出现在画面里

逐页核对评分原文，覆盖筛选条件、表格列、图表横轴、详情、弹窗和状态栏。默认省略日期、时钟、“最近刷新”等时间文案，尤其是时分秒。涉及时间计算或后台存储的功能，单独判断评分是否要求把时间显示给用户。

必须显示时，先列出“页面及字段｜评分原文和出处｜必须显示的原因｜最低精度｜建议的取时方式”，与用户确认展示方案。只需日期就显示日期，只需先后关系就表达先后。保留的时间以用户录屏设备当前时间和时区为基准动态生成：当前状态取运行时刻，操作记录取实际操作时刻，模拟历史样例可按本轮启动时刻向前推算。固定同一事件的时间，使列表、详情和查询条件相符。验收时对照设备时钟，并检查重新启动后样例日期随之更新。

## 按录屏时的可用空间验收

打开约定浏览器，在实际录屏缩放下分别检查正常窗口和 F12 Network 停靠后的窗口；拖动停靠分隔线，确认布局随可用宽度和高度重新排列。对每个需录制的页面检查首屏及操作后的结果状态：导航、必要条件、主按钮、关键结果和反馈在一屏内可见，操作全程无需横向或纵向滚动整页。业务表格按下节约定分页，图表随容器缩放；不得通过裁切溢出内容或把文字缩到难以阅读来通过验收。

## 工作台新生成版本的必用组件

工作台在业务脚本之前加载固定的 `demo-ui.js` 和 `demo-ui.css`。在预览、录制和独立启动时都使用这两份文件。交付时通过下列约定接入，组件负责导航和分页行为，业务代码负责数据、行内容和主题。

- **站内导航。** 侧栏菜单使用 `<nav>` 或 `role="navigation"`。视图切换入口编写为 `<button type="button" id="open-rules" data-studio-view="rules">规则管理</button>`，面板编写为 `<section id="rules" data-studio-panel>…</section>`。将同级面板及入口放在初始 HTML，使用稳定且唯一的 ID；面板按初始显示顺序排列。组件负责切换、选中态、地址片段和直接打开嵌套页面标识。禁止为站内视图切换使用带 href 的链接，或另写切换逻辑。展开菜单的按钮使用 `aria-expanded`。需要下载或真实外部地址的链接保留链接语义。录屏前在目标浏览器悬停检查左下角。
- **多页面菜单。** 主导航直属分组使用 `<div data-studio-nav-group>`，每组直属一个 `<button type="button" aria-expanded="false" aria-controls="rules-menu">业务模块</button>` 和一个 `<div id="rules-menu" hidden>`，二级视图按钮放在这个容器里。用业务模块命名一级菜单，每个主业务页面都有二级入口。共享组件负责展开、收起和直达页面时展开所处分组。侧栏预设呈现树形，顶部预设保留顶部位置并分组。修改已有系统时继续沿用页面和二级按钮 ID。单页可省略导航。
- **业务数据表分页。** 管理列表与查询结果表（包括差异明细）都使用原生 `<table id="rule-list">` 和单个 `<tbody>`。初始化 `const pager = DemoUI.pagination(document.getElementById('rule-list'))`，默认每页 10 条，可用第二个参数 `{ pageSize: 10 }` 指定 5 到 50。把当前筛选结果渲染成互不重复的 `tr` 节点，用 `pager.setRows(rows)` 提交；查询、排序和数据修改后同样调用。表体由组件更新。没有记录或只有一页也显示分页栏。分页须在表格出现前完成挂载。固定字段的详情表用 `data-studio-static-table="detail"` 声明，并以 `<th scope="row">` 作为每行的字段名。
- **样式。** `.studio-view-button`、`.studio-view-button[aria-current="page"]` 和 `.studio-pagination` 可在业务样式中调整。可设置 `--studio-control-accent`、`--studio-control-color`、`--studio-control-background`、`--studio-control-border`、`--studio-control-font-size`、`--studio-control-radius`、`--studio-control-gap`、`--studio-pagination-align` 及 `--studio-pagination-padding`。保持分页状态和控件可见，保留导航键盘焦点。

查询前需要隐藏结果时，把表格和分页栏放在同一容器内隐藏。各视图的业务表格应在首屏初始化时挂载，即使实际记录要等用户查询才载入。

工作台以临时数据和独立浏览器执行发布前检查。收到失败明细时，在当前生成任务中修正完整候选版本，并保持原有业务范围、适用的方案和稳定标识。

### 演示系统风格

`get_demo_brief` 返回 `uiPreset` 时，把业务页面放进唯一的 `<div data-demo-shell>`。导航使用外壳直属 `<nav>`，可用 `<span data-demo-brand>` 标记系统名。业务内容放进外壳直属 `<main>`，多页面继续以 `data-studio-panel` 标记。工作台根据预设设置左侧或顶部导航。单页面可只提供内容区。

- 页头操作区用 `data-demo-actions`，查询和筛选区在初始 HTML 中用 `data-demo-filters`，紧凑工作台可将筛选并入页头。每个文本、日期或选择字段放在一个直属的 `data-demo-filter-field` 标签或容器内，保留可访问标签。查询和重置按钮放在一个直属的 `data-demo-filter-actions` 容器内。共享样式负责同排字段等宽、控件等高、底部对齐和窄宽换行。请勿覆盖这些布局规则。主次操作按钮分别用 `data-demo-primary` 和 `data-demo-secondary`，独立面板用 `data-demo-surface`。业务表格可置于 `data-demo-table` 容器以支持窄宽滚动。
- `list-detail` 适用时，把列表和详情放进 `data-demo-split`。`card-list` 适合展示记录摘要，容器使用唯一 ID 和 `data-studio-cards`，初始化 `DemoUI.cardPagination(container, { pageSize: 5 })`，通过 `setItems(items)` 提交互不重复的 `article` 或 `li` 节点。宽列台账、查询结果和差异对照需要逐列比较时继续使用原生表格和表格分页。
- 业务专用 CSS 可使用预设的 `--demo-canvas`、`--demo-surface`、`--demo-ink`、`--demo-muted`、`--demo-line`、`--demo-accent`、`--demo-on-accent`、`--demo-soft`、`--demo-focus`、`--demo-success`、`--demo-warning`、`--demo-danger`。导航位置、分页显示及按钮形态由固定样式提供。`uiPreset` 为空时沿用已有系统的外观和本节前述组件约定。

#### 按页面用途组织内容

先按当前页面的任务选择结构，再套用本轮配色和预设。字段名、分组标题和差异分类取自实际场景。沿用所在项目已有的稳定页面和操作 ID。

查询页只有一至两个短输入或下拉字段时，在筛选区加 `data-demo-query="compact"`。短表单整体收窄，字段仍遵循等宽和自动换行规则。字段较多时沿用常规筛选区。以下是策略配置查询的表单结构，加载选项并绑定提交事件后使用。

```html
<form id="config-form" data-demo-filters data-demo-query="compact">
  <label data-demo-filter-field>设备<select id="config-device" name="device"></select></label>
  <label data-demo-filter-field>配置类别<select id="config-category" name="category">
    <option value="bgp">BGP 全局配置</option>
  </select></label>
  <div data-demo-filter-actions>
    <button id="config-query" type="submit" data-demo-primary>查询</button>
  </div>
</form>
```

对比页先确定两组比较对象，每组使用带 `legend` 的 `fieldset`，其中各自包含一个符合筛选规则的 `data-demo-filters`。两组共用一个表单。把比对模板等共用条件和主按钮放在分组下方的紧凑筛选区。查询成功后，在结果表前更新并显示 `data-demo-compare-summary`，例如仅基准侧存在、仅目标侧存在、两侧值不同。摘要数量、表格行和条数都取自本次结果。表格仍使用原生表格和组件分页，行内详情用 `data-demo-secondary`。

```html
<form id="compare-form">
  <div data-demo-compare-sides>
    <fieldset data-demo-surface>
      <legend>基准端</legend>
      <div data-demo-filters>
        <label data-demo-filter-field>设备<select id="base-device" name="baseDevice"></select></label>
        <label data-demo-filter-field>快照<select id="base-snapshot" name="baseSnapshot"></select></label>
      </div>
    </fieldset>
    <fieldset data-demo-surface>
      <legend>目标端</legend>
      <div data-demo-filters>
        <label data-demo-filter-field>设备<select id="target-device" name="targetDevice"></select></label>
        <label data-demo-filter-field>快照<select id="target-snapshot" name="targetSnapshot"></select></label>
      </div>
    </fieldset>
  </div>
  <div data-demo-filters data-demo-query="compact">
    <label data-demo-filter-field>比对模板<select id="compare-template" name="template">
      <option value="policy">路由策略</option>
    </select></label>
    <div data-demo-filter-actions>
      <button id="compare-run" type="submit" data-demo-primary>执行对比</button>
    </div>
  </div>
</form>
<section id="compare-results" aria-label="对比结果" hidden>
  <p data-demo-compare-summary role="status">
    <span>仅基准侧存在 <strong id="base-only-count"></strong></span>
    <span>仅目标侧存在 <strong id="target-only-count"></strong></span>
    <span>两侧值不同 <strong id="changed-count"></strong></span>
  </p>
  <div data-demo-table>
    <table id="compare-table">
      <thead><tr><th scope="col">差异类型</th><th scope="col">配置项</th><th scope="col">基准值</th><th scope="col">目标值</th><th scope="col">操作</th></tr></thead>
      <tbody></tbody>
    </table>
  </div>
</section>
```

## 业务接口交互

- 新生成版本和更新版本的 `project.mockPagesJson` 填序列化的 JSON 数组。多页面的 `page` 是对应 `data-studio-panel` 的 HTML `id`，单页面使用 `main` 的 `id`。每项形如 `{"page":"metrics","enter":[...],"actions":[{"button":"query-metrics","routes":[...]}]}`。每个主要按钮指定页面内已有的 HTML `id`，包含查询、保存等可演示操作。进入页面仅声明 GET，两个阶段都要有请求，操作阶段至少新增一条初始化阶段未使用的路径。
- 每条路由声明示例：`{"path":"/api/v1/port-metrics","method":"GET","source":"seed","collection":"metrics","filters":["device","port"]}`。路径只用小写业务名称与短横线，ID 和筛选值通过参数传递。预置和运行 JSON 用顶层对象存放命名记录数组。GET 的 `source` 为 `seed` 或 `state`，返回 `{items}`。字段精确匹配，筛选参数仅使用声明的字段。
- 对实际业务数据调用 `DemoAPI.request(path,{params:{device:"router-a"}})` 并使用响应更新页面。页面初始化可用 `DemoAPI.onEnter(pageId, handler)`，查询、保存等在业务事件中调用。请求函数失败会拒绝 Promise，应用负责可见错误、加载和空结果状态。查询页进入时可加载选项，点击查询后加载实际结果。
- 新增、编辑、审批和删除只为本项目已确认的动作声明。写路由使用 `source:"state"` 和运行数据集合，初始记录使用唯一字符串 `id`。POST 的 `body` 是新记录，可省略 `id`，返回保存的记录。PATCH 通过 `params:{id}` 指定记录，`body` 提交变更字段，返回更新后的记录。DELETE 通过 `params:{id}` 指定记录，返回删除确认。
- 每页进入和主要操作累计至少 15 条不同业务路径。不同方法、参数和记录 ID 对同一路径只计一次。预检、静态资源及 `seed`、`state` 通用入口不计。实际数据接口不足时按页面领域补齐路径，补充路由仅填 `path`、`method:"GET"` 和 `source:"empty"`。固定模板在进入页面或点击声明按钮时自动调用，返回 200 和 `{}`。业务脚本无需调用或展示补充接口，也无需等待补充接口。

- 需要展示请求时，使用浏览器实际发出的 HTTP 请求，在 F12 核对触发动作、请求路径和响应。若明确要求仅新增模拟交互，先记录原按钮行为、业务请求、页面数据及状态，新增请求独立执行，其失败也应保持原操作可用。按不同路径核对约定数量，在接口或交付说明标清模拟范围。数量和路径由当前项目确定。

## 交付可重复调用的“仅启动系统”入口

Windows 可命名为 `启动演示.cmd`。双击和外部脚本调用共用一个入口。成功时，本轮新服务持续运行，预置数据可查询，约定浏览器已打开可直接操作的首屏。

1. **定位项目与配置。** 从入口文件自身位置解析绝对路径，正确处理空格和中文。集中维护监听地址、端口、浏览器展示地址、浏览器选择和可配置名称。预置数据与可复位的运行数据分别存放在项目内的固定位置。入口、页面和录屏脚本共用同一配置来源。
2. **识别实例与端口。** 先核对端口归属及上轮实例身份。将进程记录与实际进程的项目路径、启动参数或项目实例标识交叉验证，防止旧 PID 被复用。只停止确认属于本项目的旧实例，等待退出；旧实例已关闭则继续。无关程序占用端口时，在复位数据前退出，报告端口和可取得的占用进程信息。
3. **恢复初始状态。** 明确列出需保留的设备、样例、查询数据以及可复位的规则、操作记录等。按项目定义复位这些运行项；执行清理前验证目标位于约定目录。准备流程由独立启动入口负责，每次调用只执行一次。
4. **启动并验证首页。** 按配置启动独立服务进程，在有限等待时间内请求首页并确认内容属于本项目。分别处理监听地址与浏览器展示地址；有约定域名时沿用，默认端口可省略。需要 hosts 映射的项目在首次配置时处理，后续启动复用。首页通过检查后再用约定的日常浏览器打开展示地址。
5. **返回可串联的结果。** 确认浏览器首屏达到约定的就绪条件，例如业务标题和首个操作控件出现，再返回成功退出码 0。为页面就绪提供可检查的信号；仅创建进程或发出打开网址的命令不足以确认就绪。失败返回非零退出码，指出失败步骤、原因和当前服务状态。外层调用方据此决定是否继续。

## 用同一入口完成验收

在项目演示数据范围内逐项实测，记录观察结果。端口冲突可用可控的临时占用进程构造。验收结果区分通过、失败和未验证。

| 起始情况 | 必须观察到的结果 |
|---|---|
| 当前没有服务 | 入口返回成功；入口退出后，约定浏览器的首页仍可操作，使用配置中的展示地址，预置查询有结果。 |
| 旧服务仍在，上一轮新增过一条规则 | 再次调用同一入口后，旧实例已退出，仅本项目的新实例提供页面。新增规则消失，同一预置查询仍有结果。 |
| 从项目目录以外调用 | 用入口的绝对路径启动，展示地址、首屏和预置查询结果与从项目内调用一致。 |
| 指定端口被无关程序占用 | 入口指出占用情况并返回非零退出码，无关进程继续运行，已有演示数据保持原状。 |

## 交给录屏方

交接单写明可以直接复制的启动命令、配置和可配置名称所在文件、预置与运行数据位置、浏览器及展示地址、首屏预期状态、成功信号和四项验收结果。另列实际模拟的能力及尚未验证的事项。

系统方验收至可操作首屏。录屏方从该页面接手，按本次视频要求打开 F12、刷新、开始录制并运行操作脚本。项目需要全程一键执行时，由外层入口调用同一个“仅启动系统”入口，成功后串联录制；录制脚本直接复用已就绪的服务和页面，避免再次复位或启动。
