# 演示系统配色与页面风格实施计划

> 按任务逐项实施并验证。开发期间沿用仓库约定，完成后集中复核差异，提交和推送按用户授权执行。

**目标**是在「设置 → 演示系统风格」独立选择配色与页面风格，通过可操作预览比较效果，并将组合用于后续演示系统的生成与交付。

**架构**使用一个共享预设目录、一套固定导航与分页行为，以及六种页面样式。服务在接收可生成系统的任务时固定组合，以同一套资源构建候选浏览器页面和可独立启动的源码包。

**技术栈**沿用 React、TypeScript、Fastify、SQLite、原生 HTML/CSS/JS 和现有浏览器校验。

## 产品与设计约定

- 工作台外壳沿用现有白色侧栏、浅灰工作区、白色面板及深青主操作色。配色和页面风格的作用范围是内嵌演示系统预览和生成的演示系统。设置里的色板用于展示选项，选中态和保存按钮使用工作台原有样式。
- 在设置页展示两个独立选择器和同一个可操作预览。预览跟随草稿立即变化，点击「保存默认风格」才更新后续生成的全局默认。预览使用合成设备台账，可切导航、筛选、翻页、打开详情或新增表单。设置区取代现有「生成校验要求」卡片，校验结果继续出现在生成任务的「调用过程」。
- 首版建议提供蓝白、薄荷、蓝灰、暖砂、淡紫和深色六套配色，默认「蓝白 × 经典台账」。配色定义背景、面板、正文、边框、主操作、焦点和状态色。组件尺寸、圆角、密度和位置由页面风格决定。配色与风格允许任意搭配。
- 新项目首次生成成功后，后续生成以当前源码成果的组合为准。设置变更只影响此后发起、尚无源码的项目。已有源码且没有风格记录的项目后续生成仍按原兼容方式出包。首版的设置入口用于配置生成默认值，项目级主动选用新风格与即时换肤后续另议。
- 页面风格是整个系统的默认表现方式。列表详情适用于查看单条记录的场景，卡片适用于记录摘要。宽列台账、配置差异、逐列比较及明确要求表格的业务继续提供带分页的表格。固定字段详情的现有例外保留。站内导航继续使用原生按钮，生成页面继续执行实际浏览器校验。

| 页面风格与标识 | 导航 | 操作和分页 |
| --- | --- | --- |
| 经典台账 `classic-ledger` | 全宽左侧栏 | 页头实心方形主按钮，表尾右侧独立文字翻页按钮。 |
| 紧凑工作台 `compact-workbench` | 窄左侧栏 | 页头无边框图文操作，紧凑表格，箭头和页码合并成一体式控件。 |
| 筛选面板 `filter-panel` | 左侧栏 | 独立筛选区，胶囊主按钮，底部居中放分离的圆形翻页按钮。 |
| 通栏表格 `full-width-table` | 顶部栏 | 描边方形主按钮，全宽表格，页脚两端翻页，中间显示总数和页码。 |
| 列表与详情 `list-detail` | 顶部栏 | 左侧列表、右侧详情，新增用图标加文字，列表顶部用文字按钮翻页。 |
| 卡片列表 `card-list` | 顶部栏 | 长胶囊新增按钮，记录摘要用卡片，底部用两枚长按钮按组翻页。 |

## 代码入口与交接接口

| 位置 | 职责 |
| --- | --- |
| `shared/demo-ui-presets.json`、`server/demo-ui-presets.ts` | 共享目录、默认选项、运行时白名单校验，以及读取全局保存值与任务选择。 |
| `src/DemoUiPresetSettings.tsx`、`src/SettingsPanel.tsx`、`src/api.ts` | 设置入口、分离保存态与草稿、合成数据预览。 |
| `template/demo-ui.js`、`template/demo-ui.css`、`template/check-demo-ui.js` | 共用导航、分页行为、风格样式及候选系统交互校验。 |
| `server/services/projects.ts`、`server/ai/contracts.ts`、`server/ai/codex-app-server.ts`、`server/tasks.ts` | 任务创建时固定预设、将组件规范传给模型、同一任务的修复复用该选择。 |
| `server/demo-ui-assets.mjs`、`server/system-source.ts`、`server/generation-check.mjs`、`template/generated-server.mjs` | 同源的冻结资产和清单字段，用于浏览器校验、预览、录制和独立运行。 |

`paletteId` 取 `blue-white`、`mint`、`industrial-blue`、`amber`、`violet`、`dark`。`styleId` 取上表标识。`DemoUiPreset` 由 `{ paletteId, styleId }` 组成。任务、成果元数据和 ZIP 清单用 `uiPreset` 保存 `{ version: 1, paletteId, styleId }`。已有生成版继续识别 `studioUi: 1`，选择记录通过可选 `uiPreset` 区分。历史固定录入包继续走原模板。

## 任务 1 · 设置和可操作样板

**入口** `server/settings.ts`、`server/http.ts`、`src/api.ts`、`src/SettingsPanel.tsx`。新增 `shared/demo-ui-presets.json`、`server/demo-ui-presets.ts`、`src/DemoUiPresetSettings.tsx`。

