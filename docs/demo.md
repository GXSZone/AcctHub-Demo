# 在本地验证体验站

[维护入口](../README.md) · [角色与交易](worker-demo.md)

将两个仓库放在同一父目录，准备 Node.js 24.19.0、pnpm 10.34.9、Git、tar 和 Docker。主仓库取出 `source-revision` 记录的提交。以下命令在体验仓目录依次执行。

```powershell
pnpm install --frozen-lockfile --ignore-scripts
node prepare.mjs ../AcctHub
pnpm --dir .build install --frozen-lockfile --ignore-scripts
pnpm --dir .build exec playwright install chromium firefox webkit
pnpm run build
pnpm test
node origin/container-test.mjs
```

- 构建产物仅用于体验站。构建校验预览 Worker 配置时使用占位服务标识，不能将 `origin-dry.json` 用于部署。
- 跨版本主交易用例由主仓库 `scripts/classic-trade.ts` 提供。正式版从正式构建加载页面，使用独立本地支付服务。体验版加载官方扩展，使用独立 Node 进程和隔离 PostgreSQL。两仓可分别设置 `CLASSIC_TRADE_DIR`，保存同一浏览器状态的会员比价、整组取消、金额异常、改退同意、会话重试五类合成数据截图。改退确认额外覆盖 320 像素窄屏，共六对。三浏览器依次检查游客付款、恢复支付、互斥退款、登录异常、优惠券、合并支付和混合支付。
- 从 `.build` 执行 `node scripts/worker/test.mjs --api-only` 可聚焦服务验收。加 `--parity-only` 可单独复查两版共用的浏览器场景。
- 首次打开简中首页时，检查脚本分块、五个同源字体分段、目录请求次数和缺失字体。独立构建会验证初始化脚本的 SHA-256 与内容安全策略。测实际访问性能时不要拦截外部请求或禁用正常缓存，另外记录新上下文和同一上下文重访的结果。
- 体验版另用 Chromium 和 Guidepup 虚拟读屏检查导航、弹窗、可访问名称及焦点。冷启动关闭缓存，延迟 180 毫秒，下行 200000 字节每秒、上行 80000 字节每秒。线上复验不注入读屏器或限速。
- 测试先关闭后台循环，留下到期预留、待流团、待审核、迟到款和未登记渠道的支付尝试，再由新连接池处理。核对原编号、余额、退款次数和人工审批。对未发出的支付另行撤去费率合同，验证停收且未登记渠道，再恢复原合同按同一编号重试两次，检查只成交一次。
- 容器验证通过随机 Compose 项目、独立网络和回环端口启动候选。核对登录、资源缺失、版本偏差与迁移错误，再依次中断 API 和数据库，同主机数据库断连时，连接池重试间隔逐步增加，最长一秒。断库期间连续核对就绪状态，重启后使用原会话检查余额和商品目录，再删除本轮临时资源。它不会接入现役隧道。
