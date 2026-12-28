# 私有补丁逐文件核对

基准为 dbe6103。行数从原始差异和当前差异分别计算。原有 78 项中已去除 57 项，当前共 22 项（含新增项）。仍有差异的文件均列为待收敛，不能据此判定业务一致。

| 文件 | 基准增删 | 当前增删 | 处理内容 |
|---|---|---|---|
| `apps/web/classic/shared/constants/enums.ts` | +19 / −1 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/shared/constants/error-codes.ts` | +10 / −0 | 已移除 | 清除无调用的账号或错误契约扩展 |
| `apps/web/classic/shared/constants/error-patterns.contracts.ts` | +16 / −1 | 已移除 | 清除无调用的账号或错误契约扩展 |
| `apps/web/classic/shared/contracts/account.contract.ts` | +21 / −0 | 已移除 | 清除无调用的账号或错误契约扩展 |
| `apps/web/classic/shared/contracts/auth.contract.ts` | +9 / −0 | 已移除 | 清除无调用的账号或错误契约扩展 |
| `apps/web/classic/shared/contracts/upstream.contract.ts` | +4 / −1 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/shared/domain/payment-plugin-settings.ts` | +2 / −1 | 已移除 | 移除无对应商户的配置声明 |
| `apps/web/classic/src/App.tsx` | +13 / −0 | +13 / −0 | 登录后的体验提示与重置入口 |
| `apps/web/classic/src/api/admin.api.ts` | +1 / −1 | 已移除 | 统一管理 API |
| `apps/web/classic/src/api/agent.api.ts` | +176 / −37 | 已移除 | 统一代理 API |
| `apps/web/classic/src/api/articles.ts` | +5 / −1 | 已移除 | 使用统一店铺解析和文章读取 |
| `apps/web/classic/src/api/auth.api.ts` | +3 / −0 | +3 / −0 | 关闭正式注册和敏感凭据操作 |
| `apps/web/classic/src/api/connectors.ts` | +7 / −0 | 已移除 | 删除内存响应，读取正式连接器接口 |
| `apps/web/classic/src/api/direct-payment.ts` | +34 / −12 | +34 / −12 | 共用结算和支付预留，但渠道仍统一映射为模拟支付宝 |
| `apps/web/classic/src/api/guest-checkout.ts` | +12 / −2 | 已移除 | 每日清理凭据移到私有启动入口 |
| `apps/web/classic/src/api/http.ts` | +11 / −0 | 已移除 | 使用正式请求和会话管理 |
| `apps/web/classic/src/api/management.ts` | +2 / −2 | 已移除 | 统一读取店铺持久化展示配置 |
| `apps/web/classic/src/api/oauth.api.ts` | +29 / −7 | 已移除 | 使用正式客户端，体验站服务端停用第三方登录 |
| `apps/web/classic/src/api/orders.api.ts` | +10 / −1 | +10 / −1 | 模拟渠道付款确认请求 |
| `apps/web/classic/src/api/platform.ts` | +54 / −19 | +57 / −21 | 角色选择、目录与支付方式初始化 |
| `apps/web/classic/src/api/presentation.ts` | +16 / −1 | 已移除 | 恢复店铺展示配置的正式保存流程 |
| `apps/web/classic/src/api/recharge.api.ts` | +20 / −2 | +20 / −2 | 限额充值的渠道替身 |
| `apps/web/classic/src/api/recharge.test.ts` | +10 / −0 | +10 / −0 | 固定额度与非体验路径断言 |
| `apps/web/classic/src/api/storefront.api.ts` | +3 / −2 | 已移除 | 公开空目录由 Worker 提供 |
| `apps/web/classic/src/api/support.api.ts` | +6 / −1 | 已移除 | 统一售后请求 |
| `apps/web/classic/src/api/tenant-agent.api.ts` | +161 / −20 | 已移除 | 统一分店查询与订单操作 |
| `apps/web/classic/src/api/upstream-console.ts` | +1 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/components/AsyncCashierModal.tsx` | +83 / −5 | +83 / −5 | 模拟付款确认与回执展示 |
| `apps/web/classic/src/components/AuthModal.tsx` | +45 / −1 | +45 / −1 | 体验账号快捷登录 |
| `apps/web/classic/src/components/GuestPolicyCard.tsx` | +15 / −3 | +15 / −3 | 游客限制说明，尚未共用配置写入 |
| `apps/web/classic/src/features/account/AccountRechargeTab.tsx` | +3 / −3 | +3 / −3 | 限制单次体验充值金额 |
| `apps/web/classic/src/features/admin/AdminPaymentsTab.tsx` | +1 / −0 | 已移除 | 删除不存在的渠道配置项 |
| `apps/web/classic/src/features/admin-upstream/UpstreamBindSkuCard.tsx` | +3 / −3 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/features/admin-upstream/UpstreamBindingsTable.tsx` | +2 / −2 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/features/admin-upstream/UpstreamDrawerConnectionTab.tsx` | +27 / −2 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/features/admin-upstream/UpstreamItemsTable.tsx` | +1 / −1 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/features/admin-upstream/UpstreamSourceDrawer.tsx` | +25 / −7 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/features/admin-upstream/UpstreamSourcesTab.tsx` | +63 / −3 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/features/admin-upstream/upstream-constants.ts` | +13 / −2 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/features/agent/AgentDomainCard.tsx` | +90 / −3 | 已移除 | 共用代理工作台组件与权限判断 |
| `apps/web/classic/src/features/agent/AgentOverviewTab.tsx` | +1 / −0 | 已移除 | 共用代理工作台组件与权限判断 |
| `apps/web/classic/src/features/agent/AgentPortalPage.tsx` | +15 / −12 | +13 / −10 | 分店会话自动连接，权限由工作台返回，地址仍来自展示配置 |
| `apps/web/classic/src/features/agent/AgentPrivateCatalogTab.tsx` | +10 / −3 | 已移除 | 共用代理工作台组件与权限判断 |
| `apps/web/classic/src/features/agent/AgentStoreOrdersMembersTabs.tsx` | +2 / −2 | 已移除 | 共用代理工作台组件与权限判断 |
| `apps/web/classic/src/features/agent/AgentSubdomainBox.tsx` | +27 / −3 | 已移除 | 共用代理工作台组件与权限判断 |
| `apps/web/classic/src/features/agent/AgentTierPayModal.tsx` | +202 / −2 | 已移除 | 共用代理工作台组件与权限判断 |
| `apps/web/classic/src/features/agent/AgentWithdrawalSection.tsx` | +66 / −9 | 已移除 | 共用代理工作台组件与权限判断 |
| `apps/web/classic/src/features/agent/useAgentTierPay.tsx` | +3 / −1 | 已移除 | 共用代理工作台组件与权限判断 |
| `apps/web/classic/src/features/docs/ApiDocsPage.tsx` | +1 / −0 | 已移除 | 共用正式文档 |
| `apps/web/classic/src/features/oauth/SocialLoginButtons.tsx` | +1 / −1 | 已移除 | 由服务端返回空提供方 |
| `apps/web/classic/src/features/storefront/ProductPaymentSection.tsx` | +1 / −1 | +1 / −1 | 模拟支付图标 |
| `apps/web/classic/src/i18n/namespaces/admin-core/en.ts` | +1 / −0 | 已移除 | 删除无对应商户的渠道字段 |
| `apps/web/classic/src/i18n/namespaces/admin-core/ja.ts` | +1 / −0 | 已移除 | 删除无对应商户的渠道字段 |
| `apps/web/classic/src/i18n/namespaces/admin-core/ko.ts` | +1 / −0 | 已移除 | 删除无对应商户的渠道字段 |
| `apps/web/classic/src/i18n/namespaces/admin-core/zh-CN.ts` | +1 / −0 | 已移除 | 删除无对应商户的渠道字段 |
| `apps/web/classic/src/i18n/namespaces/admin-core/zh-TW.ts` | +1 / −0 | 已移除 | 删除无对应商户的渠道字段 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream/en.ts` | +2 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream/ja.ts` | +2 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream/ko.ts` | +2 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream/zh-CN.ts` | +2 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream/zh-TW.ts` | +2 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream-drawer/en.ts` | +18 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream-drawer/ja.ts` | +14 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream-drawer/ko.ts` | +14 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream-drawer/zh-CN.ts` | +11 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/admin-upstream-drawer/zh-TW.ts` | +12 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/src/i18n/namespaces/common-modals/en.ts` | +36 / −5 | +36 / −5 | 私有收银台和登录提示 |
| `apps/web/classic/src/i18n/namespaces/common-modals/ja.ts` | +36 / −5 | +36 / −5 | 私有收银台和登录提示 |
| `apps/web/classic/src/i18n/namespaces/common-modals/ko.ts` | +36 / −5 | +36 / −5 | 私有收银台和登录提示 |
| `apps/web/classic/src/i18n/namespaces/common-modals/zh-CN.ts` | +37 / −6 | +37 / −6 | 私有收银台和登录提示 |
| `apps/web/classic/src/i18n/namespaces/common-modals/zh-TW.ts` | +37 / −6 | +37 / −6 | 私有收银台和登录提示 |
| `apps/web/classic/src/main.tsx` | +2 / −2 | 已移除 | 恢复正式启动入口 |
| `apps/web/classic/src/pages/OAuthCallbackPage.tsx` | +1 / −0 | +1 / −0 | 拒绝真实授权回调 |
| `apps/web/classic/src/queries/orders.queries.ts` | +17 / −0 | +17 / −0 | 模拟回执成功后刷新订单缓存 |
| `apps/web/classic/src/types/order.ts` | +3 / −0 | +3 / −0 | 模拟渠道标识和标题 |
| `apps/web/classic/src/types/upstream.ts` | +2 / −0 | 已移除 | 恢复正式上游契约与操作，删除浏览器虚构采购结果 |
| `apps/web/classic/vite.config.ts` | +23 / −1 | 已移除 | 构建入口迁入私有目录 |
| `scripts/temporary-postgres.ts` | +12 / −1 | 已移除 | 体验测试库初始化迁入私有目录 |
| `apps/web/classic/src/api/branch.ts` | 新增 | +17 / −0 | 发放隔离分店管理员会话，仍需改为统一登录入口 |
