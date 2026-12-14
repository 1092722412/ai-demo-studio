# 工作台内部 Agent 编排实施计划

沿用项目连接和单一对话入口，在现有 TaskService 的一次项目写任务中顺序委派。复用 ACP、MCP、SQLite 任务事件及发布事务。此次不更改用户确认和桌面输入权限，不提交改造后的工作区。

## 执行顺序

- [x] 在 test/agent-orchestration.test.mjs 用合成执行器验证任务路由。断言咨询后回到总控，需求或系统交付只发生一次，所有轮次连接相同，子会话引用不会写回主对话。
- [x] 在 server/ai/orchestration.ts 定义受限的决策、临时角色、上下文和调度。server/tasks.ts 在原有校验之前调用，保留同一取消信号与项目锁。明确任务直达专业角色。
- [x] 在 server/ai/project-exchange.ts 和 acp-adapter.mjs 中接入总控和咨询的只读协议。以模拟 ACP 进程检查实际提示、工具授权、输出解析及会话隔离。
- [x] 在 server/run-trace.ts 与 src/RunTraceDialog.tsx 展示角色。核对项目文档，运行 npm run build、npm test 和 git diff --check，确认构建、回归及差异检查结果。

## 复核重点

检查未确认范围的越权委派、嵌套咨询、取消时仍然派发、专业会话污染主会话、临时结果误作最终交付。旧项目和审片入口保持原契约。
