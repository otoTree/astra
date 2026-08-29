# ADR-0011：Worker 运行时阶段拆分

- 状态：Accepted
- 日期：2026-08-29

## 背景

供应商通常以一个 GPU 实例和一个镜像作为部署单元，但镜像内仍有多个职责：平台任务代理、模型 HTTP 服务、ComfyUI 以及首次启动的权重准备。把这些职责放在同一个启动进程中会让权重错误、模型服务错误和 Worker 注册错误混为一谈，也会让通用 Worker Agent 依赖某个模型的文件名和下载逻辑。

## 决策

- 一个 Worker 部署单元固定按 `Weight Bootstrap -> Model App/ComfyUI -> Worker Agent` 启动。
- Weight Bootstrap 只按显式环境变量和模型运行时清单准备权重，校验大小和 SHA-256，成功后退出；失败以权重阶段错误码退出，不启动 Agent。
- Model App 只在 loopback 暴露 Model App Contract，并可在内部启动或连接 ComfyUI；ComfyUI API 不对外暴露。
- Worker Agent 保持模型无关，主动连接 Worker Control API，并通过 loopback 调用 Model App，负责租约、输入/输出、心跳、取消和排空。
- 单镜像由 `worker-entrypoint.sh` 负责编排；`bundle-entrypoint.sh` 仅作为旧部署名称的兼容包装。多容器部署可以把三个阶段拆成 init、Model App 和 sidecar，但合同不变。
- 隔离权重探测通过 `H3_WEIGHT_DOWNLOAD_PROBE_ONLY=true` 显式启用，并要求同时开启运行时下载；探测强制重新下载清单中的全部权重、逐项校验后退出，不启动 Model App 或 Worker Agent。下载进度只写容器 stdout/stderr，且不记录完整 URL、签名参数或凭证。
- 平台只使用发布时保存的镜像地址、固定 digest 和运行变量，不读取 OCI 镜像业务 Manifest；运行时清单属于模型 Worker 自己的显式配置。

## 结果

- 节点启动日志和故障状态能区分 `weight bootstrap`、Model App/ComfyUI 和 Agent 注册三个阶段。
- 通用 Agent 不需要理解 H3、ComfyUI 或权重文件名，其他模型可以复用同一 Agent 和 Worker Contract。
- Agent 只有在 Model App `/health/ready` 成功后才注册，Rollout 的 validating 阶段不会把未就绪的服务当成可接单 Worker。
- 权重下载问题可以在不注册 Worker 的一次性探测实例中独立定位，避免把网络、权重和 Model App readiness 混成同一个故障阶段。

## 回滚

旧镜像仍可使用 `bundle-entrypoint.sh`，该脚本会转发到新的 `worker-entrypoint.sh`。若必须回滚镜像版本，不需要修改控制面协议或数据库；回滚目标仍按固定 digest 逐机执行。
