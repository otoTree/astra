# Work-Fisher MiniMax H3 Model App 准备方案

## 1. 目标与边界

Work-Fisher 合集作为当前 MiniMax H3 参考媒体生成视频的主力研究输入。平台先把它转换为一个固定的 Model App Release，再由 Bun Worker Agent 通过 localhost Worker Contract 调用。业务调用方不接触 ComfyUI `/prompt`，也不能提交任意工作流图。

本阶段交付的是工作流登记、固定 API-format 子图、协议映射、镜像启动契约和远端 GPU 测试方案。真实 H3/10Eros 推理、质量批准和性能结论仍由模型团队在隔离算力环境完成；本机不会下载或运行权重。

```mermaid
flowchart LR
  API["Public API\n视频创建"] --> Task["Task\nresolution + input_files"]
  Task --> Agent["Bun Worker Agent"]
  Agent --> App["H3 Model App\n127.0.0.1 HTTP"]
  App --> Comfy["ComfyUI\n固定 API-format workflow"]
  Comfy --> Cache["远端 GPU 挂载卷\n按 SHA-256 权重缓存"]
  App --> Manifest["原始输出 manifest"]
  Agent --> S3["S3\n原始产物字节"]
```

关键边界：

- OCI 镜像只包含固定的 ComfyUI、Python/CUDA 运行时、自定义节点、Model App 适配器、工作流模板和 Release Manifest，不包含几十 GB 权重。
- 测试镜像可以在远端 GPU 容器首次启动时下载权重，但文件写入 Provider 提供的独立持久卷或本地 NVMe，不是写入 OCI 镜像层。
- `H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED` 默认必须为 `false`；只有隔离测试 Provider Profile 显式设置为 `true` 才允许下载。
- 本地 Bun/Compose、CI、默认 Helm 和平台控制面不下载权重，不访问 Hugging Face 或 `hf-mirror.com`。
- Model App 的网络出口只为测试启动阶段的固定权重源开放；推理就绪后应收紧为无模型外网访问。平台 API、数据库、Redis、Redis Streams、Provider 和 S3 仍由 Agent/控制面负责。

## 2. Work-Fisher 结构与主路径

源文件及哈希登记在 [工作流索引](./workflows/README.md)。它是 UI workflow collection，不是 API-format workflow，包含三组示例：

| 分组 | 用途 | 当前决定 |
| --- | --- | --- |
| `文生图1` / Group 64 | T2VA 示例与提示词模板 | 保留为对照，不作为当前主路径 |
| `单图参考1` / Group 62 | 单图片参考生成视频 | 作为首个最小输入 smoke |
| `多图参考1` / Group 63 | 多图片、视频、视频音频和参考音频 | 作为主力 Ref2VA 候选 |

参考媒体主链的逻辑顺序为：

```mermaid
flowchart TD
  I["input_files\nimage/video/audio"] --> C["MiniMaxH3AudioConditioningT8\nRef2VA"]
  P["prompt + audio mode"] --> C
  R["aspect_ratio + resolution\nwidth/height"] --> C
  C --> L["联合 AV latent"]
  N["system seed\n由平台生成"] --> S["MultiRateSampler\n视频/音频 steps"]
  L --> S
  S --> D["MiniMaxH3AVDecodeT8"]
  D --> V["Video output"]
  D --> A["Audio output"]
  V --> M["Model App output manifest"]
  A --> M
```

合集中的 `RandomNoise` 示例使用固定 `123456789`，平台不能沿用这个值：公共 API 不暴露 seed，控制面生成系统随机 seed 并写入 Task 快照，重试沿用同一值。合集中的 `VHS_VideoCombine` 是 ComfyUI 示例输出节点；平台不接受它隐含的 RunningHub URL 或本地路径，Model App 必须将生成的原始文件和 manifest 放到 Attempt 输出目录。

## 3. 两档分辨率能力

