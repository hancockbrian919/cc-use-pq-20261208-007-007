# 创客订单池性能实验室

提供独立数字创业者查看应用场景需求的本地订单池，并以真实 Chromium 对发布物进行性能验收。目录由确定性规则生成，包含虚构的示例订单。

## 运行方式

使用 Node.js 22.23.4 和锁定的 npm 依赖，Chromium 1194 的路径见 `src/lab/browser.js`。实验服务仅监听临时的本机回环地址。

- `npm test` 运行目录、构建、服务、报告和实际浏览器测试。
- `npm run build` 在 dist/split 中生成拆包发布物。
- `node src/cli.js serve` 启动已构建的页面并显示本地访问地址。
- `npm run acceptance` 按相同的冷访问工况对比单包与拆包后的页面。
- `npm run audit:large` 使用 `fixtures/large-stream.json` 的移动端 5 倍 CPU 工况验收连续输入、分页与一万订单首屏传输。
- `node src/cli.js audit --variant split --config fixtures/mobile.json` 使用指定移动端工况验收拆包产物。
- `node src/cli.js review --report reports/<id>/report.json` 回读报告核对证据及预算，附加 `--config` 参数可按新预算重新计算判定。
- `node src/cli.js stream-compare --baseline <改造前构建目录> --candidate dist/split --config fixtures/large-stream.json` 用同一套连续输入脚本和固定 CPU/视窗，对两个发布物逐样本对比长任务阻塞与最后一次操作到可见结果的时延。

构建目录是不可变的。修改源码后，通过 `--output` 指定新的目录，原目录仅允许内容一致的重复构建。每份完整报告保存于独立目录，含浏览器资源记录及 HTTP 历史。预算超限返回退出码 2，运行失败返回退出码 1。只有完整的样本集合会形成报告。

## 大目录与连续输入

订单规则（筛选、排序、汇总、比选）仍是 `src/market/catalog.js` 中同一套纯函数，单元测试与实验室服务共用。页面不再一次性下载完整目录：`src/lab/server.js` 提供 `/api/catalog`，由服务端对完整合成目录执行相同的筛选/排序/汇总后只返回当前 30 条分页；翻页、页数与总金额都来自同一次查询响应，绝不在已展示的一页内筛选，也不要求先加载完整目录。`/api/orders` 全量接口保留给既有目录核对与测试。

页面侧 `src/market/controller.js` 为每次条件或翻页操作分配单调递增的世代号，并中止上一个在途请求；只有最新世代的响应会原子提交（卡片、汇总、页码一起更新），迟到或被取消的工作不能回写后来的筛选结果。行业/技能/排序/开放选项的 `change` 即时发起查询（世代与中止机制保证连续切换安全、最后一次输入决定可见状态），搜索与最长工期的连续输入以短防抖合并；每次编辑都立即更新状态反馈。“应用筛选”提交保持即时执行与原有 `filter-start/filter-ready` 标记和单次筛选验收。比选保存订单快照，切换条件、翻页后仍可参与比选，上限与关闭订单规则不变。小目录走同一接口与交互，行为与规则保持一致。

`fixtures/large-stream.json` 定义三类真实 Chromium 工况，均固定 `cpuRate: 5` 与 390×844 视窗：`stream-small`（240 单，小型目录）、`stream-near-limit`（12000 单，接近生成上限）执行同一套十步连续修改（行业、最长工期、排序反复切换）后连续翻页三页，并在改条件前先选一条订单、结束后核对其比选；`first-screen-10k`（10000 单）保留单次筛选验收并核对首屏总传输。`src/lab/stream.js` 的脚本同时兼容新控制器页面与改造前的旧页面（旧页面按其原有提交手势逐次应用），因此 `stream-compare` 可以对改造前后的同等输入给出实测对比。改造前构建可用基线提交生成：

```sh
git worktree add --detach /tmp/market-baseline a3c17e9
ln -sfn /workspace/node_modules /tmp/market-baseline/node_modules
node /tmp/market-baseline/src/cli.js build --output /tmp/market-baseline/dist/split
node src/cli.js build --output dist/split
node src/cli.js stream-compare --baseline /tmp/market-baseline/dist/split \
  --candidate /workspace/dist/split --config fixtures/large-stream.json
```

### 本次实测结果（容器内 Chromium 141，固定 CPU ×5、390×844，禁用缓存）

`npm run audit:large`（报告 `reports/bdca81e3-*/report.json`，预算见 `fixtures/large-stream.json`）全部通过：

| 工况 | 订单数 | 最后操作→可见 p90（预算 500） | 流阶段阻塞（两样本最大） | 全阶段阻塞 p90（预算 400ms） | 首屏总传输 p90（预算 700000） |
| --- | --- | --- | --- | --- | --- |
| stream-small | 240 | 29.2ms | 15ms（仅 1 个 65ms 长任务） | 50ms | 9691 字节 |
| stream-near-limit | 12000 | 29.5ms | 0ms | 49ms | 9717 字节 |
| first-screen-10k（单次筛选） | 10000 | filter 30.7ms（预算 1500） | — | 17ms | 11064 字节 |

`stream-compare` 以同一套十步连续输入与分页脚本对比基线提交 `a3c17e9` 的拆包构建与改造后构建（产物在 `reports/stream-compare/850802b5-*/`）：240 单最后操作时延 p90 51.9→30.6ms，12000 单 54.4→33.5ms，两个目录的流阶段阻塞均为 0；12000 单首屏传输（同一带 gzip 的实验服务口径）186667→9717 字节。改造前原始服务直接下发未压缩全量 JSON，10000 单首屏实际总传输为 1877543 字节（约为 700000 预算的 2.7 倍，证据见同目录 `original-stack-baseline-probe.json`）；改造后改为分页查询，10000 单首屏约 11KB。时间绝对值随宿主变化，应以同一命令在目标设备上的对比观测为准。

## 性能指标

每个样本使用新的浏览器上下文并禁用缓存。浏览器应用场景定义的 CPU 倍率、网络时延、带宽和视窗配置。根据合成目录核验首屏内容及后续筛选、详情、比选的实际结果。通过性能标记、资源计时、导航计时及长任务采集真实数据。传输大小包含网络开销，另记录编码和解码后的资源体大小。资源按请求开始时间归入对应操作阶段。长任务的阻塞时长为超过 50 毫秒的部分。启动时间为导航起点至首屏准备完成，交互时长取对应操作的开始和完成标记之差。分位预算使用最近排名的 p90，小样本时等于最大观测值。

构建资源指标中，初始 gzip 大小包含入口及其传递静态脚本依赖，脚本总量包含全部输出脚本。动态块应在实际调起相应页面能力时才请求。单包和拆包发布物来自相同源码。V8 脚本覆盖范围以 UTF-16 代码单元记录，交互阶段累积去重。每份报告保留实际构建标识、浏览器版本与所用场景。时间测量受宿主设备影响，应对比实际观测数据。
