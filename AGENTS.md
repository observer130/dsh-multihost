# AGENTS.md

## 项目速览

- **是什么**：一个 DeepSeek Harness（dsh）插件，**把多台主机的 dsh 聚合进本机前端**：在官方侧栏里列出本机与多台远端主机的工作区、会话，点开远端会话仍由官方中栏渲染，执行留在远端。公开说明以 README 为准；开发文档见 `docs/`（需求基线、架构、插件规范、发布流程、远端终端）。
- **技术栈**：纯 JavaScript ESM，**无构建步骤**，目标零第三方依赖。宿主半跑在 Node，客户端半是浏览器 `__ModuleLoader__` bundle。
- **两半结构**：`lib/index.js` 宿主半（注册路由、探活、拉取远端快照、缓存）；`lib/client.js` 客户端半协调器（`__ModuleLoader__` 入口，装配 client chunks：投影进官方 store、合成 SessionBinding、`settings.section`）。两半之间只通过同源 HTTP/WS 通信。

## 架构不变量

设计前提：

- **UI 全是官方的**：不注册 `sidebar.workspaces`、不自绘树、不重写中栏。远端数据投影进官方 store（`workspaces.list` / `sessions.list`），官方组件自己渲染。
- **本机数据不另拉一份**：本机行来自官方 store 本身，远端行只在读路径合并，避免同一会话两行。
- **浏览器不直连远端**。跨机数据请求都由宿主半发起（远端 cookie 是 host-only + `SameSite=Strict`，浏览器跨 origin 拿不到）；唯一例外是「在浏览器中打开」：宿主半拼好带令牌的远端 URL 交给本机浏览器，令牌不出现在 API 响应里。
- **远端只提供数据，不提供 UI**。不加载远端插件 bundle，不把远端 slot 接进来。
- **虚拟 ID 才是主键**：`multihost:<hostId>:<kind>:<rawId>`，会话为 `multihost:<hostId>:sess:<rawId>`。浏览器联邦层用虚拟 id 隔离会话身份，只在发往远端的协议边界还原裸 id、收到远端数据时再转回虚拟 id；裸 `workspaceId`/`sessionId` 在不同 Host 间会撞。
- **每主机状态归一**：每台 Host 的配置与运行时状态（快照、探活代际/待处理/失败退避、流跟踪、workspace baseline、兼容/归档诊断）由 `lib/host-state.js` 的每主机状态记录统一持有；`lib/peers.js` 只做编排与对外门面。
- **客户端半模块化**：`lib/client.js` 只做 chunk 装配与生命周期协调；业务按 `client.core/federation/control/bindings/ui/compat` 归属拆分，chunk 工厂无顶层副作用、依赖单向、状态单一归属（见 `docs/架构.md` §2.4、`docs/插件开发规范.md` §4.1）。
- **各 Host 独立并发与退避**。单台失败不得让 `/state` 整体失败，也不得影响其他 Host。

## 环境

| 项 | 值 |
| --- | --- |
| 宿主 | DSH Desktop（插件也支持 `dsh web`）。实际版本用下文的 runtime `bin.js --version` 现查；兼容范围只在 `package.json` 的 `engines.dsh`（`>=0.4.0-0`）声明。 |
| 自带运行时 | `$DSH_APP/../runtime`（Node 与 pnpm 随桌面版提供，具体版本现查；`DSH_APP` 指向 DSH Desktop 的 `resources/app`） |
| profile | `~/.dsh/profiles/desktop`，**由 Electron 独占**，CLI 无法管理 |
| 限制 | 不要从 agent shell 直接起 dsh 进程；部分环境会限制内存，自检用隔离实例的受控后台 job |

兼容性只有 `engines.dsh` 一处声明：文档不记宿主的具体版本号，常规升级（含 `-rc`）不产生文档改动，
宿主版本现查即可。只有出现不兼容时才调整这个范围，并同步更新 README 与本文件的引用。

