# H3 Model App 运行时准备

这里放置基于 Work-Fisher `Ref2VA` 参考媒体链路的 H3 Worker。一个 Worker 由三个阶段组成：一次性权重准备、H3 Model App/ComfyUI 服务、标准 Bun Worker Agent。镜像包含无模型的 Python HTTP 适配器和固定 API-format workflow；ComfyUI、所有自定义节点和 CUDA/PyTorch 依赖必须在派生镜像构建阶段固定，容器启动阶段只允许按清单校验/下载权重。

实施依据：

- [Model App 编写规范](../../docs/16-model-app-implementation.md)
- [Worker Contract](../../docs/05-model-worker-contract.md)
- [10Eros ComfyUI 部署](../../docs/11-10eros-comfyui-deployment.md)
- [Work-Fisher H3 Model App 准备](../../docs/20-work-fisher-h3-model-app-preparation.md)

生产镜像必须固定 OCI digest、ComfyUI commit、自定义节点 commit、workflow hash、权重 hash、Attention backend、Block Cache 参数和输出 Schema。

## 联合镜像构建

该 Dockerfile 构建的是完整联合运行时：CUDA、PyTorch、ComfyUI、固定自定义节点、H3 Model App 和 Bun Worker Agent 均进入同一个 OCI 镜像。第三方源码快照通过 named context 传入；不要把 `docs/third-party` 直接复制进默认构建上下文，也不要把任何权重放入上下文。

在具备 Docker Buildx 的构建机上生成共绩使用的 x86_64 镜像：

```bash
docker buildx build \
  --build-context thirdparty=./docs/third-party \
  --platform linux/amd64 \
  --tag <registry>/<repository>:<release> \
  --push \
  --file model-workers/h3/Dockerfile .
```

构建阶段会执行 `build_smoke.py`，验证工作流节点、Python AST、运行时文件和空权重目录；默认 `H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED=false`。本地只需使用 `--load` 做镜像元数据检查，不启动联合镜像、不运行 ComfyUI、不执行真实推理。共绩测试实例启动时，才由显式的隔离 Profile 按 `weight-manifest.json` 下载或挂载经过审核的权重。

镜像内的阶段关系固定为：`worker-entrypoint.sh` 先同步执行 `asset_bootstrap.py`，成功后由 `model_app_launcher.py` 启动 H3 Model App（其内部可启动同容器 `127.0.0.1:8188` 的 ComfyUI），Model App 的 `/health/ready` 通过后再启动 `/opt/astra/apps/worker-agent/src/main.ts`。Worker Agent 与 Model App 同属一个 Replica，但模型进程不访问平台控制面、数据库、队列或供应商 API；权重失败不会进入 Agent 注册阶段。

```mermaid
flowchart LR
    B["asset_bootstrap.py\n权重下载/挂载 + 校验"] --> L["model_app_launcher.py"]
    L --> M["H3 Model App\nlocalhost:9000"]
    M --> Q["ComfyUI\nlocalhost:8188"]
    M --> R["/health/ready"]
    R --> A["Bun Worker Agent\n控制面 + 任务代理"]
    A --> C["Worker Control API"]
    A --> M
```

## 启动契约

基础镜像默认不下载任何文件。测试 Provider 必须显式设置：

```text
H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED=true
H3_WEIGHT_MIRROR_ENDPOINT=https://hf-mirror.com
H3_WEIGHT_MANIFEST=/etc/astra/h3/weight-manifest.json
H3_WEIGHT_ROOT=/var/lib/astra/h3/weights
H3_WEIGHT_ALLOWED_HOSTS=hf-mirror.com,cdn-lfs.hf-mirror.com,cdn.hf.co,cdn-lfs.hf.co,xethub.hf.co
H3_WEIGHT_DOWNLOAD_MAX_RETRIES=2
H3_WEIGHT_DOWNLOAD_PROBE_ONLY=false
HTTPS_PROXY=http://<approved-proxy>
H3_MODEL_APP_COMMAND_JSON=["python3","/opt/astra/h3/server.py"]
H3_COMFYUI_URL=http://127.0.0.1:8188
H3_COMFYUI_INPUT_DIR=/opt/comfyui/input
H3_COMFYUI_OUTPUT_DIR=/opt/comfyui/output
H3_COMFYUI_COMMAND_JSON=["python3","/opt/comfyui/main.py","--listen","127.0.0.1","--port","8188"]
H3_SMOKE_EXECUTION_ENABLED=true
```

