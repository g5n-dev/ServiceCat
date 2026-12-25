# 工作台按路由加载与回归

## 哪些代码会一起加载

[路由表](../web/workspacePages.ts)直接进入对应页面。主入口保留导航、权限和页面加载状态。访问智能体、意图或策略页面时无需请求流程画布。客户界面及其麦克风、播放依赖按角色载入。管理员端使用语音功能时可独立加载共享的语音实现。动态导入负责减少下载，权限仍由服务端检查。

[智能体](../web/Agents.tsx)、[意图](../web/Intents.tsx)、[策略](../web/Policies.tsx)、[发布](../web/Deployment.tsx)、[流程](../web/FlowStudio.tsx)和[能力](../web/Capabilities.tsx)拥有各自的编辑行为。共享控件统一处理详情关闭时返回列表或上一来源，保留原来的哈希链接。

[业务操作](../web/Executions.tsx)、[追踪](../web/Trace.tsx)和[评估](../web/Evaluations.tsx)有三个独立入口。普通追踪不加载会话 APM 和回放，打开 APM 时也不再创建事件列表。操作和追踪使用相同的[访问记录](../web/operationRoute.ts)，客户姓名、订单号等搜索词仅保存在当前标签页的内存中，退出后清空。任务列表按筛选条件同时计算各组数量和行，空搜索不读取工具参数，端侧回执编号仅对管理员可查。

## 生产包对照

使用同一份锁文件依赖，在独立目录分别构建提交 `89493ee` 与 `1fc6f97`。工具版本为 Node 24.22.3 和 Vite 8.4.2。[原始读数](benchmarks/route-loading.json)列出每个入口引用的文件和字节数。表中为产物经过代码压缩、未做 HTTP 压缩时的 JS 文件大小。主入口包含其静态依赖。各页面的单独增量假设工作台主入口已加载，其他页面均未缓存。多页面之间还有共享模块，各行不可简单相加。

| 首次打开 | 原 JS 字节 | 新 JS 字节 | 减少 |
| --- | ---: | ---: | ---: |
| 主入口 | 728,773 | 679,971 | 6.7% |
| 智能体 | 419,251 | 27,676 | 93.4% |
| 意图 | 419,251 | 46,985 | 88.8% |
| 策略 | 419,251 | 14,064 | 96.6% |
| 版本发布 | 419,251 | 22,473 | 94.6% |
| 流程编排 | 419,251 | 278,210 | 33.6% |
| 能力中心 | 419,251 | 63,947 | 84.7% |
| 普通追踪 | 98,947 | 17,920 | 81.9% |
| 业务操作 | 98,947 | 46,590 | 52.9% |
| 测试评估 | 98,947 | 25,240 | 74.5% |

例如全冷启动直接打开智能体，主入口加页面 JS 从 1,148,024 降至 707,647 字节，减少约 38.4%。首屏还受样式、图片、API、设备性能与网络影响。首次打开回放或 APM 会新增动态模块请求。表中没有测量交互耗时。

## 验证方法

在两个版本的独立工作目录分别运行 `npm ci` 和 `npx vite build --manifest`。使用以下命令读取每个入口的静态依赖，按文件名去重，跳过动态子页面。旧版本使用 Studio 和 Operations 两个入口。

```sh
node --input-type=module <<'NODE'
import { readFileSync, statSync } from 'node:fs'
const manifest = JSON.parse(readFileSync('dist/.vite/manifest.json', 'utf8'))
function files(key, result = new Set()) {
  const { file, imports = [] } = manifest[key]
  if (result.has(file)) return result
  result.add(file)
  for (const dependency of imports) files(dependency, result)
  return result
}
const base = files('index.html')
const entries = 'Studio Operations Agents Intents Policies Deployment FlowStudio Capabilities Trace Executions Evaluations'
for (const key of ['index.html', ...entries.split(' ').map(name => 'web/' + name + '.tsx')]) {
  if (!manifest[key]) continue
  const js = [...files(key)].filter(f => f.endsWith('.js') && (key === 'index.html' || !base.has(f)))
  console.log(key, js.reduce((sum, f) => sum + statSync('dist/' + f).size, 0))
}
NODE
```

在当前版本运行以下回归。浏览器场景使用临时租户和本机生产构建，检查实际网络请求、详情直达、搜索条件恢复、回退、焦点、语言和窄屏。

```sh
npx tsx --test tests/execution-list.test.ts
PW_CHANNEL=chromium npm run e2e -- tests/workspace-lazy.spec.ts tests/operations-links.spec.ts tests/studio-navigation.spec.ts tests/turn-drilldown.spec.ts tests/session-apm.spec.ts tests/workspace-menu.spec.ts tests/preferences.spec.ts
```

另有一处在旧版本上独立复现的主题回归。自动优化 SVG 时丢失了 `:target` 样式及对应的颜色锚点，四个主题实际渲染成同一种颜色。提交 `714b6ef` 从仓库原始版本恢复这些定义。主题回归测试对 SVG 和画布分别取样，核对四套配色、耳麦和跨标签页同步。