## 命令

```sh
# 语法自检（无构建、无 tsc，语法错只会在加载时炸）
for f in lib/*.js; do node --check "$f" || break; done

# 客户端代码变化后重载窗口；宿主代码变化后重启 DSH Desktop

# 只读查看组合层（只能碰非 desktop profile）
# DSH_APP 指向 DSH Desktop 的 resources/app；下面的路径都由它推导，换机器只需改这一处。
DSH_APP="${DSH_APP:?先设置 DSH_APP 指向 resources/app}"
RT="$DSH_APP/../runtime"
export DSH_DESKTOP_NODE_EXECUTABLE="$DSH_APP/../../deepseek-harness"

# 宿主实际版本（兼容范围见 package.json 的 engines.dsh，文档不记死版本号）
$RT/bin/node "$DSH_APP/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" --version

$RT/bin/node "$DSH_APP/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" \
  --profile web --dump-config | grep -A4 'dsh-multihost'

# 打自己的路由（端口随机：ss -ltnp | grep deepseek-harness，或页面 console 里读 location.origin）
curl -i "http://127.0.0.1:<port>/dsh-multihost/api/state"
curl -i -X POST -H 'Origin: http://evil' "http://127.0.0.1:<port>/dsh-multihost/api/hosts"   # 期望 403

# 单测（node:test；不起真实 dsh，含模块导入冒烟、守卫、客户端与路由）
node --test test/*.test.js

# 安全验收（打真实实例；不传参数会自动找端口）。
scripts/security-check.sh 'http://127.0.0.1:<port>/?token=<token>'

# 打包
npm pack
```

`npm pack` 生成的 tgz 可直接在 DSH Desktop 插件页安装。

## 目录

```
lib/index.js     宿主半入口：config 校验、路由装配、生命周期
lib/config.js    注册表与缓存读写（0600、原子替换）
lib/guard.js     回环 + 同源栅栏（回环地址、Host、Origin、Sec-Fetch-Site、自定义头）
lib/identity.js  origin 归一化、hostId、虚拟 ID、远端 id 清洗、cwd → 工作区
lib/assets.js    远端会话级路由白名单（交付物卡片的 changes.summary / changes.diff / changes.open，以及 0.4.0 的 present.open）
lib/events.js    $events 转发桥（审批/提问的 waterfall；emit 帧不转发）
lib/open.js      本机打开器：远端 cwd → VS Code Remote-SSH URI（路径白名单）、远端 Web 地址 → 系统浏览器
lib/catalog.js   远端模型目录读取与缓存（models/catalog，旧端点回退）
lib/reading.js   远端 reading records：从 session/events 的 turn/end 推导已读/未读
lib/remote.js    令牌换 cookie、RPC 信封、session/list、分页、错误分类
lib/rpc.js       远端 RPC 白名单（/hosts/<id>/rpc 只放行这张表）
lib/timeline.js  时间线写通道转发（/hosts/<id>/timeline → 远端 /timeline/edit|locale）
lib/stream.js    Remote 流通道：workspace/follow 归档集、workspaceFiles/changes（SSE）、
                 双工 terminal/attach（send/close）、session/control 控制流、session/follow 历史流
lib/bridge.js    只读 WS 桥公共实现：握手/guard/帧上限/ping-pong/关闭收尾
lib/readonly.js  0.4.0 只读流白名单桥（/api/stream）：worktreeUi/follow、terminal/watch、
                 userQuestions/attachWait|watchTimeout、session/searchStream
lib/ws.js        WS 服务端握手校验（升级头/版本/key）与拒绝响应，七条 upgrade 路由共用
lib/control.js   session/control + sessionStatus/follow 只读 WS 桥（投影/已读状态）
lib/follow.js    session/follow 单向 WS 桥（计划预览的 opening snapshot）
lib/jobs.js      job/list + job/follow 单向 WS 桥（后台任务名册/输出，只读）
lib/forge.js     forgePanel/follow 单向 WS 桥（会话面板「环境」卡片：分支/工作树/变更请求）
lib/terminal.js  远端终端 WS 代理：浏览器 ↔ 本机 ↔ 远端 mux，端点白名单 + 帧转发
lib/host-state.js 每主机状态记录：配置、快照、探活代际/待处理/失败退避、流、workspace baseline、兼容/归档诊断
lib/probe.js     探活状态机与退避
lib/peers.js     每 Host 状态的调度编排、缓存协作与公开门面（状态归属见 `lib/host-state.js`）
lib/codes.js     错误码，前后端共用
lib/client.js    客户端半协调器/__ModuleLoader__ 入口：装配 chunk、依赖与生命周期
lib/client.core.js       客户端共享基础：身份/常量/i18n/传输/纯函数
lib/client.federation.js /state feed、主机状态、联邦快照/投影、工作区分组
lib/client.control.js    阅读/完成状态、远端状态覆盖、控制桥与帧
lib/client.bindings.js   远端 binding、会话槽位、联邦写操作
lib/client.ui.js         样式、目录/工作区选择器、设置页与代理 UI
lib/client.compat.js     官方 service/模型目录/浏览器兼容补丁
test/            node:test 单测
docs/            开发文档（需求基线、架构、插件规范、发布流程、远端终端），随仓库跟踪
```