Work-Fisher Release 当前使用两个像素面积档位，不把它们命名为行业视频标准。最终宽高必须由 Release 的 `resolution_matrix` 声明，不能由调用方任意传入：

| 公共档位 | 16:9 目标 | ComfyUI 32 倍数候选 | 说明 |
| --- | ---: | ---: | --- |
| `0.7mp` | 约 0.7 megapixels | `1152x640` | 低成本 smoke 和在线低延迟档 |
| `0.9mp` | 约 0.9 megapixels | `1280x736` | 默认生产质量档，需重新测显存 |
当前 H3 Release 暂不提供 `2.0mp`：实测可靠性不足，不能进入能力发现、模型列表或调度候选。`9:16`、`1:1` 和其他比例必须分别登记实际尺寸；如果某档位的显存安全门或输出合同未通过，Release 不得在 `/v1/models` 暴露该组合。

建议 H3 Release Manifest 片段：

```json
{
  "modalities": ["video"],
  "operations": ["generation"],
  "max_concurrency": 1,
  "capabilities": {
    "aspect_ratios": ["16:9", "9:16"],
    "resolutions": ["0.7mp", "0.9mp"],
    "resolution_matrix": {
      "16:9/0.7mp": {"width": 1152, "height": 640},
      "16:9/0.9mp": {"width": 1280, "height": 736}
    },
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    "fps": [24],
    "input_types": ["image", "video", "audio"],
    "input_roles": ["reference_image", "reference_video", "reference_video_audio", "reference_audio"],
    "audio_modes": ["native", "reference", "lock_source", "remix_source"]
  }
}
```

平台调度用每个档位独立的 GPU 秒基线和 P75/P95/EWMA 服务时间。不能用“15 秒输出”或像素面积倍率直接推导耗时；必须在目标 GPU 上测量预热、采样、AV 解码、输出写入和失败率。

## 4. 测试镜像的运行时下载

### 4.1 配置契约

权重清单已登记在 [`model-workers/h3/weight-manifest.json`](../model-workers/h3/weight-manifest.json)，包含固定 revision、路径、大小和 LFS SHA-256；模型团队仍需在隔离环境补充 safetensors header 摘要、许可证批准和实际下载后独立复核。容器下载器使用 [`model-workers/h3/weight-manifest.schema.json`](../model-workers/h3/weight-manifest.schema.json) 的机器校验格式。没有完整清单时，启动应失败在 `loading_failed`，不能按文件名猜测或下载最新版本。

测试 Provider 的环境变量建议如下：

```text
H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED=true
H3_WEIGHT_MIRROR_ENDPOINT=https://hf-mirror.com
H3_WEIGHT_MANIFEST=/etc/astra/h3/weight-manifest.json
H3_WEIGHT_ROOT=/var/lib/astra/h3/weights
H3_WEIGHT_ALLOWED_HOSTS=hf-mirror.com,cdn-lfs.hf-mirror.com,cdn.hf.co,cdn-lfs.hf.co,xethub.hf.co
H3_WEIGHT_DOWNLOAD_PROBE_ONLY=false
NO_PROXY=127.0.0.1,localhost,worker-control-api
H3_COMFYUI_COMMAND_JSON=["python3","/opt/comfyui/main.py","--listen","127.0.0.1","--port","8188"]
H3_SMOKE_EXECUTION_ENABLED=true
```

生产稳定 Profile 应改为：

```text
H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED=false
H3_WEIGHT_ROOT=/var/lib/astra/h3/weights
```

此时 Provider 预热先把内部 Weight Artifact 挂载或下载到同一 `H3_WEIGHT_ROOT`，Model App 只做本地哈希校验。`HF_ENDPOINT` 和代理配置不得进入稳定 Replica 的 NetworkPolicy、Secret 或日志。

