# H3 ComfyUI 启动更新变量真实验收

日期：2026-08-30  
环境：本地最新 Astra 控制面 + 共绩真实 Provider（实验用途）

## 验收目标

验证镜像启动时注入 `COMFYUI_VERSION=0.34.0` 是否会把镜像内的 ComfyUI 从当前版本更新到最新版本；更新成功后再进行多参考生成。根据用户要求，本次不使用镜像预热，不把旧节点作为验收依据。

## 版本和镜像

| 项目 | 实际值 |
| --- | --- |
| 镜像 | `harbor.suanleme.cn/public-hub/minimax-h3-comfyui:minimax-h3-20260820164830432` |
| OCI manifest digest | `sha256:b86363a57cb8b32f014e74ed504634a21cf483b9ae2ed16f13467574ffb60338` |
| ComfyUI 最新源码 | `v0.34.0`，master `8a33128f2f8c5585c57486c07de481241e70a39c` |
| 原镜像运行版本 | `0.31.0` |
| 远端端口 | `8188,3000` |
| 启动命令 | `python main.py --listen 0.0.0.0 --enable-cors-header "*"` |

## 实际执行顺序

1. 控制面使用加密凭证读取共绩 Token，同步库存；5090 天津一区库存和价格读取成功。
2. 创建 direct-comfyui 实验发布，策略 `skip_prewarm=true`，没有产生新的 `prewarm` 操作。
3. 通过共绩 Deployment 创建两台 5090；两台资源 ID 为 `3025645`、`3025667`，均登记 8188/3000 公网端点并进入 `ready`。
4. 对两台 8188 端点调用 `/system_stats` 和 `/object_info`，HTTP 200；返回 ComfyUI `0.31.0`，官方节点 `MiniMaxH3ReferenceToVideo` 可见。
5. 创建第三台仅用于启动变量验证的实验 Replica（资源 ID `3025757`）。该 Release 的运行环境包含 `COMFYUI_VERSION=0.34.0`，同时由控制面自动注入正确的 `CMD`。
6. 第三台端点探活成功，但 `/system_stats` 仍返回 `comfyui_version: 0.31.0`，`required_frontend_version: 1.48.7`，`installed_templates_version: 0.11.37`。
7. 通过管理 API 的批量回收入口提交三台 Replica；三个 `terminate` Provider operation 均为 `succeeded`，端点和实例均为 `terminated`。

## 结论

`COMFYUI_VERSION` 不是该镜像启动器支持的运行时更新变量。它被注入后不会触发 `git pull`、重新安装或核心版本替换；真实结果仍为 ComfyUI `0.31.0`。镜像也未暴露可用的 ComfyUI Manager 更新 API（`/manager`、`/api/update_comfyui` 等均为 404）。因此在更新机制实现前，不能声称已完成“更新后多参考生成”验收，也没有继续消耗 GPU 提交生成任务。

要使用 `0.34.0`，应构建并发布新的不可变镜像（或让入口脚本显式执行固定 commit 的更新流程），重新解析 OCI digest，通过新 Release 发布后再做多参考验收；不能依赖一个未定义的环境变量。

## 代码修正

`apps/worker-dispatcher/src/workflow.ts` 已切换多参考图/视频/音频图到镜像实际提供的官方 `MiniMaxH3ReferenceToVideo` 节点，使用 FL2VA 权重、4-step Euler/simple 采样、24 FPS、`CreateVideo` + `SaveVideo`。参考图上限修正为 9 张，并修复混合素材节点编号碰撞；对应单测全部通过。

旧的 Work-Fisher Ref2VA 模板文件保留，未覆盖或混用。

## 检查记录

- `bun test apps/worker-dispatcher/src/workflow.test.ts`：3 passed。
- 两台普通 direct-comfyui 实例和一台更新变量实验实例：Provider provision、端点登记、readiness、批量 reclaim 全部完成。
- 未运行多参考生成：前置版本更新条件未满足；继续生成会违反本验收顺序。

