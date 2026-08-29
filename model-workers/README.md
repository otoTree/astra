# Model Workers

`model-workers/` 不限制语言。每个模型应用只需实现 [Model App Worker Contract](../docs/05-model-worker-contract.md) 的 localhost HTTP 接口，并由标准 Bun Worker Agent 代理。

模型应用不得访问 PostgreSQL、Redis、Redis Streams、Provider 或 S3。输入来自 Agent 创建的 Attempt 工作目录，输出使用 manifest 描述并由 Agent 原样上传。

当前目录：

- `reference/`：Model App 合同参考实现，用于本地验证同一生产协议，不加载 GPU 权重。
- `h3/`：Work-Fisher/MiniMax H3 Worker，提供固定 API-format workflow、ComfyUI `/prompt`/`history`/`interrupt` 适配器、输出 manifest、无权重基础镜像和独立的运行时权重准备阶段；派生生产镜像必须固定 ComfyUI、节点、工作流和权重 digest。

`h3/` 基础镜像默认不下载模型。只有远端 GPU 测试 Profile 显式打开 `H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED`、提供固定权重清单和批准的 HTTPS 代理时，Worker 启动阶段才执行运行时下载；本地 Compose、CI 和默认部署不会触发该路径。下载完成后才启动 Model App/ComfyUI，最后启动 Worker Agent。

权重下载链路可用一次性探测 Profile 验证。设置 `H3_WEIGHT_DOWNLOAD_PROBE_ONLY=true` 并同时设置 `H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED=true` 时，入口只按清单逐个下载、输出进度并校验大小/SHA-256，成功后退出 0，不启动 Model App、ComfyUI 或 Worker Agent。探测会强制重新下载已存在的文件，避免持久化卷把缓存误判为下载成功。`weight_*` 结构化日志直接写入容器 stdout/stderr，包含权重名、相对目标、字节数、尝试次数和源域名，不包含完整 URL、查询参数或凭证；控制面不接收这些下载明细。
