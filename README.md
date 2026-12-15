# Public API Check-in

[项目仓库](https://github.com/RayLiang9/public-api-checkin)

用于在 Chrome 和 Edge 中手动执行公开 API 服务每日签到的 Manifest V3 扩展。签到、额度查询和账号状态均在本机浏览器中处理。

当前代码包含若干 API 服务的签到适配，以及 Telegram 机器人签到示例。站点和 API 适配会按项目目标逐步整理；扩展不会在后台定时签到，只有用户点击操作时才会执行。

## 安装

1. 从本仓库下载源码，或解压 `npm run release` 生成的 ZIP。
2. 打开 Chrome 的 `chrome://extensions` 或 Edge 的 `edge://extensions`。
3. 开启「开发者模式」，选择「加载已解压的扩展程序」，并选中解压目录。
4. 登录要使用的服务，点击扩展顶部「站点管理」图标启用站点，再通过卡片选择站点并手动签到。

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

在当前浏览器登录相应服务，在扩展弹窗中选择站点并手动签到。各站点的每日重置时间和签到方式可能不同；KEY RUO 的 Telegram 签到兑换码会尝试使用当前浏览器登录的官网账号自动兑换，官网余额通过只读用户接口查询；贾维斯公益站仅执行每日签到，不领取补给箱或邀请奖励。

## 自动识别与账号访问令牌

全部九个站点统一提供令牌表单和「探测凭据」按钮。先验证已保存的 Access Token，没有可用令牌时检查官网登录并尝试提取令牌。候选令牌经站点账号接口验证后才保存和回填。探测可能打开临时后台标签页，不会签到或改写额度记录，也不要求接口返回余额。

首次签到或刷新额度时，若尚未保存令牌，会自动执行上述探测，无需先点探测按钮。之后能使用 Access Token 的操作均优先通过令牌 API 完成；无法取得令牌或接口不可用时才回退网页或站点专用流程。已提交的签到请求不会再次通过网页提交。

已保存的令牌过期后，后续刷新或签到回退到网页登录时，会尝试提取网页当前使用的新 Access Token（包括网站自动续期产生的令牌）。新令牌须通过同一账号的只读 API 验证才会替换本地凭据，并自动更新弹窗回填，下次操作重新优先使用令牌 API。验证失败或账号不符时保留原凭据；Refresh Token 不会离开网页，也不会因更新凭据额外提交签到。

OpenMinds、贾维斯公益站使用 Sub2API 身份接口提取和验证令牌，无法取得时仍可通过领取页确认网页登录。AgentRouter 使用 New API 身份接口探测，不触发重登。KEY RUO 只探测官网，不访问 Telegram。不同站点可能只支持网页登录，表单不会伪造令牌。

| 站点 | 手填账号访问令牌的用途 |
| --- | --- |
| AnyRouter | 查余额、签到、核对签到状态（New API） |
| OmniAi、星驰 API、ChatflowsAI、轻享 AI | 查余额、签到、核对签到状态（Sub2API） |
| KEY RUO | 仅查 `www.keyruo.com` 官网余额。Telegram 签到和官网当前登录账号的兑换独立处理。 |
| AgentRouter | 验证并保存账号身份凭据、通过 API 刷新额度；签到仍使用重登流程。 |
| OpenMinds、贾维斯公益站 | 验证并保存账号身份凭据、通过 API 刷新额度；领取仍使用网页登录和站点内嵌页。 |

已保存令牌以密码输入框回填，并显示「已保存访问令牌」及账号。切换站点、重开弹窗、重载扩展后仍可查看；探测时间和结果同样保留。也可以手动填写账号 Access Token 后点击「验证并使用」。模型调用用的 API Key 不能替代账号访问令牌。

**星驰 API 等 Sub2API 站点**建议先在当前浏览器登录官网，再点「探测凭据」。手填只接受账号 `access_token`，不能用 `refresh_token` 替代。若站点要求验证登录会话，仅复制访问令牌也可能无法使用。

令牌和探测结果按站点保存在本机扩展存储的独立键中，重载扩展后仍保留；不会同步，也不写入状态快照、签到历史或额度记录。仅扩展受信任环境可访问。支持令牌签到的站点优先直连 API；查询失败时可回退到同一账号的网页登录。账号不一致或签到请求已提交时停止回退。可重新填写，或点击「清除并恢复自动识别」删除该站保存的令牌。

## 语言与站点管理

站点卡片以图标表示签到状态，显示余额和「今日用量」；鼠标悬停可查看状态与用量说明。今日用量通过 New API 当天消耗汇总或 Sub2API 实际扣费统计读取，统一按北京时间 00:00 起计算，与 ChatflowsAI 中午重置的签到周期分开。不会用累计消耗或余额差额推算；尚未刷新、跨日或接口不支持时显示「—」，真实零消耗显示 $0.00。KEY RUO 显示官网美元用量，与机器人积分分开。

顶部「刷新额度」按自定义顺序更新所有已加入卡片的站点余额与今日用量；详情中的同名按钮只刷新当前站点。两者均只读，不签到、不触发重登或领取，也不兑换奖励。

- 弹窗顶部可切换简体中文、繁體中文和 English，选择会保存在本机。扩展管理页的名称与描述跟随浏览器语言。
- 点击顶部「站点管理」图标，在同一面板中启用或关闭站点，并通过拖动或上下按钮调整顺序。主界面只显示已启用站点的卡片，不再提供「其他站点」下拉列表。
- 已启用的站点参与「全部签到」和批量刷新额度，执行顺序与卡片一致。修改开关和顺序只保存设置，不会立即签到；关闭站点会保留其位置、凭据和历史记录。关闭当前站点后自动切换到其他已启用站点，全部关闭时显示管理入口。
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

多站点账号识别、手动填写访问令牌以及签到前核对状态与周期的设计借鉴了 [qixing-jk/all-api-hub](https://github.com/qixing-jk/all-api-hub)。感谢该项目的作者和贡献者。
