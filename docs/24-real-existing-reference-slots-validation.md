# MiniMax H3 现有参考槽位真实联调验收

## 范围

本次验收使用 Harbor 中现有的 MiniMax H3 ComfyUI 节点和 FL2VA/Ref2VA 兼容路径，未升级 ComfyUI、未替换节点、未执行镜像预热。控制面使用本地最新代码，Provider 使用共绩真实 5090 实例。

- 镜像：`harbor.suanleme.cn/public-hub/minimax-h3-comfyui:minimax-h3-20260820164830432`
- 固定 OCI digest：`sha256:b86363a57cb8b32f014e74ed504634a21cf483b9ae2ed16f13467574ffb60338`
- Release：`release_01a05217-e15a-7000-8d33-b613853d7449`
- Alias：`minimax-h3-real-e2e`
- Pool：`direct_comfyui`，跳过预热，预算上限 `3000` minor CNY
- 启动命令：`python main.py --listen 0.0.0.0 --enable-cors-header "*"`
- 端口：`8188`（ComfyUI API）和 `3000`（管理/辅助服务）

## 真实算力

| Replica | 共绩资源 | GPU | 8188/3000 端点 | 最终状态 |
| --- | ---: | --- | --- | --- |
| `replica_01a05219-2e2e-7001-9bb6-2e95e808404c` | `3026116` | 5090 x 1 | 已登记公网 host/port，各 generation 保留 | terminated |
| `replica_01a05218-e2a9-7001-bde3-cbf30cdba044` | `3026111` | 5090 x 1 | 已登记公网 host/port，各 generation 保留 | terminated |

Provider operation `manual-reclaim:*` 均为 `succeeded`。回收后两台机器历史 generation 的 12 条端点记录（每台包含 8188、3000）均为 `expired`，避免已终止公网地址继续参与调度。

## 已完成的多参考生成

第一轮使用 3 张参考图、1 个参考视频和 1 个参考音频，任务均完成并写入 MinIO：

| Task | 分辨率 | 时长/FPS | 结果 |
| --- | --- | --- | --- |
| `task_01a0522b-6ec5-7000-96a9-4c1ea4b143dd` | 768x432 | 5s / 24 | completed，约 478,711 bytes |
| `task_01a0522b-6f36-7000-a11e-ce13b8d022c9` | 1280x720 | 5s / 24 | completed，约 1,990,123 bytes |

第二轮通过公开 API 直接传入 HTTPS URL，验证 URL 输入边界和相同的参考槽位：

- 3 个 `image/jpeg` URL，角色均为 `reference_image`
- 1 个 `video/mp4` URL，角色为 `reference_video`
- 1 个 `audio/mpeg` URL，角色为 `reference_audio`
- `audio.mode=reference`、`resolution=0.5mp`、`duration=5`

API 首先将 URL 下载到控制面并纳入正常 File/S3 生命周期，再由 Dispatcher 上传到远端 ComfyUI input 目录。任务如下：

- Task：`task_01a0523b-67be-7000-9d09-78ba41e38e5b`
- Attempt：`attempt_01a0523b-68ad-7001-bb60-bc1c2ec0c124`
- ComfyUI `prompt_id`：`0c72c8ab-90d1-4119-98fe-15bd7d6c19d5`
- 结果：`completed`；Attempt `completed`；Lease `released`；Dispatch `completed`
- 输出：`video/mp4`，768x432，24 FPS，5 秒，双声道，472,878 bytes
- SHA-256：`84778dbc34713503b48ad9ce52c72027c24ff7ce1f25d663a49618ef59a42920`
- 生成耗时：约 `92.029` 秒

公共任务查询响应已包含任务 ID、状态、创建/开始/结束时间、生成耗时、输出 File ID、输出 URL、MIME、SHA-256、尺寸、FPS、时长和音频声道。

## 控制面和管理台验证

使用本地控制面 bundle 和主动 Dispatcher 完成调度，不使用 Worker Agent 长轮询领取。管理台浏览器验收确认：

1. 概览页显示最新 H3 任务为 `completed`。
2. 容量页显示共绩库存，包含 5090 单卡库存和价格。
3. 算力实例页显示两台目标 Replica、共绩资源 ID、GPU 和 `ready` 状态。
4. 通过管理 API 执行单实例回收和批量回收，返回 `202` 和对应 operation key。
5. Provider reconcile 完成后 Replica 为 `terminated`，端点为 `expired`。

## 本次修复

真实联调发现远端镜像只开放 `/upload/image`，旧 Dispatcher 对 `/upload/video` 会收到 405。现已统一通过 `/upload/image` 上传媒体，并保留原文件名供 `LoadVideo`/`LoadAudio` 节点读取。

同时，Provider terminate 成功时现在在同一事务中立即使 Replica 的公网端点过期；不再依赖下一次 Provider snapshot 才关闭端点。Dispatcher 的所有异常路径也会释放 direct Attempt、Lease 和 admission reservation。

## 可复现检查

```text
bun test apps/worker-dispatcher/src/workflow.test.ts
bunx tsc --noEmit -p tsconfig.json
```

真实联调使用的本地环境必须显式设置 `ASTRA_LOCAL_ENABLE_REAL_PROVIDER=true`、`ASTRA_REAL_RUN_MAX_COST_MINOR`、`ASTRA_REAL_RUN_AUTO_RECLAIM=true` 和 `ASTRA_REAL_RUN_MAX_REPLICAS=2`。Token 只从仓库外凭证注入，不进入代码、数据库明文、日志或本文件。

## 未覆盖和残余风险

- 本次只验收镜像当前已有参考槽位；未进行节点升级、自更新或新增自定义节点注册。
- I2V/R2V 独立 profile、端点故障轮换和 `/prompt` 超时后的远端对账仍需单独演练。
- 当前本地 S3 预签名输出 URL 是 `localhost` 地址，适合本地闭环，不代表生产公网域名配置。