`MODEL_APP_RELEASE` 虽然是 H3 Model App 启动所需的运行时变量，但由 Rollout Controller 从当前 Release 自动注入，不由模型方在 Release 环境变量中填写。平台会将同一个实际 Release ID 注入 `MODEL_APP_RELEASE` 和 `WORKER_RELEASE_ID`；手工填写占位值或其他 ID 会触发 `model_app_release_mismatch`。`WORKER_*` 变量同样属于每个 Replica 的平台注入值。

### 4.2 权重下载探测

需要验证公网/镜像下载链路时，使用隔离测试实例并显式设置：

```text
H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED=true
H3_WEIGHT_DOWNLOAD_PROBE_ONLY=true
```

该模式强制重新下载清单中的所有权重，逐项校验字节数和 SHA-256；它只运行 Weight Bootstrap，成功后退出 0，不启动 ComfyUI、Model App 或 Worker Agent。每个阶段的 JSON 日志直接输出到算力平台容器 stdout/stderr：`weight_check_started`、`weight_download_started`、`weight_download_progress`、`weight_download_attempt_failed`、`weight_verified`、`weight_bootstrap_ready` 和 `weight_download_probe_complete`。日志只包含权重名、相对目标、大小、尝试次数和源域名，不包含完整 URL、签名参数、Token 或代理凭证，下载明细不回传控制面。探测失败以 78 退出并保留明确错误码；探测实例完成后应立即回收，避免持续计费。

### 4.3 启动序列

```mermaid
sequenceDiagram
  participant R as Rollout Controller
  participant P as H3 container
  participant H as HF mirror
  participant V as Weight volume
  participant C as ComfyUI
  participant A as Worker Agent

  R->>P: 启动固定 image digest
  P->>P: 读取固定 Weight Manifest
  alt 测试 Profile 且显式开启
    P->>H: 按 revision/path 通过 HTTPS_PROXY 请求
    H-->>P: 字节流
    P->>V: .partial -> SHA-256 -> 原子 rename
  else 稳定 Profile
    P->>V: 读取内部 Artifact 已存在文件
  end
  P->>P: 校验大小、hash、header、许可证状态
  P->>C: 启动 ComfyUI loopback
  P->>C: 检查 object_info 与固定 API workflow
  P->>C: smoke / readiness / 显存门
  C-->>P: 通过
  P-->>A: capabilities + ready
```

下载器必须具备：文件锁、有限重试、断点续传、临时文件清理、磁盘配额、TLS 校验、重定向白名单和不记录完整签名 URL。哈希或大小不匹配直接 quarantine 并阻止就绪；不得在失败后自动换成 `main`、相似权重或官方 Ref2VA UNET。

### 4.4 网络和持久化注意

- 运行时下载发生在远端 Provider 实例，不发生在本机 Mac，也不发生在 OCI build 阶段。
- 权重卷必须独立于容器 writable layer，并按 digest 分目录；滚动发布可复用已验证缓存。
- 旧 Release 的权重缓存保留到回滚窗口结束；正在执行的 Attempt 和预热引用未释放前不得删除。
- 下载完成后可以将权重卷设置为只读挂载给 ComfyUI；Model App 不得在推理期间联网。
- 代理只服务权重下载，`NO_PROXY` 必须覆盖 Worker Agent、ComfyUI 和本地控制端点，避免内部请求绕出代理。

## 5. Model App 映射实现

仓库中的 [`model-workers/h3/workflow_ref2va_api.json`](../model-workers/h3/workflow_ref2va_api.json) 是 Group 63 的固定 API-format 子图（SHA-256：`ee0fceeb40f32009d4a913caae95dae211e0ee1fd095f79512f0ff5fc80f8e4d`），适配器位于 [`model-workers/h3/src/server.py`](../model-workers/h3/src/server.py)。它只允许覆盖下表字段；不能从 Worker 请求接受任意 ComfyUI 节点或外部 URL。

Model App 只允许从固定模板深拷贝并修改以下字段：

