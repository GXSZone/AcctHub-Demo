# AcctHub 官方体验站

仅供维护者使用。商城、管理后台和代理中心的唯一源码在 [AcctHub](https://github.com/GXSZone/AcctHub)。[体验流程与资源限制](docs/worker-demo.md) · [本机收银台](docs/demo.md)

## 交易流程

购买记录、订单时间线、资产和提醒面板直接来自主仓库。外部收银渠道在演示库使用模拟收据，迟到款和重复通知通过主仓库收款事务处理。原路退款由演示管理员自动审核，通过渠道退款函数冻结和核销款项，仅发出申请和查询渠道结果使用本地响应。查单返回数据库记录。演示站不连接真实支付渠道，后台仍限制写入。

## 本地验证

将两个仓库放在同一个父目录，使用 Node 24.19.0、pnpm 10.34.9、Git 和 tar。提前准备 PostgreSQL 16 或本机 Docker 镜像 postgres:16-alpine。以下命令在当前私有仓库根目录执行。

```shell
pnpm install --frozen-lockfile --ignore-scripts
node prepare.mjs ../AcctHub
pnpm --dir .build install --frozen-lockfile --ignore-scripts
pnpm --dir .build exec playwright install chromium
pnpm run build
pnpm test
```

装配只读取指定仓库的 HEAD 提交。每次装配会重新生成 .build，请勿在该目录保存凭据或手动修改源码。[逐项核对记录](docs/patch-audit.md)列出 extension.patch 当前仍保留的差异，overlay 存放独有的组件、模拟接口和验证工具。补丁冲突会停止装配，应对照主仓库新接口修改对应补丁后重新验证。共用的页面样式请在公开仓库修改。

## 分店验收

隔离分店首次登录会创建一笔真实预留的即时许可订单，通过模拟渠道入账并完成审核。进入分店订单点击「重试交付」，核对状态与钱包。已交付订单再次提交不得重复扣款。用受限账号连接前，须由迁移账号先执行公开仓库的有序迁移至 112，禁止在 Worker 运行时改表。

## 发布

确认两个 Worker 均已配置独立体验库绑定 DEMO_DATABASE_URL，且使用同一 Cloudflare 账户。部署沿用现有绑定，不取回或写入数据库凭据。在本机完成 Wrangler 与 GitHub CLI 登录，确认构建对应的公开主分支 CI 已通过后执行 `pnpm run publish`。先在预览站验证版本和交易流程，成功后更新公开站。单独修改私有扩展时也需要重新装配、构建并验证。

私有仓库默认推送只验证。若要启用自动发布，请在 Actions 配置 CLOUDFLARE_ACCOUNT_ID、CLOUDFLARE_API_TOKEN 两个机密和变量 AUTO_DEPLOY=true。启用后可手动运行，推送到私有主分支也会触发。每六小时检查一次公开主分支，已部署同一源码版本时跳过。启用前核对私有 Actions 免费额度。

## 游客体验

直接选择有库存的普通商品，填写示例邮箱和可选查单口令，选择模拟支付。每笔游客购买使用独立体验空间，可从查单页领取、申请模拟退款或凭单号和口令找回。体验凭证于 UTC 零点到期。请勿填写真实资料。体验环境不向外发信，不提供真实邮箱关联或真实资金交易。

模拟收银台支持取消、失败、超时和重试。支付宝、微信和 USDT 仅生成无支付能力的展示码，Stripe 不采集卡号。游客与会员共用预留、支付、查单和发货流程。建立预留后可关窗，刷新查单并继续付款，确认模拟付款后才会入账。模拟渠道共用隔离测试收据，渠道显示记录在当前标签页。余额沿用店内账户结算。