客户端 chunks 是第三阶段目标布局，文件名与 loader 契约见 `docs/插件开发规范.md` §4.1，状态归属见 `docs/架构.md` §2.4。
新增文件前先想归属；`lib/index.js` 只做装配，不堆业务。

## dsh 插件契约

以下是会直接导致返工的部分（完整契约以本机安装的 `@deepseek-ai/*` 包为准）：

1. `sidebar.workspaces` 是 **single** slot 且被官方独占，**不能往里追加行**。本项目不注册该座位，
   把远端数据投影进官方 store（`workspaces.list.buildSnapshot` 追加组、
   `sessions.list.getSnapshot` 合并行），官方 UI 原样渲染。
   ⚠️ 不要退回自绘树：会丢官方菜单/拖拽/未读/派生面板，且每次宿主升级都要返工。
2. **宿主给路由兜了第一层鉴权**：`ctx.webServer.register` / `registerUpgrade`
   默认 `auth:'required'`（Host/Origin 栅栏 403 + 浏览器 cookie 401/503），匿名路由须显式
   `auth:'anonymous'`（本项目只有 `/dsh-multihost/api/health`）。`engines.dsh` 已限定 0.4.0+，本项目所有
   数据路由/升级都显式写 `auth:'required'`；同源/回环 guard 仍然自己写，作为第二层防御。
3. `/api` 不是 REST：`POST /api/<namespace>/<method>` + `{ args }`，流式走 WS `/api/remote.mux`。
   插件自己的双工通道用 `ctx.webServer.registerUpgrade`（已核实，证据见本机 `@deepseek-ai/dsh` 包的 `lib/*.js`）；
   反向方向本插件是 WS 服务端，服务端帧**不得加掩码**。
4. 客户端半走 `window.__ModuleLoader__.load({ id, chunk?, deps?, factory(require) })`，**不能出现 `import`/`export`**：
   入口 `lib/client.js` 只声明 `deps` 并同步 `require('./client.x.js')` 装配；chunks 与入口同在 `lib/`，
   文件名匹配 `client.[A-Za-z0-9][A-Za-z0-9._-]*.js`。chunk 工厂只在 `lib/` 内定义并返回 API，无顶层副作用，
   依赖与生命周期由入口接线。
   `react`、`react-dom`、`@deepseek-ai/dsh-client-ui-primitives` 是 baseline external，继续 `require('react')` 等，禁止打包进自己的 bundle。