- [ ] 先在 `test/settings.test.mjs` 补接口用例。`GET /api/v1/demo-ui-preset` 返回 `{ paletteId, styleId, editToken }`，空库返回 `blue-white` 和 `classic-ledger`。`PUT` 请求体只接受两个枚举字段，沿用 `If-Match` 与现有错误契约，覆盖缺令牌、旧令牌、无效选项及重启后读回。先运行定向用例确认新增接口尚未实现。
- [ ] 通过 `createSettingsService(repository)` 接入 `readDemoUiPreset()` 和 `writeDemoUiPreset(value, ifMatch)`，复用设置表的独立作用域 `demo-ui-preset` 与 `compareAndSaveSettings`。客户端接入 `readDemoUiPreset()` 和 `saveDemoUiPreset(preset, token)`。保存冲突提示先重新读取，草稿可保留供用户重新应用。
- [ ] 用同一份合成台账先实现 `compact-workbench`、`list-detail` 搭配 `blue-white`、`dark` 的交互样板。预览复用固定 JS/CSS 与同一套颜色用途和风格选择器。预览只读取合成记录，新增操作在本次预览内生效。两套样板完成后比较结构、按钮与分页差异，作为其余风格的视觉验收基准。
- [ ] 用本机 Edge 在 1440 和 420 像素宽度验证选择、草稿预览、保存后刷新、导航和翻页。切换配色时对比导航、按钮和分页的尺寸与位置。切换风格时核对导航位置与至少两处控件结构差异。用 `npm run build:server` 后执行 `node --experimental-sqlite --test test/settings.test.mjs`，再执行 `npm run build`。

## 任务 2 · 补齐六种页面风格与组件校验

**入口** `template/demo-ui.js`、`template/demo-ui.css`、`template/check-demo-ui.js`、`shared/generation-rules.json`、`test/generation-rules.test.mjs`。

- [ ] 为现有 `DemoUI.pagination(table, { pageSize }?)` 补充外观可变但行为一致的定向测试，覆盖零条、单页、首尾禁用、切下一页后返回、筛选复位和禁用状态。追加卡片场景，检查分页前后实际显示的记录。分别验证隐藏分页、错误导航目标与应使用表格的查询结果缺少固定分页时会拒绝交付。
- [ ] 保留 `pagination(...).setRows(rows)` 入口，为符合卡片摘要场景的容器增加 `DemoUI.cardPagination(container, { pageSize }?).setItems(items)`，与原生表格共用页码、切页和复位逻辑。由固定组件创建原生翻页按钮及状态显示，图标按钮提供可访问名称。页面顶部或底部的位置由风格控制。补齐其余四种布局和四套配色，复用同一份合成数据完成设置预览。
- [ ] 浏览器校验覆盖两种导航、两种记录容器和六种分页样式。沿用现有原生表格及详情例外检查，继续检测绕过组件、不可见翻页入口和页面切换错误。使用 `DEMO_STUDIO_CHECK_BROWSER` 可指定本机浏览器，运行 `node --experimental-sqlite --test test/generation-rules.test.mjs`。同一浏览器会话检查 36 种组合的基本渲染、焦点可见性和主操作可读性，分别截图复核六种布局。

## 任务 3 · 生成快照、导出与兼容

**入口** `server/services/projects.ts`、`server/ai/contracts.ts`、`server/ai/codex-app-server.ts`、`server/tasks.ts`、`server/studio.mjs`、`server/system-source.ts`、`server/generation-check.mjs`、`template/generated-server.mjs`、`.agents/skills/bid-demo-system/SKILL.md`。新增 `server/demo-ui-assets.mjs`，如 TypeScript 导入需要声明则沿用 `server/node-shims.d.ts`。

- [ ] 在 `test/system-publication.test.mjs` 写出任务快照测试。首次任务使用保存的组合 B，启动后改成 C，本轮修复和发布仍为 B，同项目后续生成继续 B，另一个新项目使用 C。重复 `requestId` 返回原任务。覆盖显式生成和允许交付源码的对话路径、失败或取消保留上一版、旧源码没有 `uiPreset` 时按旧样式出包。运行定向测试确认快照尚未接通。
- [ ] 任务接收时按当前源码成果元数据解析 `uiPreset`。尚无源码时从事务内读取全局值，有旧源码且没有有效预设记录时显式使用 `null`。固定选择进入 `task.input` 与 `AiInput.context`，重试与修复复用。发布读取任务快照并写入源码清单与成果元数据。模型接收选择和组件接入约定，由工作台校验白名单并决定最终资产。
- [ ] 使用 `readDemoUiAssets(uiPreset)` 为候选校验和 `buildSystemSource(delivery, uiPreset?)` 提供同一套固定资产。两者继续使用 `demo-ui.js`、`demo-ui.css`，从经过校验的清单读取页面风格标识。工作台预览沿用 `server/preview.ts` 白名单读取同名资产。发布前校验继续按现有流程回传两轮修复，候选通过后才更新当前源码指针。
- [ ] 在 `test/preview.test.mjs` 覆盖带预设的源码按清单和包内资源渲染，以及现有 `studioUi: 1` 包和固定录入包仍可启动。用同一份临时合成源码在 Edge 检查设置预览、工作台预览和解压后用 `node server.mjs` 独立运行的布局、按钮和翻页。核对预览和独立运行使用相同资产。使用临时数据目录，正式业务案例和录制由用户操作。
- [ ] 更新 `docs/01-PRD.md`、`docs/02-工作台设计.md`、`docs/ARCHITECTURE.md` 和 `docs/STATUS.md`，将旧设置卡片说明替换为新入口的实际行为。运行 `npm test`、`npm run build`、`git diff --check`，记录浏览器版本、测试结果和实际未覆盖的入口。

## 交付复核

- 同一任务中途改全局设置仍使用启动时的组合，下一项目能读到新选择。交给任务 3 的快照测试。
- 页面风格影响布局、按钮和分页，配色只更新颜色。交给任务 1 的浏览器对照与任务 2 的组合检查。
- 空结果、筛选更新、第一页和末页的分页状态正确，卡片展示正确分组。交给任务 2 的定向测试。
- 旧包能预览和录制，生成校验失败保留上一版。交给任务 3 的预览、录制既有回归及发布用例。
- 本地预览与解压后的独立运行读取 ZIP 内相同版本的资源。交给任务 3 的浏览器交付检查。
