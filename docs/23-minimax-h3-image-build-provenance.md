# MiniMax H3 镜像构建溯源

日期：2026-08-30  
对象：`harbor.suanleme.cn/public-hub/minimax-h3-comfyui:minimax-h3-20260820164830432`  
镜像 digest：`sha256:b86363a57cb8b32f014e74ed504634a21cf483b9ae2ed16f13467574ffb60338`

## 结论

GitHub 仓库 [`shaozheng0503/minimax-h3-video-api`](https://github.com/shaozheng0503/minimax-h3-video-api) 不是这个 Harbor 镜像的构建仓库。仓库 HEAD（`326d9ccc6c12e9e986a3623a71b862298b6b1e73`）只包含 README、文档、Python SDK、benchmark 脚本和 workflow JSON；根目录没有 Dockerfile、Compose、entrypoint、CI 构建配置或 ComfyUI 源码。

该仓库的代码运行在一个已经启动的 ComfyUI 实例上，通过 `/prompt`、`/history/{prompt_id}`、`/view`、`/upload/*` 和 `/interrupt` 等 HTTP 接口提交和回收任务。README 将 Harbor 镜像描述为“共绩预制镜像”，并没有声明它由该 GitHub 仓库构建。

Harbor 的公开 artifact 元数据和 BuildKit history 则显示，镜像来自另一个未公开的构建上下文：它以 NVIDIA CUDA 基础镜像为基础，构建时拉取 ComfyUI、复制 H3 权重和 workflow，再放入 `comfyui-api` 启动器。没有证据表明该上下文就是上述 GitHub 仓库。

## Harbor 镜像事实

| 项目 | 事实 |
| --- | --- |
| 架构 | `linux/amd64` |
| 镜像大小 | 67,372,841,013 bytes（约 62.7 GiB） |
| push 时间 | 2026-08-20 08:54:45 UTC |
| config digest | `sha256:78a31b31e6efa15207a2cdbc87d9c55ac0623ca6667b6929dc09658653f5cfac` |
| WorkingDir | `/comfyui/ComfyUI/` |
| Entrypoint | `./comfyui-api` |
| 内置默认 CMD | `python main.py --listen 0.0.0.0` |
| CUDA | CUDA `13.0.3`，NVIDIA CUDA/cuDNN 基础层 |
| Python | Python `3.12`、`python-is-python3`、pip |
| 辅助工具 | git、curl、ffmpeg、build-essential、`comfy-cli` |

镜像 config 没有 `org.opencontainers.image.source`、ComfyUI commit 或应用版本 label；只有 NVIDIA 基础镜像的维护者、CUDA/cuDNN 和 Ubuntu 24.04 相关信息。因此不能从 OCI label 追溯到一个源码仓库或可重复的应用 commit。

## BuildKit history 重建

Harbor `additions/build_history` 的非空层按顺序显示：

1. 使用 Ubuntu 24.04/NVIDIA CUDA 13.0 基础层，并将 Ubuntu 软件源切换到清华镜像。
2. 安装 Python 3.12、pip、git、curl、ffmpeg；再从 PyTorch CUDA 13.0 index 安装 `torch` 和 `torchvision`。
3. 在 `/comfyui/` 执行：

   ```text
   git clone https://github.com/comfyanonymous/ComfyUI.git
   ```

   这条命令没有 branch、tag 或 commit 参数，所以构建使用的是构建时默认分支的 HEAD，而不是可复现的固定版本。构建发生在 2026-08-11；对应上游 commit `62b3c94bd45154f6486c7abf1b9efcacee96ea69` 的 `comfyui_version.py` 是 `0.31.0`。真实实例的 `/system_stats` 也返回 ComfyUI `0.31.0`。
4. 在 `/comfyui/ComfyUI/` 执行 `pip install -r requirements.txt --no-cache-dir && pip install comfy-cli --no-cache-dir`。
5. 从构建上下文复制模型文件：

   ```text
   models/diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors
   models/diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors
   models/vae/minimax_h3_audio_vae_fp32.safetensors
   models/vae/minimax_h3_video_vae_fp16.safetensors
   models/text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors
   ```

6. 设置 `COMFY_HOME`、`WORKFLOW_DIR`、`MODEL_DIR`、`OUTPUT_DIR`、`INPUT_DIR` 和 `STARTUP_CHECK_MAX_TRIES=300`，并把默认 `CMD` 设置为 `python main.py --listen 0.0.0.0`。
7. 将构建上下文里的 `comfyui-api` 复制到工作目录并 `chmod +x`，最后设置：

   ```text
   ENTRYPOINT ["./comfyui-api"]
   ```

   从 layer 中提取的文件是一个 stripped `ELF 64-bit` 可执行文件，包含 Node/V8 运行时符号；镜像中没有对应 TypeScript/JavaScript 源码或构建脚本，不能据此推断其完整实现。
8. 最后层还写入了 `user/default/workflows/` 下的六个 H3 T2V/I2V/R2V workflow，以及一个历史输出视频和 ComfyUI 用户数据库文件。这些是镜像快照内容，不是 `minimax-h3-video-api` 仓库的 Docker 构建产物。

## 工作流和节点

镜像内的 R2V workflow 使用官方节点 `MiniMaxH3ReferenceToVideo`、`MiniMaxH3SigmaShift`、`SamplerCustomAdvanced`、`CreateVideo` 和 `SaveVideo`。没有在 BuildKit history 中看到单独 `git clone` 或 `pip install` 的第三方 custom-node 仓库。R2V workflow 的 UI JSON 目前只连接了部分参考输入；节点是否显示更多槽位由该 ComfyUI 版本的动态输入机制决定，不能把这个 UI 快照当作平台 API 的 schema。

GitHub 项目里的 `docs/minimax_h3_turbo_api.json` 是另一个 API-format 的工作流示例，SDK 每次在客户端组装 JSON 后提交给远端 ComfyUI；它本身不安装节点、不升级 ComfyUI，也不构建镜像。

## 更新机制判断

镜像 config 只声明了 `CMD`、路径变量和 CUDA 环境变量，没有 `COMFYUI_VERSION` 或更新 commit 变量。入口是编译后的 `comfyui-api`，不是 `python` 直接启动；对真实实例注入 `COMFYUI_VERSION=0.34.0` 后，`/system_stats` 仍返回 `0.31.0`。`/manager`、`/api/update_comfyui` 等更新接口也返回 404。

因此：

- 启动时注入环境变量只能覆盖供应商启动器明确读取的配置；不能凭空触发 ComfyUI 更新。
- 这个镜像没有可验证的运行时自更新入口。修改节点或升级 ComfyUI 必须构建新的 OCI 镜像，固定 ComfyUI commit 和所有依赖/节点版本，然后重新解析并发布 digest。
- 不能在生产 rollout 中重新解析 mutable tag，也不能把 `COMFYUI_VERSION` 当成已支持的合同字段。

## 对 Astra 的接入影响

Astra 应把该镜像视为一个外部、不可变的实验 Release：记录 Harbor digest、ComfyUI 实测版本、可见节点和 workflow 哈希；`dispatch_mode=direct_comfyui` 只依赖稳定的 ComfyUI HTTP 合同。需要 ComfyUI 新版本或更大参考素材槽位时，流程应是“新构建上下文 -> 固定 commit -> 镜像 smoke/readiness/capabilities -> 新 digest Release -> 多参考验收”，而不是在 Replica 启动后修改容器文件系统。

本次没有再次拉取约 62.7 GiB 的镜像层，也没有把权重、输出视频或测试凭证写入仓库。

## 复核入口

以下公开只读接口可复核本记录（不需要下载镜像层）：

- Harbor artifact：`/api/v2.0/projects/public-hub/repositories/minimax-h3-comfyui/artifacts/sha256:b86363a57cb8b32f014e74ed504634a21cf483b9ae2ed16f13467574ffb60338`
- OCI manifest：`/v2/public-hub/minimax-h3-comfyui/manifests/minimax-h3-20260820164830432`
- BuildKit history：`/api/v2.0/projects/public-hub/repositories/minimax-h3-comfyui/artifacts/sha256:b86363a57cb8b32f014e74ed504634a21cf483b9ae2ed16f13467574ffb60338/additions/build_history`
- GitHub 树：`https://api.github.com/repos/shaozheng0503/minimax-h3-video-api/git/trees/main?recursive=1`