5. 宿主半依赖用静态 `export const inject = [...]`，不要手动等 service。
6. 客户端半 patch `sessions.retain` / `retainScope` 前先核实本机
   `@deepseek-ai/*` 客户端包里的实现：`retainScope` 是
   `(id, source, facets, connected)` 四参，合成 `retention.info` 必须带
   `retainedFacets` / `connectionCount`（无连接时读取为 `undefined`，不是数值 `0`），且只有 `source === 'mainView'` 才能抢主视图
   （右栏 `sidebarView` 的 retain 也会进 patch，抢主视图会引发引用风暴）。
7. 会话作用域 slot（`scope: 'session'` / `'session-maybe'`）的条目本身不带会话筛选：
   `conversation.view` 的页签是全局 `conversationViews` 快照，只随 `slots.subscribe('conversation.view')`
   重算。因此第三方插件注册的会话页签会出现在远端会话里。dsh-multihost 在客户端读路径上
   临时过滤：`slots._core.entries/entriesOfSlot` 对远端主视图只保留 `@deepseek-ai/*` 与
   `dsh-multihost` 条目，并在 `uiSession.current` 切换远端态时对 session 作用域 slot
   `markDirty` + 同步 `flush()`，让官方派生缓存跟着重算。这是对官方内部形状（`_core.records`、
   `spec().scope`、`markDirty/flush`）的过渡依赖；形状变化时守卫降级，只影响远端会话的
   第三方 UI 隔离，不能阻断基础功能。上游若提供会话级可见性 API，改用它。
8. 0.3.0 的实验性「时间线」插件（`@deepseek-ai/dsh-timeline`）读路径走 `session/control`
   投影（key `timeline`），无需插件适配；写路径走 **Connection 命名通道**
   `/timeline/<method>`（`connection.rpc.call('/timeline', 'edit'|'locale', payload, signal)`，
   信封 `{type:'client-request', rpcId, method, payload}`，**payload 直接放、不是 payload.args**），
   只挂在远端 Host 自己：不拦截时远端会话的编辑会打到本机 Host 并报 `session "…" not found`。
   插件在客户端拦截 `edit`/`locale` 经 `/hosts/<id>/timeline` 转发（`lib/timeline.js`），
   只放行这两个方法且 `edit` 必须带本机快照里的 `sessionId`（见插件规范 §13.27）。
9. 远端 `$events`（0.3.0-rc.1 实测）：新的 answer 客户端连上时，远端网关会把所有
   pending 的 waterfall 事件重投一遍；官方客户端在事件流代际结束时 abort 全部 active
   控制器。插件浏览器侧 `openEvents`（`lib/client.control.js` 的 `startControlBridge`）因此按连接
   代际处理：`ready` 拿到 `clientId` 前的 waterfall 不派发；同一代际内按
   `hostId:eventId` 去重；事件流 `close` 时 abort 本代际仍未完成的 `dispatchWaterfall`。
   否则匿名提问卡（rc.1 旧版 `ask_user_question` 请求没有 `wait`/`callId`）每次重连多一张、
   旧卡永不回收，提交最新卡后 `PendingInteractionDomain` 回退显示旧卡（对话框不消失）。

10. 0.4.0 移除了 `session/page`：会话历史读 `session/events`（unary，`SessionPageRequest` →
    `{records, hasMore, cursor}`）；`session/projections` 返回联合形状
    `{kind:'sequenced', asOfSeq, values}` / `{kind:'migration-required', values}` / `null`，
    只有 `sequenced` 能拿 `asOfSeq` 对齐 cut。官方重新开始使用 `session/follow` 的
    `activate/assistantStream/maxMessages/turnWindow`，桥必须原样转发。
