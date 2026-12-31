# 自有主机候选站

仅供演示仓使用。现站迁移前保留现有部署和数据库，先验收预览站。不要对已有项目使用本目录的 Compose 文件。

1. 完成标准装配、构建和测试，运行 `node origin/test.mjs` 和 `node origin/prepare.mjs`。仅将生成的 compose.yaml、nginx.conf、api.mjs、public、scripts、packages 放到独立版本目录。不要复制本机环境文件。使用独立 Compose 项目名并确认无重名容器、网络或卷。
2. 在目标机独立生成 DB_ADMIN、DB_RUNTIME、EDGE_KEY 三个 32 字节随机十六进制值。管理口令仅供数据库和一次性迁移使用。入口密钥通过 Cloudflare 加密变量 DEMO_EDGE_KEY 配置，预览与公开切换前分别核实。不要在日志、提交或资源包中保存凭据。
3. 新建独立 Tunnel，将令牌作为只读文件 connector 挂载，仅允许连接器运行用户读取。固定 TUNNEL_TAG 为已验证版本。VPC HTTP 服务经该隧道仅指向 web:8080。不要发布数据库、API 或管理面板端口。使用 `docker compose --profile online up -d`。首次启动前确认可用内存、磁盘和 Docker 资源限制。
4. 设置 DEMO_VPC_SERVICE，运行 `node origin/config.mjs` 生成预览 Worker 配置 .build/origin-worker.json。Worker 不上传前端资源，仅缓存成功返回的带摘要 JS 和 CSS。验证 /readyz、目录、静态缓存命中、角色、交易和退款。核对旧站与预览站同客户端多轮测速，包含失败率。
5. 本地空库测试不转移现站记录。正式切换前单独核对演示业务日、在途订单和数据库快照，保留回滚版本及对应入口密钥。未验收不得切换。切换后复测并保留旧站，避免未核实就停止服务。