| 平台字段 | 工作流输入 | 规则 |
| --- | --- | --- |
| `prompt` | `MiniMaxH3AudioConditioningT8.prompt` | 正向提示词，按 `input_files` 顺序引用媒体标签 |
| `input_files[].type/role` | `ref_images.*`、`ref_videos.*`、`ref_video_audios.*`、`ref_audios.*` | 由 Agent 提供本地路径；严格按类型/角色映射 |
| `aspect_ratio + resolution` | `width`、`height` | 只使用 Release matrix 中的解析值；适配器再次 CAS 校验尺寸 |
| `duration` | `length` | 通过固定 24fps 对齐公式转换为合法帧数 |
| 系统 `seed` | `RandomNoise.noise_seed` | Worker Contract 内部字段，平台生成并固定；公共 API 不暴露 |
| `audio.mode` | `audio_mode` / 参考音频端口 | 能力不支持则拒绝，不静默退化 |
| Release profile | `MultiRateSampler`、SageAttention、LoRA、Block Cache | 只能切换已验收 Profile，不能由调用方直接提交节点参数 |

固定工作流中存在 `LoraLoaderBypassModelOnly`、`MiniMaxH3MemoryEfficientSageAttentionPatch` 和 `MiniMaxH3MultiRateSamplerEXPT8`，应分别登记为 `runtime_profile`：

- `quality-baseline`：不启用未经验收的 4-step LoRA/Block Cache；保持当前 20 步或模型团队签署的基线。
- `turbo-candidate`：只在候选 Release 开启 4 步 LoRA、MultiRateSampler 或 Block Cache，并记录质量、显存和耗时差异。
- `sageattention-candidate`：记录实际 CUDA backend 和版本；backend fallback 或编译失败直接阻断 readiness。

## 6. 发布和回滚

1. 运维填写模型镜像地址；控制面解析并固定 OCI digest。
2. 模型团队提交 Work-Fisher API-format 子图、节点 commit、Weight Manifest 和两档能力矩阵。
3. Provider Controller 为候选 Release 创建临时 GPU 实例，测试 Profile 才注入镜像端点和 runtime download 开关。
4. 容器完成下载/本地校验、ComfyUI 节点发现、固定输入 smoke、媒体解码、显存余量和 Worker Contract 检查。
5. 通过后再把 `0.7mp/0.9mp` 的已验收组合加入 Release 能力；`2.0mp` 在可靠性复评前保持禁用。旧 Release 关闭新任务并排空后回收。
6. 任一下载、节点、输出、错误率或成本门失败，候选保持 `accept_new_tasks=false`；回滚先切 Alias，再按稳定 digest 预热。

运行中任务默认完成，不因为镜像替换而杀掉正在采样的 Worker。新镜像下载失败不会影响旧版本和旧权重缓存。

## 7. 当前待交付与阻断项

| 项目 | 当前状态 | 责任 |
| --- | --- | --- |
| Work-Fisher 原始 JSON | 已纳入仓库，SHA-256 已登记 | 平台 |
| API-format 子图和 Python ComfyUI 适配器 | 已落在 `model-workers/h3`，尚未接入真实 GPU | 平台/模型工程 |
| H3 UNET/CLIP/VAE/LoRA SHA-256 | 已登记固定地址、大小和 LFS SHA-256，完整文件未下载 | 模型工程/供应链 |
| ComfyUI 与自定义节点 commit | 研究版本已有，运行环境仍需核对 | 模型工程 |
| 0.7mp/0.9mp 显存与耗时 | 未在目标 GPU 实测 | 模型工程/SRE |
| 测试镜像 OCI digest | 尚未构建 | 发布工程 |
| 人工质量批准 | 未开始 | 模型团队 |

在这些阻断项完成前，平台只能演示合同参考实现和控制面流程，不能把 H3 结果标记为 stable，也不能声称已完成模型推理闭环。