11. 0.4.0 工作区拥有默认环境：`workspace/follow` 的 baseline 带 `environments`，
    `WorkspaceView` 带 `defaultEnvironmentId`/`updatedAt`；客户端 `IWorkspaces` 新增
    `environments`、`unavailableDirectories`、`updateEnvironment`、`checkResources`。
    目录流座位有四个（新增 `workspace.dialogs.directoryFlow`，编辑工作区对话框的
    「添加文件夹」；空着时不显示按钮）；工作区菜单 action 是 `workspace.edit`，
    编辑对话框的错误按 `WorkspaceCommandError.rpcError.code` 分支
    （`workspace/environment-resources-invalid` / `workspace/environment-not-found`）。
    插件把远端默认环境以虚拟 `multihost:<hostId>:env:<rawEnvId>` 并进这些可观察源，
    并代理 `workspace/updateEnvironment`（用户点保存）与只读 `workspace/checkResources`。
12. 0.4.0 的六个 `workspaceFiles` RPC 全部改为
    `(sessionId, WorkspaceLocation {path, hostId?}, ...)`，wire 第一参仍叫
    `workspaceFileScopeId`；`location.hostId` 是远端 Host 内部的执行主机 ID，不是 multihost
    peer hostId，不能还原或改写。`workspaceFiles/changes` 的 SSE 参数同样带 `location`；
    `readBytes` 仍是 multipart 附件（`data` 字段）。
    0.4.0 新增 `/api/present.open?sessionId=&seq=&index=`（GET 列应用、POST 在 Host 打开）
    与无会话的 `/api/present.host`；插件只按已有 `changes.open` 白名单方式代理
    `present.open`（用户显式点击），`present.host` 仍反映本机能力。
13. 0.4.0 的官方工作树 UI（`dsh-client-ui-worktree`）用 `worktreeUi/*` RPC：
    `follow` 是只读流，其余为 unary（`requestWorktree/cancelWorktree/stopCreation/
    retryWorktree/restoreWorktree/continueInProject/revisit/worktreeBases/worktreeCleanup`）；
    新会话选项与创建卡片、会话行悬浮卡（`projectionValues.sessionWorktree`）都靠它。
    0.4.0 新增只读流 `terminal/watch`、`userQuestions/attachWait`、`userQuestions/watchTimeout`
    （后两者的 wire 归属参数是 `agentId`），以及 `userQuestions/holdTimeout` unary；
    `session/searchStream` 是流式会话内容搜索，请求无 sessionId，插件把本机与在线远端的
    同一流合并后再发一个聚合 `done`。这些只读流统一走 `/api/stream` 的严格白名单桥。
14. 0.4.0 的合成 Session 面要补齐 `ISession` 新方法 `workingDirectory()`、
    `executionWorkingDirectory()`、`resumeQueue()`（`session/resumeQueue` unary）；
    `beginSubmission` 的 `onAccept` 在 Host 接受 prompt 时恰好调用一次（收据或 Inbox 行先到），
    `SessionSnapshot` 可带 `cwd`。会话列表行要保留 `projections.values` 作为
    `projectionValues`（不只子代理行），否则未打开远端会话的 `sessionWorktree` 悬浮行和
    模式标签读不到投影。
15. 0.4.0 的 Cordis 关联服务键名改为 `:`（`uiSession:sessionStatus`、`remote:<namespace>`、
    `connection:authentication`）；属性访问仍是 `ctx.uiSession.sessionStatus`。当前运行时
    仍兼容旧 `.` 键但会在破坏性发布移除，插件已改用 `:`。

写任何 dsh API 之前，先在本机 `@deepseek-ai/*` 包的 `README.zh.md` 或 `lib/*.js` 里核实，别凭记忆。

## 代码风格

