<div align="center">

# 诗签 · Shiqian

**每天替你写一首小诗，按真人的节奏提交到 GitHub。**

不装 Node、不装 Git、不配 Actions —— 一个 exe 加内置运行时，双击就跑，开机自启，全年无人值守。

![platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D6?logo=windows&logoColor=white)
![runtime](https://img.shields.io/badge/runtime-Node%20%E5%B7%B2%E5%86%85%E7%BD%AE-339933?logo=node.js&logoColor=white)
![deps](https://img.shields.io/badge/dependencies-0-brightgreen)
![tests](https://img.shields.io/badge/selftest-70%20passed-success)
![license](https://img.shields.io/badge/license-MIT-blue)

[快速开始](#快速开始) · [它是怎么工作的](#它是怎么工作的) · [配置](#配置) · [常见问题](#常见问题)

</div>

![面板](docs/panel.png)

> 截图是演示数据；面板、月历、日志都在同一个页面里，不用外网资源。

---

## 为什么会有这个东西

连续几年的贡献图，最不好看的不是没有绿点，而是**绿点长得太像程序干的**：每天深夜集中一串、数量整齐、周末也不休息。

诗签不追求「刷满」，它做的是把一件小事塞进真实的作息里：

- 早上、下午、深夜都可能写，但**不会在半夜补一堆**；
- 一天可能 1 次、4 次，也可能**整天不写**；
- 每年还会随机出现两段「年假」，连着三五天一个格子都没有；
- 每次提交的内容是一首**新写的诗**，不是一个 `update` 提交信息。

一年下来，它是加班和休息交替的样子，不是一排整齐的色卡。

## 特性

| 特性 | 说明 |
| --- | --- |
| **拟人节奏** | 日均次数、零提交占比、周末减量、单日上限都可调；种子固定，同一套参数永远算出同样的日程 |
| **真实时间** | 提交落在 09:00–23:30 的随机时刻，`GIT_AUTHOR_DATE` / `GIT_COMMITTER_DATE` 都按当天真实时间写入 |
| **自动补交** | 关机、睡眠、断网错过的，下次上线补最近几天（默认 3 天），补的也是「当天该有的样子」 |
| **AI 写诗，写不出就集句** | 先让模型只回一段严格 JSON（标题 + 四句），结构不合规驳回重写；三次不成就换内置唐宋名句集句，**永远不会空手** |
| **零依赖** | 没有 npm 包、没有构建链，源码就是能跑的源码；面板是单个 HTML 文件 |
| **本机保管密钥** | 令牌与 API Key 用 Windows DPAPI 加密，只有当前系统用户能解开，面板与日志都不回显 |
| **离线自测** | 70 项自测内置模拟 GitHub 与模拟 AI，不需要网络也不会真的提交 |

## 快速开始

### 方式一：下载便携版（推荐）

1. 下载 [诗签-便携版.zip](https://github.com/PNDSpnds/Poem/releases)（约 37 MB），解压到任意目录（例如 `D:\诗签`）；
2. 双击 `诗签.exe`：托盘出现图标，浏览器自动打开面板；
3. 面板里填三项：**仓库**（`用户名/仓库名`）、**提交邮箱**（GitHub 账号已验证的那个）、**访问令牌**，点「测试仓库」确认能读写后保存；
4. 想用 AI 写诗就再填接口地址、模型、API Key；不填也能跑，走内置集句；
5. 托盘右键「开机自启」，之后就不用管了。

> 在 Win11 上，托盘图标默认收在任务栏右下角的 `^` 里；想让它常驻，把它拖到任务栏，或者到「其他系统托盘图标」里打开。
> 以后再双击 `诗签.exe` 只会打开面板，不会再起一个服务。

### 方式二：从源码跑

```powershell
git clone https://github.com/PNDSpnds/Poem.git   # 换成你自己的仓库地址
cd Poem
node src\app.js            # 面板 http://127.0.0.1:17860
node src\app.js --hidden --port 17860   # 不打印、指定端口
```

需要 Node 18+（开发时用的是 26.x）。首次运行会在 `data\` 下生成配置，面板里填完保存即可。

### 方式三：打包成便携版

```powershell
powershell -ExecutionPolicy Bypass -File build\build.ps1 -Zip
```

脚本会：复制 Node 运行时 → 用系统自带 `csc.exe` 编译托盘启动器 → 跑自测 → 生成 `dist\` 与 `诗签-便携版.zip`。
打包机需要 .NET Framework 4.x（Windows 自带）和一个 Node 可执行文件（默认找 `%USERPROFILE%\node\node-v26.13.1-win-x64\node.exe`，找不到退回 PATH）。

## 它是怎么工作的

```mermaid
flowchart LR
  A["托盘启动器<br/>诗签.exe"] -->|拉起并守护| B["后台服务<br/>运行时/node.exe"]
  B --> C{"到点了吗"}
  C -->|否| B
  C -->|是| D["取当天的计划<br/>种子 + 日期 → 确定性"]
  D --> E{"今天是休息日?"}
  E -->|是| B
  E -->|有安排| F["AI 写诗<br/>失败降级内置集句"]
  F --> G["GitHub Git Data API<br/>blob → tree → commit → ref"]
  G --> H["2026/12/2026-12-11.md"]
  G -->|失败| I["重试 3 次<br/>日志 + 托盘提示"]
```

每天的计划由「种子 + 日期」算出来，所以：

- 同一天无论被算多少次（面板预览、补交、重启），结果完全一致；
- 改一次节奏参数，整年的日程会**整体重排**，但依然可复现；
- 不需要把计划存盘，也就不存在「配置和数据对不上」的问题。

提交用的是 **Git Data API**（blob / tree / commit / ref 四步），不是本地 `git`：

- 能精确控制作者与提交者的时间，落到「当天那个时刻」；
- 仓库是空的也能一次性初始化；
- 两个人同时对同一分支写入时，第二次会自动重试，不会把文件冲掉。

写进仓库的样子：

```markdown
## 20:55

> 《雪夜茶烟》
>
> 一盏清烟绕竹栏
> 半窗灯火夜将阑
> 炉边小坐听风落
> 雪满空庭不问寒
```

文件按 `年/月/日期.md` 归档，同一天多次提交追加在同一个文件里，每条前带 `HH:MM`。

## 配置

面板里能改的都在这里；也可以直接改 `data\config.json`（改完重启服务）。

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `github.repo` | — | `用户名/仓库名`，必须是自己的、**非 fork** 的仓库 |
| `github.branch` | 空 | 留空用仓库默认分支；也可以填 `gh-pages` |
| `github.authorName` | — | 提交里的显示名，一般填 GitHub 昵称 |
| `github.authorEmail` | — | **必须是账号里已验证的邮箱**，否则格子不算到你头上 |
| `ai.enabled` | `true` | 关掉就只用内置集句 |
| `ai.baseUrl` | `https://api.deepseek.com` | 任何 OpenAI 兼容接口都行（`/chat/completions` 会自动拼） |
| `ai.model` | `deepseek-flash` | 模型名 |
| `ai.maxTokens` | `1600` | 见下方「AI 预算」 |
| `ai.effort` | `low` | 思考档位，省一半思考时间 |
| `ai.timeoutMs` | `60000` | 单次请求超时 |
| `network.proxy` | 空 | 形如 `http://127.0.0.1:7890`，同时用于 GitHub 与 AI |
| `rhythm.mean` | `2.3` | 日均提交次数（把 0 次的天也算进去） |
| `rhythm.zeroRatio` | `0.1` | 完全不提交的天数占比 |
| `rhythm.weekendFactor` | `0.6` | 周末提交量系数 |
| `rhythm.weekendZeroBoost` | `1.8` | 周末更容易一整天不写 |
| `rhythm.cap` | `8` | 单日上限，防止某天炸出一片深绿 |
| `rhythm.windowStart` / `windowEnd` | `09:00` / `23:30` | 一天里可能提交的时间窗 |
| `rhythm.vacationPerYear` | `2` | 每年几段连续空白（假装休假） |
| `rhythm.vacationMin` / `vacationMax` | `3` / `7` | 每段几天 |
| `rhythm.maxMakeupDays` | `3` | 关机后最多回溯补几天 |
| `app.port` | `17860` | 面板端口 |
| `app.lan` | `false` | 是否允许局域网访问（默认只听 127.0.0.1，Windows 不会弹防火墙） |
| `app.autoStart` | `false` | 开机自启（托盘右键切换，写入启动文件夹） |

## AI 预算：为什么是 1600，而不是 500

现在的模型大多先「想」再「写」，**思考过程也计入 `max_tokens`**。给它 500 时会发生这种事：

```
finish_reason = length      # 预算被思考用光
content       = ""          # 正文一个字都没有
reasoning     = 500 tokens  # 全在自言自语
```

老版本会退回到「拿 `reasoning_content` 当作品」，于是仓库里出现的是思考碎片，而不是诗。现在：

1. 只认 `content`，`reasoning_content` 永远不当作诗；
2. 正文为空时，把预算翻倍重试一次（最高 4000）；
3. 仍然拿不到，就换内置集句 —— **提交不会因为 AI 而中断**。

生成 → 结构检查（四句、五言或七言、标题 2–8 字）→ 不合格就把问题清单发回让模型改，最多三轮。这三步是分开的：模型只负责写，结构由代码判定。

## 目录结构

```
src/                 源码（零依赖，直接可跑）
  app.js             入口、单实例探测、参数解析
  config.js          默认配置、DPAPI 密钥存取、就绪判断、旧数据迁移
  plan.js            年度节奏（种子确定性，可复现）
  poetry.js          内置诗库 + AI 生成/校验 + Markdown 拼装
  github.js          Git Data API 提交（blob/tree/commit/ref）
  engine.js          调度、补交、状态统计
  server.js          本地 HTTP 服务与 JSON API
  ui/dashboard.html  面板（单文件，无外网资源）
  selftest.js        离线自测（模拟 GitHub + 模拟 AI）
build/
  launcher.cs        托盘启动器（C# 5，用系统自带 csc 编译，无需 Visual Studio）
  build.ps1          一键打包：复制运行时 → 编译 → 自测 → 出 zip
  icon.ico           图标（16/24/32/48/64/128/256）
tools/make-icon.js   图标生成脚本（纯 Node 手写 PNG/ICO，无第三方库）
docs/
  panel.png          README 截图
  使用说明.txt        随包分发的说明
```

打包后的 `dist\`：

```
诗签.exe            托盘启动器：单实例、守护服务、开机自启
运行时\node.exe      内置 Node，目标机器不用装任何东西
app\                服务与面板代码
data\               首次运行生成：config.json / secret.json / state.json / logs
使用说明.txt
```

## 开发

```powershell
# 离线自测：不需要网络，不会真的提交（70 项）
node src\selftest.js

# 打包：复制运行时 → 编译启动器 → 跑一遍打包后自测
powershell -ExecutionPolicy Bypass -File build\build.ps1

# 跳过自测，并一并生成 zip
powershell -ExecutionPolicy Bypass -File build\build.ps1 -SkipTest -Zip
```

自测覆盖：节奏可复现、补交与去重、GitHub 模拟（含空仓库初始化、同分支并发 409 重试）、AI 结构校验与预算翻倍、密钥不泄露、面板 API 的失败路径。

几个实现上的取舍：

- **不用 GitHub Actions**：Actions 的 cron 是 UTC，且高峰期会排队、时间点集中在整点，很像机器；本地跑才是真实作息，也不占 Actions 分钟。
- **不用本地 git**：`Git Data API` 能同时控制 author/committer 时间，且不依赖用户机器上有没有装 Git。
- **计划不落盘**：种子算出来的日程永远可复现，省掉一份可能和配置对不上的状态。

## 接口

面板用的就是这些，方便你接自己的监控或脚本：

| 路径 | 作用 |
| --- | --- |
| `GET /` | 面板 |
| `GET /health` | 存活检查（`{"ok":true}`） |
| `GET /api/status` | 今日计划 / 已写 / 月历 / 累计 / 日志 / 阻塞项 |
| `GET /api/config` | 配置（密钥只回「已设置」，不回明文） |
| `POST /api/config` | 保存配置（可带 `secrets.ghToken` / `secrets.aiKey`） |
| `POST /api/test-github` `POST /api/test-ai` | 连通性测试，支持先测再存 |
| `POST /api/run-now` `POST /api/pause` `POST /api/makeup` | 立刻写一首 / 暂停 / 补交 |
| `POST /api/preview` | 某年某月的计划格子 |

## 常见问题

**提交成功了，可是格子没变绿？**

四个条件缺一不可：

1. 提交邮箱是账号里**已验证**的邮箱；
2. 仓库**不是 fork**；
3. 提交在**默认分支**或 `gh-pages` 上；
4. 私有仓库要在 GitHub 设置里勾选 *Include private contributions on my profile*。

面板的「测试仓库」会顺带检查第 2、3 条，其余两条只能你自己确认。

**托盘图标找不到？**

Win11 默认把新图标收进 `^` 里。点开 `^` → 把图标拖到任务栏即可常驻；也可以在「设置 → 个性化 → 任务栏 → 其他系统托盘图标」里打开。

**弹出「是否允许 Node.js 访问网络」？**

默认 `app.lan = false`，只监听 `127.0.0.1`，不会弹。只有你把它改成 `true`（想让手机看面板）时才会弹一次，允许即可。

**换了台电脑，令牌要重填？**

要。密钥用 DPAPI 绑定当前 Windows 用户加密，换机器或换用户都解不开 —— 这是故意的，`data\secret.json` 泄露也没用。配置本身可以整个拷贝。

**会不会被 GitHub 判定为异常？**

它走的是公开 API，一次一个 commit，时间和内容都正常，没有并发刷写；节奏默认也克制（日均 2.3 次、有休息日）。把 `rhythm.mean` 调到 10 以上，就既不像人也不礼貌了。

**和 GitHub Actions 定时提交比呢？**

Actions 的 cron 是 UTC、会排队、集中在整点，跑出来的图很整齐；而且每条提交都消耗 Actions 分钟。诗签在你自己的电脑上跑，时间就是你的作息。

**想补昨天或者上个月的？**

面板「补交」按 `rhythm.maxMakeupDays` 回溯最近几天。更早的格子，这套设计不做回填 —— 补出来的历史反而更像程序。

**数据在哪？怎么迁移？**

全在程序目录的 `data\` 里。整个文件夹拷走就是迁移；换机器后重填令牌与 API Key 即可。

## 隐私与安全

- 令牌与 API Key 用 Windows DPAPI 加密存 `data\secret.json`，只有本机当前用户能解开；
- 面板不回显密钥，日志不打印密钥，自测里专门有一条防泄漏用例；
- 外联只有你配置的 GitHub、AI 接口，以及可选的本地代理；没有统计、没有遥测、没有广告；
- 面板默认只听 `127.0.0.1`。

## 免责声明

诗签提交的是**真实提交**，只是替你决定了「什么时候写、写几次、写什么」。请把它用在自己的仓库上，别拿它装饰求职材料或对外宣称的产出 —— 那既骗不过面试，也不值得。

## License

[MIT](LICENSE)

## 致谢

- 内置集句取自唐诗宋词公有领域名句；
- 图标与面板字体全部离线内置，不依赖任何 CDN。