清单中的每个条目必须有 HTTPS URL、固定 revision 对应的路径、目标相对路径、字节数和 SHA-256。下载先写 `.partial`，校验通过后原子替换；大小或哈希不匹配会让容器以配置错误退出。代理变量由 Python 标准库读取，内部地址应通过 `NO_PROXY` 绕过代理。

稳定 Profile 应设置 `H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED=false`，由 Provider 预热流程把已审核的内部 Weight Artifact 放到同一个 `H3_WEIGHT_ROOT`，Model App 只做本地校验。稳定 Replica 不允许访问 Hugging Face、hf-mirror.com 或其他公网模型源。

`MODEL_APP_RELEASE` 是 Model App 启动时的必填运行变量，但不属于 Release 环境变量表单，也不应填写 `<release-id>` 占位值。Rollout Controller 会把实际的 `release_id` 同时注入 `MODEL_APP_RELEASE` 和 `WORKER_RELEASE_ID`；两者必须完全一致，否则 Agent 会拒绝注册或报告 `model_app_release_mismatch`。同样，`WORKER_*` 变量由平台按每个 Replica 注入，模型方只提供上面的 H3/ComfyUI 运行变量。

### 权重下载探测

在隔离的 GPU 测试实例中，将 `H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED=true` 与 `H3_WEIGHT_DOWNLOAD_PROBE_ONLY=true` 一起设置。入口会强制重新下载清单中的每个权重，逐项输出 `weight_download_started`、`weight_download_progress`、`weight_verified` 等 JSON 日志，并在全部成功后输出 `weight_download_probe_complete` 后退出 0。探测模式不会启动 ComfyUI、Model App 或 Worker Agent，也不会注册节点或接收任务；失败时退出 78，算力平台可直接依据 stdout/stderr 定位失败权重。日志不包含完整源 URL、签名查询参数、代理凭证或 Token，详细下载日志不回传 Astra 主服务。

`H3_MODEL_APP_COMMAND_JSON` 必须是非空 JSON 字符串数组。基础镜像不会安装 ComfyUI、Python 包、节点或其他模型资产，也不会在本地提供确定性产物来代替真实推理。默认命令启动 `src/server.py`，它只代理同容器 `127.0.0.1:8188` 的 ComfyUI API；模型团队需要在派生镜像中加入固定 ComfyUI、节点和 CUDA/PyTorch 依赖。可以通过 `H3_COMFYUI_COMMAND_JSON` 让适配器以无 shell 子进程启动已经打入镜像的 ComfyUI，也可以由镜像 supervisor 启动它；两种方式都不会在启动时安装或下载依赖。

## Work-Fisher 运行合同

- `workflow_ref2va_api.json` 是从用户提供的 72 节点 UI graph 中冻结的 Group 63 参考媒体子图，不包含布局、预览 URL 或 RunningHub 路径。
- `MiniMaxH3AudioConditioningT8`、`MiniMaxH3MultiRateSamplerEXPT8`、`MiniMaxH3MemoryEfficientSageAttentionPatch`、`LoraLoaderBypassModelOnly` 和 `VHS_VideoCombine` 的版本必须与 Release Manifest 一起固定。
- `input_files` 中的 `image`、`video`、`audio` 会被按角色复制到 ComfyUI input 目录：图片连接 `ref_images`/首尾帧，视频通过 `LoadVideo -> GetVideoComponents` 连接 `ref_videos` 与对应音频，音频连接 `ref_audios`。复制是字节级操作，不转码。
- 适配器只调用 `/prompt`、`/history/{prompt_id}` 和 `/interrupt`，不把 ComfyUI API 暴露给业务调用方，也不让 ComfyUI 访问平台数据库、队列、Provider 或 S3。
- ComfyUI history 中的 MP4 被原样复制到 Attempt `output_dir`，随后用 `ffprobe` 做完整解码、尺寸、时长、FPS、音轨和 hash 验证，产物 manifest 的 `transformations` 保持空数组。

`weight-manifest.json` 登记了本工作流实际加载的五个权重及固定 Hugging Face revision、大小和 LFS SHA-256。清单是下载合同，不代表仓库包含任何权重；提交前必须运行 `bun run model-artifacts:check`。