- ESM，`node:` 前缀导入内置模块；两空格缩进；单引号；保留分号。
- 侧栏是官方 UI，样式一律用 `--dsw-*` token；设置页/自绘组件用 `dshp-*` 类名，**禁止复制** `koUx-W_*` / `hP3ldq_*` 这类官方构建期哈希类名。
- 零第三方依赖是目标。要 cookie jar 就写二十行，不拉 `tough-cookie`；新增依赖必须先问。
- 宿主半日志只用 `ctx.logger`，前缀 `[multihost]`；客户端半没有 `ctx.logger`，用 `console.info/warn/error`。两半都禁止 `console.log`。
- 面向用户的文案走 `ctx.locale.register(ns, { zh, en })`，不把中文硬编码进渲染函数。
- 错误码集中在 `lib/codes.js`，前后端共用；响应统一 `{ ok: false, code, message, hostId? }`。
- 凡不同部署可能取不同值的，都做成 `Config` 字段；当前配置在 `lib/index.js` 的
  `normalizeConfig(raw)` 里归一（默认值/范围写在那里），尚未接 Schemastery schema
  （与官方约定有差距，待对齐；见 `docs/插件开发规范.md` §3.1）。

示例（宿主半注册一条路由）：

```js
export const inject = ['webServer']

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-multihost/api/state',
    auth: 'required',
    handler: (req, res) => handleState(ctx, req, res),
  }), 'multihost: state route')
}
```

## 提交信息

- 主题一行：`type(scope): 一句话说清改了什么`，不超过 50 字，写结果，不写现象和排查过程。
- 正文只在「为什么」不明显时写，最多 3 行。
- **不写**：绝对路径、主机名、令牌、会话 id；测试命令与通过条数；文件清单；复现步骤。
- 示例：`fix(picker): 按输入框路径登记工作区`、`feat(federation): 子代理目录接入原生面板`。

## 发布

发布与 Release Notes 硬规则：

- `master` 只接受 `dev` 的 `--no-ff` 合并，不直接提交；发布走 `release/v<version>` 短分支。
- 版本号在同一个提交里同步 `package.json` 与 `package-lock.json`。
- tag、Release 标题、本地生成的 `dist/RELEASE_NOTES-v<version>.md` 三处版本号一致；正文不加 H1。

## 自检闭环

```sh
# 1) 用可写的隔离 DSH_HOME 启动 web 实例；不要写 ~/.dsh（当前 sandbox 会 EROFS）。
#    用受控后台 job 运行，不要用 shell `&`（命令结束会被回收）。
#    DSH_APP 指向 DSH Desktop 的 resources/app；脚本会自动推导 node 与 dsh CLI。
#    首次会自动从 $DSH_HOME/profiles/desktop 复制出 pb-test（DSH_TEST_PROFILE 可改 profile 名）。
DSH_APP="${DSH_APP:?先设置 DSH_APP 指向 resources/app}" \
  DSH_HOME="$PWD/.tmp/dsh-home" DSH_TEST_PORT=3103 scripts/dev-server.sh

# 2) 自动验收：登录 → 截图侧栏 → 展开远端组 → 点开会话 → 再截图 → 断言
node scripts/ui-check.mjs --quick   # 日常：不建会话、不发消息、不调真模型（约 40s）
node scripts/ui-check.mjs           # 发布前全量：远端新建会话 + 真模型回复 + 终端/工作区/计划预览等（≤180s）
node scripts/panel-check.mjs        # 派生面板：远端文档预览 + 自动化任务页 + 官方会话面板分栏
                                    # + 子代理目录（标题/用量/耗时、点开子会话）
```

- `ui-check` / `panel-check` 需要 `puppeteer-core`：装到本地 `node_modules`，或用
  `DSH_TEST_PUPPETEER` 指向已安装的包目录；浏览器从 PATH 找，或用 `DSH_TEST_CHROME` 指定。
  远端登记目录默认 `/tmp`，可用 `DSH_TEST_REMOTE_CWD` 指定一个已存在的目录。
- 验证「官方 VS Code 项」时，dev-server 与 ui-check 都带 `DSH_TEST_SHIMS=1`：
  dev-server 会生成假 `code` / `xdg-open`，ui-check 断言 `xdg-open` 收到
  `vscode://vscode-remote/ssh-remote+<主机名>/<cwd>`；不带该变量时这一节跳过，
  不会真的弹 VS Code。

