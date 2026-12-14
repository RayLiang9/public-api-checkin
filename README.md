# Public API Check-in

[项目仓库](https://github.com/RayLiang9/public-api-checkin)

用于在 Chrome 和 Edge 中手动执行公开 API 服务每日签到的 Manifest V3 扩展。签到、额度查询和账号状态均在本机浏览器中处理。

当前代码包含若干 API 服务的签到适配，以及 Telegram 机器人签到示例。站点和 API 适配会按项目目标逐步整理；扩展不会在后台定时签到，只有用户点击操作时才会执行。

## 安装

1. 从本仓库下载源码，或解压 `npm run release` 生成的 ZIP。
2. 打开 Chrome 的 `chrome://extensions` 或 Edge 的 `edge://extensions`。
3. 开启「开发者模式」，选择「加载已解压的扩展程序」，并选中解压目录。
4. 登录要使用的服务，在扩展弹窗中选择站点并手动签到。

## 支持的站点

- [AnyRouter](https://anyrouter.top)
- [OmniAi](https://sub.omniai.cc)
- [星驰 API](https://xingchiapi.com)
- [ChatflowsAI](https://ai.chatflowsai.com)
- [AgentRouter](https://agentrouter.org)
- [轻享 AI](https://gogo.aiqingxiang.xyz)
- [KEY RUO（Telegram 机器人）](https://t.me/keyruobot)
- [OpenMinds](https://openminds.one)
- [贾维斯公益站](https://jarvisai.to/custom/perks)

在当前浏览器登录相应服务，在扩展弹窗中选择站点并手动签到。各站点的每日重置时间和签到方式可能不同；KEY RUO 的 Telegram 签到兑换码会尝试使用当前浏览器登录的官网账号自动兑换；贾维斯公益站仅执行每日签到，不领取补给箱或邀请奖励。

## 语言与站点顺序

- 弹窗顶部可切换简体中文、繁體中文和 English，选择会保存在本机。扩展管理页的名称与描述跟随浏览器语言。
- 开启站点的「加入全部」后显示为卡片，其余站点收纳在下拉框；选择站点和切换开关都不会触发签到。
- 展开「自定义站点顺序」，拖动站点调整顺序，也可使用上下按钮。卡片、下拉框及「全部签到」执行次序均沿用这份顺序，关闭站点后仍保留其位置。
- 语言和排序只更改本机设置，不会发起签到或额度查询。

## 本地开发

需要 Node.js 20+ 和 Python 3。

```sh
npm test
npm run check
npm run release
```

`npm run release` 会检查扩展并生成 `dist/public-api-checkin-v<版本号>.zip`。

推送到 `main` 后，GitHub Actions 会比较 `package.json` 版本与已发布的 Releases；版本更新时自动打包并发布对应 ZIP。工作流会保留最近三个已发布的 Release。

## 来源与许可

本项目以独立仓库维护。初始版本参考了 [panxunying/anyrouter-auto-checkin](https://github.com/panxunying/anyrouter-auto-checkin) 的浏览器扩展结构及部分签到实现，并根据本项目目标继续整理。复用部分遵循随代码保留的 MIT 许可证；来源与许可证信息见 [NOTICE](NOTICE) 和 [LICENSE](LICENSE)。
