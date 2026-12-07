<div align="center">

# 题炼

**把做过的题，变成下次还会的题。**

校招与算法面试的本地刷题工作台：面经录入、练习、对拍、复习，收在同一个应用里。
支持 **Python / Java / Go / C++17**，函数题与 ACM 输入输出都能练。

[下载](#下载与开始) · [三步开始](#三步开始练) · [更新记录](CHANGELOG.md) · [反馈问题](https://github.com/xhuandy666/AlgoPractice/issues)

</div>

![题炼学习中心：今日进度、学习热力图与成长记录](.github/assets/screenshots/learning-center.png)

## 这是什么

**力扣负责判题，题炼负责把你的练习过程留下来。**

题炼是一款离线优先的桌面应用。从力扣导入题单，或把面经里的原文和截图整理成一道能重练的题，然后在本机写代码、跑用例、提交到力扣、记笔记，并按题目安排复习。数据保存在本机，不需要注册题炼账号。

## 为什么用它

写代码之外的那些环节，平时大多散落在不同地方：

| 平时 | 用题炼 |
| --- | --- |
| 题单在标签页、代码在编辑器、笔记在文档、复习靠日历 | 题面、代码、运行与提交记录、笔记、复习历史同屏 |
| 面经截图躺在相册里，考前翻不回来 | 粘贴原文和截图，整理成能练习、能复习的题 |
| 想找反例只能人肉构造数据 | 对拍自动找出差异，可重放、可缩小，留作调试用例 |
| 复习凭感觉，不知道今天该做哪几题 | 题目级计划、每日推荐，以及只读的「对照上次的解法」 |

它并不替代力扣：题炼不携带题面、不下载隐藏测试集，也不绕过登录、会员或站点验证。需要官方判题时，用你自己的账号把代码提交给力扣国服，再把结果读回来。

## 核心功能

- **题库** — 一键导入官方 Hot100，或从题单链接、收藏、CSV / JSON 建立自己的题库，按练习进度筛选。
- **面经速录** — 粘贴原文和最多三张截图，边编辑边预览，补齐样例后直接开练，之后能复习、能进模拟面试。
- **练习工作台** — 题面、编辑器、测试结果、练习记录并排；四种语言 × 函数式 / ACM 各自保存草稿与档案。
- **对拍** — 同一组输入跑待测代码和参考解，第一处差异自动保存；可重放、缩小输入，再回填为个人调试用例单独复跑。
- **提交到力扣** — 回显官方判题结果、通过用例数和错误信息，每次提交保存代码快照。
- **复习与学习中心** — 题目级计划与每日推荐，支持延期、暂停、更正评分；每日目标、热力图和薄弱专题帮你判断下一步练什么。
- **模拟面试** — 限定一张题单，按题数、难度和时长抽题计时；严格模式不提供 AI、旧答案和笔记。
- **AI 教练（可选）** — 获取提示、检查代码、复盘复杂度，也能让 AI 提取面经或生成对拍参考解；不配 Key 时其余功能照常。

| 练习工作台 | 对拍找反例 |
| :---: | :---: |
| <img src=".github/assets/screenshots/workbench.png" width="480"> | <img src=".github/assets/screenshots/stress-v1.png" width="480"> |

*截图来自 v1.0 与 v0.96 的真实界面，使用隔离样例数据。*

## 下载与开始

安装应用**无需**另装 Node.js。

| 你的电脑 | 安装包 | 便携版 |
| --- | --- | --- |
| Mac · Apple Silicon（M 系列） | [DMG](https://github.com/xhuandy666/AlgoPractice/releases/download/v1.0.0/AlgoPractice-1.0.0-mac-arm64.dmg) | [ZIP](https://github.com/xhuandy666/AlgoPractice/releases/download/v1.0.0/AlgoPractice-1.0.0-mac-arm64.zip) |
| Mac · Intel | [DMG](https://github.com/xhuandy666/AlgoPractice/releases/download/v1.0.0/AlgoPractice-1.0.0-mac-x64.dmg) | [ZIP](https://github.com/xhuandy666/AlgoPractice/releases/download/v1.0.0/AlgoPractice-1.0.0-mac-x64.zip) |
| Windows · x64 | [EXE 安装程序](https://github.com/xhuandy666/AlgoPractice/releases/download/v1.0.0/AlgoPractice-1.0.0-win-x64.exe) | [ZIP](https://github.com/xhuandy666/AlgoPractice/releases/download/v1.0.0/AlgoPractice-1.0.0-win-x64.zip) |

Mac 需要 **macOS 14 或更新版本**，Windows 需要 **Windows 10 / 11 x64**。旧版本、离线语言包与校验文件见 [发行页](https://github.com/xhuandy666/AlgoPractice/releases)。

> **首次打开被系统拦截？** 安装包没有 Apple 开发者签名，也未公证，macOS 会提示 "Apple could not verify 题炼 is free of malware"，Windows 可能出现 SmartScreen。请只从本仓库 Release 下载，然后按 [Apple 的说明](https://support.apple.com/zh-cn/102445)操作：拖入「应用程序」→ 尝试打开一次并关闭提示 → **系统设置 → 隐私与安全性 → 仍要打开**。

> **不方便联网装环境？** 发行页提供四种语言的离线包，在「运行环境 → 安装离线包」选择即可，无需解压；重新压缩过的包无法通过校验。

## 三步开始练

1. **加入想练的题。** 在题库点「一键导入 Hot100」或「面经速录」，也可以粘贴力扣链接，或导入 [CSV 链接示例](examples/leetcode-links.csv) / [JSON 自建练习](examples/practice.json)。
2. **选语言和答题格式。** 打开题目，选择 Python / Java / Go / C++ 与函数式 / ACM，开始写代码。缺环境时按提示安装，或用匹配的离线包；只准备当前需要的语言，不改动系统 PATH。
3. **运行并复习。** 用 `⌘ / Ctrl + Enter` 运行，需要官方判题时点「提交到力扣」；AC 后按提示自评，之后按复习计划继续。

想用 AI，在「学习设置」选择服务、填入自己的 Key 并测试连接即可。

## 支持范围

| 项目 | 支持情况 |
| --- | --- |
| **语言** | Python · Java · Go · C++17 |
| **答题格式** | 函数式（`class Solution` / 顶层函数）与 ACM 标准输入输出 |
| **官方提交** | 已导入且具备对应语言模板的力扣国服函数题，在普通练习中进行 |
| **平台** | macOS 14+（Apple Silicon / Intel）· Windows 10 / 11 x64 |

能否本地运行取决于题目的输入格式和语言模板。暂未适配的题仍可阅读题面、记录笔记，也可以用到「补全语言模板」刷新。

## 你的数据

- **本机优先。** 题库、练习档案、笔记、复习记录都在本机 SQLite 数据库里，可导出完整备份（`.algobak`），在「学习设置」恢复，或指定云盘目录保存副本。
- **AI 是可选的。** 只有你配置 Key 并主动发起请求时，相关上下文才会发给所选服务商，发送前可以核对内容、接口和模型；Key 由系统加密保存。
- **联网只发生在这些时候。** 导入力扣题单、提交到力扣、检查 GitHub 更新，以及你自己发起的 AI 请求。

## 常见问题

**免费吗？要注册吗？**
MIT 开源，无需注册题炼账号。本地练习、复习和自建模拟面试不收费；AI 由你自带的 Key 计费，题炼不代收，也不保证比会员方案更便宜。

**能换台电脑继续练吗？**
用 `.algobak` 备份恢复，或指定一个云盘目录作为备份副本文件夹（自动保留最近 7 份）。暂不提供自动云同步；新电脑需要重新准备运行环境、API Key 和力扣登录。

**代码在本机运行安全吗？**
语言环境在本机执行，不是文件或网络沙箱，请只运行你理解并信任的代码。macOS 上单次运行整组进程超过 1 GiB 会被终止，Windows 暂未启用此限制。

**更新会打断练习吗？**
应用启动约 30 秒后检查一次更新，之后每 6 小时检查一次，后台下载并校验，安装时机始终由你决定。Mac 需手动完成 DMG 安装，Windows EXE 可选择「重启并更新」。

**关闭窗口后为什么还有提醒？**
应用会驻留菜单栏 / 托盘，以便继续发送复习提醒；完全退出后停止，提醒同样受系统通知权限和专注模式影响。

## 从源码运行

<details>
<summary>开发与构建命令</summary>

需要 Git 和 Node.js **24.17.x**（见 [.nvmrc](.nvmrc)）：

```sh
git clone https://github.com/xhuandy666/AlgoPractice.git
cd AlgoPractice
npm ci
npm start
```

首次安装依赖需要联网。常用检查：`npm run typecheck`、`npm test`、`npm run build`；`npm run runtime:install` 会安装全部四种语言环境。构建安装包用 `npm run dist:mac`、`npm run dist:mac:intel`、`npm run dist:win`，产物在 `release/`。完整测试清单见 `package.json` 的 `scripts`。

</details>

## 反馈与许可

发现问题或有想法，欢迎[提交 Issue](https://github.com/xhuandy666/AlgoPractice/issues)。反馈时请附上系统、版本和复现步骤，**不要**附带 API Key 或私人学习数据。

本项目使用 [MIT License](LICENSE)。独立语言工具链遵循各自许可证，不随应用打包。