- 测试 profile 需要登录态/远端凭据时，从 `~/.dsh` 复制 `.credentials.yaml`、
  `dsh-multihost.json`、`*-cache.json`（以及需要的 `sessions/`、`storages/`）到隔离 `DSH_HOME`；
  这些文件不得入库，也不要把 token 写进日志或结论。
- 测试 profile 若与本机运行中的 GUI 争端口，移除会抢端口的 bundle（例如 `billion-context`），
  不要停用户正在用的实例。

- 产物默认在 `.tmp/`（`DSH_TEST_OUT` 可覆盖）：`ui-*.png`、`ui-check.json`；`panel-check` 另出
  `panel-check.json`、`panel-preview.png`。
- 断言包含：工作区行 / 会话行数量、会话行缩进、远端标签、正文消息数、console error 必须为 0。
  远端业务拒绝（`remoteCode` 非 `gateway/*`）被 `/hosts/<id>/rpc` 映射成 502 时，自检按
  `apiErrors` 响应体认领并记入 `knownWarnings`，不算页面报错；其余 502 仍失败。
- **改完必须自己看图**（Read 图片），确认视觉与原生一致，再决定下一步。
- 宿主半改动要重启 `dev-server.sh`；客户端改动刷新页面即可（脚本每次新开页面）。
- `dev-server.sh` 每次启动会把测试 profile 的 `node_modules/dsh-multihost` 软链重指到**当前工作树**；
  没有这一步，复制来的 profile 会去加载主检出，自检绿了也没验证本次改动。

## 边界

**总是**

- 改完先跑自检闭环（见上）：`node --check`、`node --test`、`node scripts/ui-check.mjs`。
- 用户装的那份 DSH Desktop 只在**功能整体验证通过后**才让他重启；在此之前用 `dev-server.sh` 的隔离实例自测。
- 新核实的 dsh 契约补进本文件「dsh 插件契约」一节。

**先问**

- 新增 slot、遮蔽或替换官方 UI（尤其 `sidebar.workspaces`）。
- 引入第三方依赖。

**绝不**

- 提交令牌、cookie、证书私钥。
- 把令牌写进日志、错误 message 或任何响应体。
- 做白名单外的转发、任意 WS 帧转发。
- 任何跨机写操作——**只有用户显式触发时例外**：
  - 终端：亲手打开右侧栏终端标签，经 `lib/terminal.js` 代理 `terminal/attach|retain`。
    没有后台写入、没有自动执行，端点白名单之外一律拒绝。
  - 后台任务终止：用户在任务列表里亲手点「终止」，经 `/hosts/<id>/rpc` 的 `job/kill` 放行；
    名册与输出（`job/list` / `job/follow`）是只读流，走 `lib/jobs.js`。
  - 时间线编辑：用户在时间线面板亲手操作（任务勾选/暂停继续/标注/导入导出/删除/优先级），
    经 `/hosts/<id>/timeline` 转发远端 `/timeline/edit`；`locale` 只同步浏览器语言。
  - 工作区目录编辑：用户在工作区编辑对话框亲手保存目录列表，经 `/hosts/<id>/rpc` 的
    `workspace/updateEnvironment` 转发（只读 `checkResources` 只用于告警）。
  - 工作树动作：用户在新会话页勾选/改基准/取消/重试/恢复/在项目目录继续，经
    `worktreeUi/*` 转发；没有后台自动工作树创建。
  - 声明文件打开：用户在声明文件卡片上亲手点开，经 `/dsh-multihost/api/asset` 代理
    `present.open`（与 `changes.open` 同口径，只做用户显式动作）。
- 自动化任务只显示本机任务：不代理 `schedule/*`，不展示、改期或删除远端定时任务。
