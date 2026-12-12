# 当前架构与代码地图

目标架构见 [03](03-技术架构.md)，产品范围见 [01](01-PRD.md)。工作台从同一项目对话接受提问、系统生成和调整，支持材料摘要及当前源码预览。「录制与审片」提供方案编辑、脚本准备、人工录制、自动后期、审片和五类成果下载。AI 连接与真实桌面录制的验证范围见[开发状态](STATUS.md)。

工作台是本地 Node.js Fastify 服务，提供 React 页面与 `/api/v1` 项目、对话、任务和 SSE。TaskService 按每次任务的连接选择 Codex、Pi 或 ACP 适配器，任务与事件写入 SQLite。ACP 连接完整检查通过即可用于项目。

## 按任务定位

| 要处理的任务 | 首先查看 | 关联入口或验证 |
|---|---|---|
| 工作台界面、需求三步导航、对话和统一活动 | `src/main.tsx`、`src/api.ts`、`src/useTaskEvents.ts` | `src/style.css` 定义项目菜单及各工作页的共享配色；[工作台设计](02-工作台设计.md) |
| 项目/消息/任务 HTTP API、来源校验和 SSE | `server/http.ts`、`server/services/projects.ts`、`server/events.ts` | 项目支持 `DELETE /api/v1/projects/:id`；活动任务时拒绝删除，关闭预览、清理项目目录并级联删除数据库记录。`test/http.test.mjs`、`test/events.test.mjs`、`test/conversation.test.mjs` |
| Agent 运行轨迹 | `server/run-trace.ts`、`server/tasks.ts`、`server/ai/acp-adapter.mjs`、`src/RunTraceDialog.tsx` | 消息旁进入运行轨迹。`GET /api/v1/tasks/:taskId/trace?projectId=…&afterSeq=…` 按任务归属回放诊断 SSE。执行树与 React Flow 关系图使用相同数据。 |
| 工作台启动、SQLite/TaskService 装配和静态资源 | `server/studio.mjs` 的 `createStudio` | `test/studio.test.mjs`；`npm start`、`启动工作台.cmd` |
| AI 连接分发、会话、事件与取消 | `server/studio.mjs`、`server/ai/contracts.ts`、`server/tasks.ts`、`server/ai/acp-adapter.mjs`、`server/ai/pi-worker.mjs` | Pi、Codex（ACP）和外部 Agent 共用 ACP v1。旧「本机 Codex」连接记录随历史保留，项目继续运行需切换到可用连接。`test/acp-adapter.test.mjs`、`test/pi-connection.test.mjs` |
| 通用 ACP 与外部 Agent 目录 | `server/ai/acp-adapter.mjs`、`server/ai/acp-executable.ts`、`server/ai/agent-registry.ts`、`src/AcpConnectionDialog.tsx` | `GET /api/v1/agent-types` 提供目录，`POST /api/v1/agent-types/discover` 发现本机入口及随项目安装的 Codex 桥接。完整检查通过后将结果记入连接的 `options_json`。Codex ACP 拒绝沙箱升级；WorkBuddy 等外部 Agent 的项目轮次仅在当前工具调用提供一次性选项时允许。生成与修复每轮按独立的 120 次工具调用上限执行，项目 MCP 读取仍使用通用额度并校验本轮授权和项目范围。诊断 MCP 仅开放合成附件读取。`test/acp-discovery.test.mjs`、`test/acp-adapter.test.mjs`、`test/acp-connection.test.mjs` |
| SQLite 表结构、项目目录、空库初始化与事务 | `server/store/schema.ts`、`server/store/repository.ts`、`server/index.ts` | `test/store.test.mjs`、`test/studio.test.mjs`；`npm run init:store` 在 `DEMO_STUDIO_DATA_DIR` 指定目录创建空库，不读取历史 `job.json` |
| 演示表现与试听 | `server/settings.ts`、`src/PresentationSettings.tsx`、`public/voice-samples` | 设置页通过 GET/PUT `/api/v1/presentation-settings/editor` 读取和原子保存演示表现、录制域名与浏览器的修改。组合编辑令牌检测并发，既有独立接口继续使用原设置记录。试听 GET `/voice-samples/:sample`。`test/settings.test.mjs`、`test/studio.test.mjs` |
| 演示系统外观 | `shared/demo-ui-presets.json`、`server/demo-ui-presets.ts`、`server/demo-ui-preview.mjs`、`src/DemoUiPresetSettings.tsx` | GET/PUT `/api/v1/demo-ui-preset`，PUT 使用 If-Match。`/demo-ui-preview` 用独立沙箱加载合成台账并与生成共享导航、分页和样式。`template/demo-ui.js` 和 `template/demo-ui.css` 将顶部风格的当前二级菜单放到可滚动的左栏，校验器检查它与顶部一级菜单及右侧内容的相对位置。仅颜色草稿通过消息更新已有预览。`test/settings.test.mjs`、`test/generation-rules.test.mjs` |
| 录制标签的展示域名 | `server/recording-address.ts`、`scripts/recording-hosts.ps1`、`src/PresentationSettings.tsx` | GET/PUT `/api/v1/recording-address`，PUT 使用 If-Match。录制准备按需启动管理员辅助进程，保留原映射并临时配置 IPv4 回环。任务收尾或工作台退出时恢复。辅助进程意外退出后遗留的映射标记由下一次有授权的录制恢复。固定预览仅在活动观察会话内接受该域名与端口，Worker 仍直连回环。 |
| 连接管理、探测及凭据 | `src/SettingsPanel.tsx`、`src/PiConnectionDialog.tsx`、`server/connections.ts`、`server/credentials.ts` | `POST /api/v1/connections/probe-draft` 实测 Pi 表单。只有服务商和地址匹配时才用已保存的凭据。`GET/PUT /api/v1/new-project-connection` 通过 `server/settings.ts` 保存默认连接，新建项目时绑定所选连接。已有项目在设置页单独切换。`test/credentials.test.mjs`、`test/pi-connection.test.mjs` |
| 上传、提取与需求来源 | `server/attachments.ts`、`server/services/artifact-jobs.ts`、`server/ai/project-tools.mjs`、`server/ai/project-exchange.ts` | 各连接共享项目读取、业务简报、引用凭据和交付校验。`context-mcp.mjs` 为 Codex 和 ACP CLI 提供 MCP 入口，按当前轮次开放 [需求、系统或方案提交工具](03-技术架构.md#ai-接入设计)。`test/attachments.test.mjs`、`test/pi-connection.test.mjs`、`test/acp-adapter.test.mjs` |
| 历史条款兼容 | `server/requirements.ts`、`server/store/repository.ts` | GET/PUT `/api/v1/projects/:id/requirements`，PUT 要求 If-Match。 `test/system-publication.test.mjs` |
| 需求样片与逐幕反馈 | `src/StoryboardPanel.tsx`、`shared/storyboard.mjs`、`server/scope.ts` | 样片数据随需求对应表保存。GET `/api/v1/projects/:id/scope` 返回分镜及单幕令牌。POST `/api/v1/projects/:id/messages` 通过 `requirements` 任务与 `storyboardFeedback` 提交目标条目和令牌。业务草稿和分镜在同一事务保存，样片使用固定的 React 组件播放。 |
| 需求对应表与确认 | `src/ScopePanel.tsx`、`server/scope.ts`、`server/services/projects.ts`、`server/ai/project-exchange.ts` | `POST /api/v1/projects/:id/messages` 的 `requirements` 任务接收一批 `scopeAnswers`，校验 `scopeToken` 和条目归属。结果须按原编号完整返回本批条目，才会在同一事务更新需求表。普通重新分析应用明确返回的新增或修正项。GET/PUT `/api/v1/projects/:id/scope`，PUT 用 If-Match，确认固定当前内容令牌。`test/http.test.mjs`、`test/system-publication.test.mjs` |
| 对话、生成与当前源码 | `src/main.tsx`、`server/services/projects.ts`、`server/ai/project-exchange.ts` | 左侧对话与右侧成果共用项目状态。启用需求表的 `purpose=discuss` 支持纯回复、需求更新、系统修订。需求变化随消息事务保存，任务成功事件的 `scopeChanged` 刷新范围。系统生成绑定确认范围，系统修订另绑定已发布源码，发布前再复核并使用 `sourceArtifactId` 刷新预览。未启用需求表的项目沿用历史对话发布路径。`test/system-publication.test.mjs` |
| 当前方案与 AI 方案提案 | `server/plans.ts`、`server/tasks.ts`、`server/ai/project-exchange.ts` | GET/PUT `/api/v1/projects/:id/plan`，PUT 要求 If-Match。系统附带方案与 `purpose=plan` 提案由 `TaskService` 检查，使用同一原生会话最多修正一轮。原源码通过检查后只接受修正轮返回的方案。GET 返回按当前源码与方案版本绑定的核对提案及问题。`test/plans.test.mjs`、`test/task-service.test.mjs`、`test/system-publication.test.mjs` |
| 操作方案清单与自测确认 | `server/operation-plans.ts`、`server/scripts.ts`、`src/OperationPlanPanel.tsx` | GET/PUT `/api/v1/projects/:id/operation-plan`，POST `/confirm` 与 `/feedback` 生成或修订草稿。草稿以当前源码 ID 和编辑令牌绑定，独立于可录制方案。POST 项目 `/scripts` 提交 `operationPlanToken`，候选脚本生成后通过 `/scripts/:taskId/confirm` 确认使用桌面。 |
| 录制准备与人工启动界面 | `src/HandoffPanel.tsx`、`src/main.tsx`、`src/api.ts`、`src/useTaskEvents.ts` | 「开始录制」提交当前 `planToken`、`scriptArtifactId` 和 `requestId`，任务 SSE 显示准备、采集和步骤进度。界面提供停止、原片播放和下载。 |
| 正式录制和采集成果 | `server/recording.ts`、`server/recording-media.ts`、`server/recording-results.ts`、`server/workers.ts` | POST `/api/v1/projects/:id/recordings` 和通用任务取消接口。合成录制与 JSONL 协议见 `test/recording.test.mjs`。 |
| 媒体编译、渲染和工程包 | `server/media.ts`、`server/media-timeline.ts`、`server/media-project.ts`、`workers/media.mjs`、`template/media/index.html` | 完整采集后调度，或 POST `/api/v1/projects/:id/renders`。`test/media.test.mjs`、`test/recording.test.mjs`。 |
| 录制与审片工作区、成果抽屉 | `src/HandoffPanel.tsx` 管理「方案与录制」「审片」的页签、任务反馈与新成片提醒，`src/MediaPanel.tsx` 保留播放状态并处理时间点跳转、审片、工程和下载，`server/reviews.ts` 保存审片记录 | GET/POST `/api/v1/projects/:id/reviews`，GET `/api/v1/projects/:id/plan?download=1`，其余文件走成果内容接口。`test/review.test.mjs`。 |
| 录制浏览器与 Windows 桌面执行 | `server/recording-browser.ts`、`workers/desktop/` | GET/PUT `/api/v1/recording-browser` 使用全局设置和编辑令牌；正式开录解析已签名 Edge/Chrome 程序。Worker 使用命名互斥量，按进程路径识别窗口，Win32/UI Automation 校验标签与视口，PyAutoGUI 输入，FFmpeg 采集。 |
| 脚本编译与下载 | `server/scripts.ts`、`template/automation/` | POST `/api/v1/projects/:id/scripts`，用 requestId 幂等并返回 taskId。ZIP 包可用 `python execute.py --check` 离线检查。 `test/scripts.test.mjs` |
| 成果发布、内容读取和打开目录 | `server/artifacts.ts`、`server/store/repository.ts`、`server/http.ts`、`server/delivery-location.ts` | 成果列表和内容读取沿用现有接口，视频支持单段 Range。项目下 POST `/artifacts/:artifactId/open-folder` 或 `/plan/open-folder`，请求体为 `{}`。路径由所属项目的成果记录解析；方案导出至项目的 `plan/demo-plan.json`，内容与当前已保存方案下载一致。 `test/artifacts.test.mjs` |
| 输入限制、模型输出结构与页面标识 | `server/spec.mjs` 的 `parseGenerated` | `test/generated.test.mjs`；生成输出 Schema 与[拟定的录制契约](04-Demo-Contract.md) 用途不同 |
| 新版本发布前的生成校验 | `server/generation-check.mjs`、`template/check-demo-ui.js`、`server/tasks.ts` | 候选源码在临时目录、固定预览沙箱和独立无头 Edge 或 Chrome 中检查导航、菜单分组、查询区和分页。含查询区时加测窄宽视口。Windows Edge 启动时跳过会重启进程的兼容层。`DEMO_STUDIO_CHECK_BROWSER` 可指定浏览器。共享组件和规则见 `template/demo-ui.js`、`template/demo-ui.css`、`shared/generation-rules.json`。验证见 `test/generation-rules.test.mjs`、`test/system-publication.test.mjs`。 |
| 当前源码预览 | `server/preview.ts`、`server/http.ts`、`src/main.tsx` 的 `SourcePreview` | 加载当前源码时调用无请求体的 POST `/api/v1/projects/:id/preview`，成功返回 `data.previewUrl`。录制观察由 `template/recording-bridge.mjs`、`recording-host.js`、`recording-dom.js` 提供。`test/preview.test.mjs`、`test/recording-bridge.test.mjs`、`test/system-publication.test.mjs`。 |
| 生成系统的运行与数据访问 | `template/generated-server.mjs`、`template/demo-api.mjs` 提供沙箱页面、兼容数据入口与业务 Mock API | 新版本在源码 `manifest.json` 声明各页初始化和主要按钮接口。发布校验在临时无头浏览器进页、按顺序点击声明的按钮并记录各阶段实际成功的请求，按路径去重，每页至少 15 条。`actions[].inputValues` 提供临时校验所需的表单值。固定模板按触发时机发送补充请求并随源码 ZIP 交付。旧格式固定录入仍由 `template/server.mjs` 提供。 |

新生成 ZIP 以清单的 `studioUi: 1` 加载随包冻结的组件。可选 `uiPreset` 记录版本、配色和页面风格，候选校验与打包共用 `server/demo-ui-assets.mjs`。选择在任务登记事务中固定，首次读取全局默认，后续取当前源码成果的组合。没有预设的旧 ZIP 沿用原启动方式。`checkGeneratedSystem` 汇总接口声明、宽屏与适用的窄屏检查。声明无法装载时，检查浏览器使用仅用于界面初始化的 `DemoAPI`，实际调用验证留待复查。`TaskService` 按规则、位置和具体检查对持续失败的问题计数。任一问题五次复查仍失败时，交接 JSON 保存于项目 `logs`，终态登记 `generation_handoff`，前端提供下载和继续修复入口。续修复用消息 API，核对项目、已确认范围和当前源码基线后读回候选，重新检查并开启一轮由人工触发的修复。候选通过校验后才进入现有源码发布事务。
| 工作台启动、构建、依赖版本 | `启动工作台.cmd`、`scripts/find-codex.ps1`、`package.json` | Windows 脚本检查 Node 22.19+、npm、Codex ACP 与 Pi SDK 依赖并触发构建。ACP 桥接在 Windows 缺少随包运行时时才查找本机 Codex。依赖安装、构建和端口错误在启动窗口显示。源码交接见 [README](../README.md#quick-start)。 |

## 状态与数据边界

- **新建项目的附件。** `src/main.tsx` 的新建表单选择多个文件后，依次复用项目创建、附件上传及任务查询接口。每个提取任务进入终态后才上传下一个文件，全部成功后发送首轮对话。文件失败时已有项目与原件保留，并显示待处理文件和消息草稿。

- **工作台与任务。** `server/studio.mjs` 装配 Codex、Pi 和通用 ACP 运行时，TaskService 持有活动任务和取消句柄。任务提交时绑定连接和当前项目。切换连接时建立新对话，已有项目和对话保存在 SQLite。
- **Pi 会话与工具。** `pi-worker.mjs` 是工作台内置的 ACP v1 Agent，按任务启动 Pi SDK。原生会话文件按连接和对话保存到项目内 `.pi-acp-sessions`，旧执行协议的会话引用触发新会话。项目工具由本轮 MCP 端点提供，Pi 内置工具和本机扩展关闭。API Key 从 Windows 凭据管理器读取，仅交给本轮 Pi 子进程，读取后从进程环境移除。取消、回收和交付由共用 ACP 适配器处理。
- **Codex 会话恢复。** 原生线程恢复明确报告已有写入者时，适配器新建线程，通过项目上下文提供已保存的消息、方案和当前源码索引。任务成功后保存新线程引用。其他恢复错误按原错误流程处理。
- **Codex 任务输入。** 每轮请求携带当前项目资料。首次或技能变化时附校验过的技能文本，同一会话可沿用相同摘要的技能。收到上下文压缩事件后缺少有效技能时，自动重发一次完整输入。对话的「实际输入」显示直接发送的文本和复用轮次。附件引用和修改已有系统继续校验当轮工具取得的原文或源码。
- **样片到正式交付。** 有样片记录的项目显式生成系统或方案时从新的原生线程开始，简报提供本轮指令、对应的已确认需求、当前源码或方案及分镜主题和动作。同一任务内的交付修复沿用该次线程。
- **前端版本。** 本机进程启动时读取 `dist/index.html` 和页面引用的 JS、CSS。进程服务这一份资源，重新构建的前端随下次启动与后端路由一起加载。
- **存储与事件。** `server/store/` 使用 Node 内置 `node:sqlite`，启用外键和 WAL。Repository 保存项目、条款、会话、消息、任务、事件、成果及 requestId 幂等键。SSE 按数据库游标连续回放积压批次，追平后轮询，客户端按 seq 去重。启动时把遗留的 AI 任务和脚本打包标为 interrupted，并按文件状态收尾待发布 ZIP。工作台持有独立的 `instance.sqlite` 排他事务，避免同一数据根被多实例同时处理。
- **项目目录。** `project_directory` 保存项目编号与目录名的映射。创建时按标题生成 Windows 兼容目录名，重名追加编号，之后编辑标题保留原目录路径。持有实例锁的启动流程将旧编号目录整体改名，活动任务或目录锁定会延至下次启动。删除项目时先将已校验的项目目录重命名到项目根内的临时删除名，再级联删除数据库记录，最后递归移除目录；失败时恢复目录名。成果保持项目内相对路径，预览、AI 工作目录和下载统一通过 Repository 解析。
- **文件安全。** 成果文件按项目归属查询，读取时要求 projectId 并校验真实路径位于所属项目目录。HTTP 写请求校验本地 Host 和同源 Origin，JSON 上限 1 MiB，附件 multipart 单文件上限 20 MiB。文件名由服务生成，原名只用于材料展示。上传先持久化原件，提取成功后才列入 AI 材料索引。失败可下载原件、查看任务原因。PDF 使用 PDF.js 页码，DOCX 使用 Mammoth 原文段落，TXT、Markdown、JSON、CSV 按 UTF-8 原文行号。提取限制为 800 万 UTF-16 代码单元和 10 万个位置，PDF 最多 1 万页，DOCX ZIP 声明解包大小上限 64 MiB。无文字的扫描件提示提供可读文本。
- **连接与配置。** 连接表只保存凭据引用，真实密钥通过标准输入交给 Windows 凭据管理器，接口返回配置状态。连接被活动任务引用时拒绝修改。`POST /api/v1/connections/:id/probe` 用临时会话和合成材料检查启动、结构化结果和材料读取，`GET /api/v1/connections` 返回最近结果。外部 ACP 连接的通过结果随连接持久化。探测不写入业务项目。唯一演示表现配置保存在原设置行，使用 If-Match 编辑令牌。读取旧格式时兼容已启用的方案。首次保存后，后续脚本和录制使用统一配置。录制页继续从项目 settings GET 读取生效值。显示、采集和输入边界始终由服务注入。默认值见 [技术架构](03-技术架构.md)。
- **试听与材料任务。** 设置页按当前草稿音色播放随前端发布的固定 MP3。录前配音优先使用 `DEMO_STUDIO_EDGE_TTS` 指定的可执行文件，其次查找项目内 `.runtime/speech`，最后使用 PATH。材料整理按本轮实际读到的工具原文校验引用，正文和引用作为附件需求摘要展示在对话中。
- **方案与脚本。** 每项目一行当前方案。页面调用 `POST /api/v1/projects/:id/scripts` 提交 `requestId`、当前 `draft` 和 `editToken`。服务直接校验和编译所提交的草稿，在成果发布事务中一起更新方案与脚本包。旧版 PUT plan 和仅带 `requestId` 的编译请求仍兼容。Ajv 读取 04 的方案与交接 Schema，脚本服务另核对源码 ZIP 引用、项目、条款及准备策略。脚本固定编译时的有效设置、源码 ID 和方案令牌。方案或源码更新后，旧脚本列表项标记 `stale`。源码引用可写 `路径#文本片段`，实际页面定位在录前验证。
- **操作方案自测。** `operation_draft` 保存业务清单及编辑基线。脚本任务按目的组织候选片段，复用相同源码与分项输入的已通过片段。`server/script-browser-check.mjs` 使用隔离环回预览、独立浏览器配置和 Chromium 调试管道执行候选动作、结果检查和标注定位。步骤间按停留时间、旁白文字与语速估算正式录制节奏，正式录制仍使用生成音频的实测时长。`server/scripts.ts` 累计失败证据并修订。若只观察的步骤在结果锚点找不到标框目标，且上一动作步骤通过了该目标的可见检查，`server/script-scenarios.ts` 可将标框换为本步检查通过的观察目标。自测从初始数据重新执行完整脚本，复核替换后的标框和全部业务检查。重复候选跳过，浏览器会话不可用时重建一次。选择保留数据时，验证使用任务首轮的临时快照。发布事务一并更新脚本包、校验方式和已就绪方案。正式录制入口保持人工启动、源码与清单令牌验证以及桌面环境校验。
- **录制准备状态。** `HandoffPanel` 按项目挂载，工作台在当前页面会话中按项目保留草稿、编辑令牌、生成任务及最近提案任务 ID。提案来自任务详情，经载入后进入本地草稿。生成脚本包成功后清除已提交的本地编辑。编辑令牌冲突时重新读取服务端版本，用户可采用服务端内容或更新本地编辑基线。脚本列表使用服务端失效标记，并核对成果元数据的方案令牌及源码 ID 后展示当前下载。
- **成果发布。** 服务索引 pending 后写入同目录临时文件。再次确认任务状态后，在事务内改名、更新索引和适用的当前指针，并写入事件。失败保留原指针，取消留下的文件标 partial，可显式下载。成果列表显示文件缺失和当前指针，正常源码只列当前项。
- **对话与生成。** 对话输入框发起 `discuss`，传入项目描述、最近消息和材料、源码索引。交付系统时进入构建，已有源码时须取得本轮源码读取记录。提交时复核需求和源码指针。历史条款可供参考，生成无需登记或确认条款。`recent=true` 返回最近消息，保留既有游标分页。
- **AI 输入记录。** 工作台直接提交任务。Codex 适配器在实际提交时按内部轮标识保存请求、启动确认和工作台项目工具的文本结果。`GET /api/v1/tasks/:id/ai-input?projectId=...` 校验任务归属后逐轮返回，历史任务可没有记录。原文存在 SQLite 的任务关联表，随项目级联删除，不进入通用任务 DTO 或 SSE。技能成功读取记录绑定原生线程和 SHA-256，线程替换或摘要变化时重新读取。已观测到上下文压缩时撤销该线程的复用记录。项目 brief 每轮核对本轮读取凭据。
- **运行轨迹。** 诊断和业务进度使用同一 SQLite 任务序号。诊断事件在普通事件流中排除，诊断流也只投影白名单化的旧进度和终态。任务内以工作台生成的标识关联轮次、ACP 阶段和工具调用，ACP 通知与项目 MCP 调用各自保存。源码发布状态来自实际发布事务事件。诊断详情只保存已知工具类别或名称、计数、交付来源枚举、状态、时间、固定错误码和校验规则。项目删除时随任务清理。
- **需求批次重试。** 范围读取只提示当前可恢复的失败批次 ID。消息接口接收 `{requestId, retryScopeTaskId}` 时，从原任务恢复补充内容和范围编辑令牌，复用消息任务的归属、编号、活动任务与幂等校验。
- **源码发布。** 生成复用现有校验器和固定 Node 模板，按成果发布事务更新当前源码、使旧方案和脚本失效并写入成功终态。成功提交后关闭旧预览，前端按新的源码 ID 自动打开预览。Drizzle 的依赖状态及 SQLite 实测边界见 [开发状态](STATUS.md)。
- **预览生命周期。** 按项目串行打开及回收会话，读取 `currentSourceId` 指向的可用源码并复用成果归属、真实路径和 ZIP 条目检查。模板按 ZIP 文件布局选择，生成格式加载页面与样例，旧格式加载 `spec.json`、`seed/records.json` 和内置录入页面。服务端代码来自固定模板。工作台 iframe 保留沙箱，生成页面在内层使用隔离来源，旧格式固定脚本保留其同源数据访问。服务监听 `127.0.0.1` 的临时端口，健康检查通过后返回地址，并复核启动期间的当前源码。重复打开复用会话。启动失败、源码替换和 Fastify 关闭时回收监听和 项目目录内的 `previews/session-*` 临时数据。预览读取项目和源码索引，试用写入限于会话内的 `.runtime`。
- **录制启动与准备。** 同源工作台 POST 才创建 `record` 任务。服务复核当前 ready 方案、源码及脚本 ZIP，保存有效方案、表现配置与准备策略快照。先以 edge-tts 合成各段，并读取 SRT 与 ffprobe 实长。相邻字幕重叠不超过 100 毫秒时，将前一句结束时间对齐到后一句起点，再检查完整的字幕边界。之后尝试取得服务内桌面占用，再由 Python 获取当前 Windows 交互会话的命名互斥量。桌面忙若在语音准备后发现，由已接受任务报告 `RESOURCE_BUSY`。录制复用当前源码的本机预览会话，生成格式将业务观察限定在 `/demo` iframe，`seed` 和 `custom` 仅写该会话的状态文件。旧格式使用固定页面并保留演示数据。
- **录制观察。** 固定预览模板为观察会话签发两个独立密钥并监听本机回环。自定义域名在 `127.0.0.1:80` 增开仅接受该域名的监听，复用当前预览的请求处理、状态文件与观察会话。Worker 通过独立的预览端口读取状态和声明式定位，浏览器侧校验预览同源。录制入口先传递片段中的浏览器密钥，确认当前会话后从地址栏移除密钥，并由标签的会话存储支持刷新。生成版顶层页使用专用消息端口读取沙箱业务 iframe 内的 DOM，旧版读取固定页面的 DOM。Windows 助手临时绑定域名与手动代理直连规则。观察会话撤销时关闭端口 80 的录制监听，再恢复 Windows 临时设置。工作台退出后 Windows 助手也会清理。端口不可用或域名未能加载时报告域名错误。Playwright/CDP 不进入采集阶段。
- **Worker 与收尾。** Node 在录制任务登记时保存浏览器类型及解析后的程序路径，通过 UTF-8 JSONL `prepare` 传给 Worker。Windows 自动查找读取 App Paths 和常见安装目录，手动路径核对对应产品与有效签名。正式录制优先复用匹配的前台窗口，或激活唯一匹配窗口，窗口无法确定时启动浏览器并等待新窗口。工作台按窗口进程、选中标签和地址栏焦点校验归属，再提交完整 HTTP 地址。通过观察会话确认页面身份后才可采集和自动关闭标签。以 `MonitorFromWindow` 锁定该窗口所在显示器，检查任务栏、网页焦点和视口。FFmpeg 使用该屏物理偏移和尺寸，标框使用原片相对坐标。切走标签、窗口失焦、跨屏、目标 DPI 或布局变化时停止。采集首帧后执行步骤。录制可由任务取消或 `Ctrl + Alt + Shift + F10` 停止。前台自测收尾优先调用经身份确认的自测标签自身的关闭控件。快捷键关闭要求标签仍选中且窗口在前台。控件位置变化时重新定位后再点击，鼠标位置变化时停止。Windows Job Object 约束 FFmpeg 生命周期，正式启动的浏览器保留常用会话。启动恢复检查旧 Worker PID 及任务标记，确认退出后释放占用。
- **采集交接。** 步骤、检查实测和时间锚点通过 `step.*` 事件持久化。原片按实际 PTS 对齐单调时钟。录制成功事务发布原片和 `metadata.subtype=capture_manifest` 清单，确认录制结束，进入 `media` 阶段，并用 `media:<captureArtifactId>` 登记独立排队任务。部分原片仅可显式下载。完整交接字段见 [录制契约](04-Demo-Contract.md)。
- **媒体输入与时间轴。** `renders.captureArtifactId` 指向采集清单的成果 ID。服务核对项目、成功录制、清单、原片及逐段音频的归属、状态和文件大小。编译使用采集内的方案与表现配置快照，从实测锚点计算绝对时刻。起步标框使用该锚点的矩形，显示至结果验证。结果旁白从验证锚点开始，同锚点片段顺序拼接。字幕须在对应音频内且无重叠，语音超窗报 `NEEDS_RERECORD`。手工重渲可覆盖字幕样式、实测标框颜色及卡片位置，复用当次讲解。
- **渲染与发布。** 渲染只在本项目 `media/work-<taskId>` 暂存。固定 HTML 以相对路径引用等比完整桌面和讲解音频，通过可用实测矩形与上下安全带定位文字。工作台调用本机 HyperFrames，ffprobe 检查 H.264、AAC、时长和画幅。时间轴 JSON、工程 ZIP、RenderManifest JSON 和 MP4 经同一发布事务变为 available，更新当前成片并置为 `review`。工程 ZIP 流式写入，合计接近 4 GiB 时达到 ZIP 格式上限。失败、取消或迟到文件保留已发布原片和成片。启动时恢复已排队任务，标记遗留运行任务中断，处理待发布文件。HTML 字段和 CLI 参数来自 [HyperFrames HTML 参考](https://hyperframes.heygen.com/reference/html-schema) 与 [CLI 参考](https://hyperframes.heygen.com/packages/cli)。
- **内嵌 HyperFrames Studio。** `POST /api/v1/projects/:id/media-studio` 按当前成片的 RenderManifest 和原始素材建立 `media/edit-<videoArtifactId>` 草稿。原片、旁白、字幕、标框和卡片按类型分轨。同一项目复用活动 Studio，切换该项目的成片工程时关停旧会话，工作台正常关闭时收回本机进程和端口。Studio 在独立的回环来源运行，转发层只允许发起请求的工作台嵌入 Studio 外壳，写入要求 Studio 自身同源。使用 `videoArtifactId` 发起 `POST /api/v1/projects/:id/renders` 时，服务先暂停草稿写入，再校验保存的固定片段和工程基线，将文字与时间快照保存到任务。新成片发布后收回本次草稿副本，失败或取消时草稿恢复可写。片段的源素材和旁白继续使用该次采集，发布沿用成片事务。
- **审片与交付。** 录制与审片左侧复用项目对话。消息接口以 `handoff` 目的提交只回复的 AI 轮次，可附当前成片 ID 与毫秒时间点。服务校验项目归属和时长，读取已发布媒体清单中该时间点附近的字幕，并随消息返回可定位的播放上下文。成片换版后的旧时间点仍随历史保存，通过按钮移至播放器下方，沿用已有审片决定接口及事务校验。成果抽屉提供源码、演示方案、执行脚本包、原片、成片和已有 HyperFrames 工程。原片和成片沿用 Range 接口播放。

## 运行与验证

工作台要求 Node.js ≥22.19，前端采用 React 19、TypeScript 5.9 和 Vite 7。AI 任务使用已登录的 Codex 或配置了模型 API 的 Pi 连接。以下命令在工程根目录执行。

| 操作 | 命令与预期结果 |
|---|---|
| 安装锁定依赖 | `npm ci` |
| 构建或刷新页面 | `npm run build` 编译 `dist-server/`、检查前端类型并输出 `dist/`。 |
| 编译新 AI 后端 | `npm run build:server`，输出 NodeNext 模块到 `dist-server/`。 |
| 初始化 SQLite 空库 | `DEMO_STUDIO_DATA_DIR=<临时目录> npm run init:store`；Windows PowerShell 使用 `$env:DEMO_STUDIO_DATA_DIR` 设置临时目录。命令编译后端并执行 `dist-server/index.js`，仅创建 `studio.sqlite` 结构。 |
| 启动工作台 | `npm start`，浏览器打开 `http://127.0.0.1:17860`。Windows 也可双击 `启动工作台.cmd`。 |
| 回归或定向验证 | `npm test` 先编译 TypeScript 后端，再用 `--experimental-sqlite` 运行 Node 内置测试。工作台请求用进程内注入。预览用例另启动本机回环临时端口验证健康检查、模板响应和服务回收。定向命令为 `node --experimental-sqlite --test test/preview.test.mjs test/system-publication.test.mjs`。 |
| 录制工程检查 | 编译服务端后运行 `node --experimental-sqlite --test test/recording.test.mjs`。运行 `python -B -m unittest discover -s workers/desktop` 检查合成坐标、时序、数据与取消。 |
| 语音依赖 | 在 Windows 从工作台根目录运行 `python -m venv .runtime/speech`，再运行 `.\.runtime\speech\Scripts\python.exe -m pip install edge-tts==7.3.1`。工作台自动使用项目内安装的工具，在线合成需要连接语音服务。 |
| 录制依赖 | 在 Windows 安装 Edge 或 Chrome 及语音依赖。可用 `python -m venv .runtime/desktop` 创建项目内环境，再运行 `.\.runtime\desktop\Scripts\python.exe -m pip install -r workers/desktop/requirements.txt`。把含 gdigrab/libx264 的 `ffmpeg.exe` 和 `ffprobe.exe` 放到 `.runtime/ffmpeg/bin`。工作台按环境变量指定路径、项目内路径、PATH 的顺序查找。覆盖变量为 `DEMO_STUDIO_PYTHON`、`DEMO_STUDIO_FFMPEG` 和 `DEMO_STUDIO_FFPROBE`。 |
| 媒体工程检查 | 编译服务端后运行 `node --experimental-sqlite --test test/media.test.mjs test/review.test.mjs test/recording.test.mjs`。用合成文件、假桌面 Worker、假渲染器与假 probe 验证。 |
| 后期依赖与工程重开 | 在 Windows 可运行 `npm install --prefix .runtime/hyperframes --save-exact hyperframes@0.9.103`。CLI 按 `DEMO_STUDIO_HYPERFRAMES`、根目录 `node_modules`、`.runtime/hyperframes` 顺序查找。工作台把本机 FFmpeg 和 ffprobe 路径交给 CLI。Windows 在无浏览器覆盖时优先使用已安装的 Chrome 或 Edge，并使用单个渲染 Worker。解压工程后可在工程根目录执行 HyperFrames 的 `preview` 或 `render`。 |
| 验证独立交付物 | 在解压目录运行 `node server.mjs` 或双击 `启动演示.cmd`，新格式默认地址为 `http://127.0.0.1:18080`。 |

工作台端口和数据根目录可用 `DEMO_STUDIO_PORT`、`DEMO_STUDIO_DATA_DIR` 覆盖。验证时将数据根目录指向临时目录。导出系统端口用 `DEMO_PORT` 调整。日常使用步骤见 [README](../README.md)。
