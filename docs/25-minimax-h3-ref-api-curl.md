# MiniMax H3 Ref 视频 API CURL 文档

本文档针对已经开放公共流量的模型别名 `minimax-h3-ref`。示例使用 Astra 公共 API，所有素材可以直接以 HTTPS URL 传入；服务端会先把 URL 导入平台文件生命周期，再派发到 H3 ComfyUI。文档中的 API Key、素材 URL 和 Task ID 均为占位符，不要把真实凭证写入代码仓库。

## 1. 基本信息

```text
API_BASE=https://fkfayfcmkidc.sealosbja.site
MODEL=minimax-h3-ref
```

认证使用项目绑定的 API Key：

```http
Authorization: Bearer astra_sk_<your-key>
Content-Type: application/json
```

`Idempotency-Key` 是可选请求头。省略时请求仍然可以创建任务，但网络超时后重试可能产生两个任务；需要可靠重试时请为每次业务请求使用一个稳定且唯一的键。键长度为 8-128 个可打印 ASCII 字符，同一项目、同一接口、同一键只能对应同一个请求内容。

## 2. 查询可用模型和能力

```bash
curl --request GET \
  --url 'https://fkfayfcmkidc.sealosbja.site/v1/models?type=video' \
  --header 'Authorization: Bearer astra_sk_<your-key>'
```

响应中的 `data[].id` 是创建任务时可用的模型 ID。当前 H3 公共模型的关键能力如下：

| 字段 | 当前可用值 | 说明 |
| --- | --- | --- |
| `id` | `minimax-h3-ref` | 公共模型别名；服务端会在任务中记录解析后的 Release |
| `operations` | `generation`, `edit` | 当前首期实际使用 `generation`；编辑能力仍受 Release 声明约束 |
| `aspect_ratio` | `16:9` | 当前 H3 只开放横向 16:9 |
| `resolution` | `0.5mp`, `1mp` | 分别解析为 `768x432`、`1280x720` |
| `duration` | `4`, `5`, `10`, `15` | 单位为秒，必须使用整数 |
| `fps` | `24` | 服务端固定，不能在创建请求中传 `fps` |
| `audio.mode` | `native`, `none`, `reference` | `reference` 需要参考音频素材 |
| 图片角色 | `reference_image`, `first_frame`, `last_frame` | 当前工作流最多 9 张参考图；首帧和尾帧各 1 张 |
| 视频角色 | `reference_video`, `source_video` | 参考视频最多 3 个；编辑路径的源视频最多 1 个 |
| 音频角色 | `reference_audio`, `reference_video_audio`, `source_audio` | 参考音频最多 3 个；源音频最多 1 个 |
| `input_files` | 最多 15 个 | 同一 `url`/`file_id` 不能重复；类型和角色必须匹配 |

不要把 `local-reference-release` 的 `0.2mp` 能力用于 H3；它是另一个 Release。H3 也不接受 `720p`、`seed`、`fps` 或 `negative_prompt` 这些字段。

## 3. 创建视频任务

### 3.1 纯文本生成（无参考素材）

```bash
curl --request POST \
  --url 'https://fkfayfcmkidc.sealosbja.site/v1/videos/generations' \
  --header 'Authorization: Bearer astra_sk_<your-key>' \
  --header 'Content-Type: application/json' \
  --header 'Idempotency-Key: h3-t2v-20260830-001' \
  --data '{
    "model": "minimax-h3-ref",
    "prompt": "电影感的雨夜街道，镜头缓慢向前推进，霓虹灯倒映在湿润路面",
    "aspect_ratio": "16:9",
    "resolution": "0.5mp",
    "duration": 5,
    "audio": {
      "mode": "native"
    },
    "priority": "online",
    "metadata": {
      "client_request_id": "demo-001"
    }
  }'
```

### 3.2 多参考素材生成（图片、视频、音频）

每个输入都必须提供 `url` 或 `file_id`，不能同时提供，也不能只提供一个裸 URL 字符串。URL 必须是可由控制面访问的 `https://` 地址，并返回与 `type` 一致的媒体。

```bash
curl --request POST \
  --url 'https://fkfayfcmkidc.sealosbja.site/v1/videos/generations' \
  --header 'Authorization: Bearer astra_sk_<your-key>' \
  --header 'Content-Type: application/json' \
  --header 'Idempotency-Key: h3-multi-ref-20260830-001' \
  --data '{
    "model": "minimax-h3-ref",
    "prompt": "保持人物和服装身份一致，让人物在城市夜景中自然行走，镜头平稳跟拍",
    "input_files": [
      {
        "url": "https://assets.example.cn/reference/person-01.jpg",
        "type": "image",
        "role": "reference_image"
      },
      {
        "url": "https://assets.example.cn/reference/person-02.jpg",
        "type": "image",
        "role": "reference_image"
      },
      {
        "url": "https://assets.example.cn/reference/style.jpg",
        "type": "image",
        "role": "reference_image"
      },
      {
        "url": "https://assets.example.cn/reference/motion.mp4",
        "type": "video",
        "role": "reference_video"
      },
      {
        "url": "https://assets.example.cn/reference/music.mp3",
        "type": "audio",
        "role": "reference_audio"
      }
    ],
    "aspect_ratio": "16:9",
    "resolution": "0.5mp",
    "duration": 5,
    "audio": {
      "mode": "reference"
    },
    "priority": "online",
    "metadata": {
      "scene": "city-night",
      "client_request_id": "multi-ref-001"
    }
  }'
```

### 3.3 使用已上传的 `file_id`

如果调用方已经完成 File API 上传和严格验证，可以把单个输入改为：

```json
{
  "file_id": "file_019b0...",
  "type": "image",
  "role": "reference_image"
}
```

同一个请求中 `url` 和 `file_id` 可以混用，但每个元素必须严格二选一。

## 4. 创建请求字段详解

### 必填字段

| 字段 | 类型 | 可用值/限制 | 说明 |
| --- | --- | --- | --- |
| `model` | string | `minimax-h3-ref` 或 `/v1/models` 返回的有效 Release ID | 模型别名会在创建事务中解析为固定 Release |
| `prompt` | string | 1-20,000 个 UTF-8 字符 | 正向提示词；原文会按平台规则加密保存 |
| `aspect_ratio` | string | H3 当前只有 `16:9` | 必须和 `resolution` 组合命中能力矩阵 |
| `resolution` | string | `0.5mp` 或 `1mp` | `0.5mp` 为 768x432；`1mp` 为 1280x720 |
| `duration` | integer | `4`、`5`、`10`、`15` | 输出目标时长，单位秒 |

### `input_files[]`

| 字段 | 可用值 | 说明 |
| --- | --- | --- |
| `url` | HTTPS URL | 与 `file_id` 二选一；服务端下载并导入后才进入调度 |
| `file_id` | 平台 File ID | 与 `url` 二选一；必须为当前项目已验证且未过期的文件 |
| `type` | `image`、`video`、`audio` | 必须和真实 MIME/解码结果一致 |
| `role` | 见下表 | 决定素材在工作流中的条件槽位；数组顺序会被保留 |

角色与数量上限：

| `type` | 允许的 `role` | 单请求上限 |
| --- | --- | ---: |
| `image` | `reference_image` | 9 |
| `image` | `first_frame` | 1 |
| `image` | `last_frame` | 1 |
| `video` | `reference_video` | 3 |
| `video` | `source_video` | 1 |
| `audio` | `reference_audio` | 3 |
| `audio` | `reference_video_audio` | 3 |
| `audio` | `source_audio` | 1 |

平台总上限为 15 个输入。H3 当前已有工作流的实际槽位是图片 9、视频 3、音频 3；超过上限会在创建阶段返回能力错误。

### `audio`

| 字段 | 可用值 | 所需素材 |
| --- | --- | --- |
| `mode` | `native` | 模型生成音频；未传 `audio` 时默认此值 |
| `mode` | `none` | 只交付视频轨 |
| `mode` | `reference` | 至少一个 `reference_audio` 或 `reference_video_audio` |
| `mode` | `lock_source` | 需要 `source_audio`；当前 H3 公共能力未开放 |
| `mode` | `remix_source` | 需要 `source_audio`；当前 H3 公共能力未开放 |
| `source_mix` | 0-1 数字 | 仅 `remix_source` 有效；当前 H3 公共能力未开放 |

对 H3 公共模型，实际请求只推荐 `native`、`none`、`reference`。`source_mix` 在其他模式下会被拒绝。

### 可选公共字段

| 字段 | 类型 | 可用值/限制 | 默认值 |
| --- | --- | --- | --- |
| `priority` | string | `online`、`batch` | `online` |
| `metadata` | object | 最多 16 个键；键 1-64 字符；值最多 512 字符且必须是字符串 | 无 |
| `model_options` | object | 只能填写该 Release 注册 Schema 声明的字段；H3 当前没有公开可填选项 | `{}` |

请求体是严格 Schema，未知字段返回 `422 unknown_parameter`。特别是不要传 `seed`、`fps`、`negative_prompt` 或自定义工作流节点参数。

## 5. 创建响应

创建成功返回 HTTP `202`，响应主体为 `generation.task`：

```json
{
  "id": "task_019b...",
  "object": "generation.task",
  "type": "video",
  "operation": "generation",
  "status": "queued",
  "model": "minimax-h3-ref",
  "model_release": "release_01a...",
  "priority": "online",
  "request": {},
  "resolved_parameters": {
    "width": 768,
    "height": 432,
    "fps": 24
  },
  "progress": 0,
  "status_reason": null,
  "output_file_ids": [],
  "output": null,
  "error": null,
  "created_at": 1788089896,
  "updated_at": 1788089896,
  "started_at": null,
  "generation_duration_seconds": null,
  "completed_at": null,
  "output_files": [],
  "expires_at": 1788176296
}
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `id` | 任务 ID，后续查询和取消都使用它 |
| `status` | 当前任务状态，见下一节 |
| `model_release` | 创建时解析出的不可变 Release ID |
| `request` | 已校验的请求快照；系统生成的 seed 不由客户端提供 |
| `resolved_parameters` | 实际宽、高和服务端固定 FPS |
| `progress` | 0-100 的整数进度；未知时为 `null` |
| `created_at` / `started_at` / `completed_at` | Unix 秒时间戳；未开始或未完成时为 `null` |
| `generation_duration_seconds` | 实际生成耗时，未完成时为 `null` |
| `output_file_ids` | 输出 File ID 列表 |
| `output_files` | 输出文件详情；完成后包含短期 `url`、MIME、字节数、SHA-256 和 `media` |
| `expires_at` | 输入/输出文件生命周期截止时间 |
| `error` | 失败时的统一错误对象，否则为 `null` |

## 6. 轮询任务

```bash
curl --request GET \
  --url 'https://fkfayfcmkidc.sealosbja.site/v1/tasks/<TASK_ID>' \
  --header 'Authorization: Bearer astra_sk_<your-key>'
```

建议按照状态调整间隔：排队和调度阶段 5-10 秒，运行和后处理阶段 10-20 秒；收到 `completed`、`failed`、`canceled` 或 `expired` 后停止轮询。

状态值：

| 状态 | 含义 | 是否终态 |
| --- | --- | --- |
| `queued` | 已创建，等待调度 | 否 |
| `scheduling` | 正在选择 Replica | 否 |
| `provisioning` | 正在准备执行资源 | 否 |
| `running` | ComfyUI 正在生成 | 否 |
| `post_processing` | 正在做输出校验 | 否 |
| `uploading` | 正在上传 S3/MinIO | 否 |
| `completed` | 输出已登记，可下载 | 是 |
| `failed` | 任务失败，检查 `error` | 是 |
| `canceling` | 已收到取消请求，等待远端停止 | 否 |
| `canceled` | 任务已取消 | 是 |
| `expired` | 文件已过期；历史生成结果仍保留在任务记录中 | 是 |

## 7. 下载生成结果

完成任务中的 `output_files[].url` 是短期 URL，也可以使用统一 File API：

```bash
curl --location \
  --request GET \
  --url 'https://fkfayfcmkidc.sealosbja.site/v1/files/<OUTPUT_FILE_ID>/content' \
  --header 'Authorization: Bearer astra_sk_<your-key>' \
  --output h3-output.mp4
```

输出详情中的 `media` 用于客户端验收，常见字段包括 `media_type`、`container`、`width`、`height`、`duration_seconds`、`fps`、`video_codec`、`audio_codec`、`audio_channels` 和 `audio_sample_rate`。平台已经在上传前执行 MIME、SHA-256、完整解码、尺寸、FPS、时长和音轨校验。

## 8. 取消任务

```bash
curl --request POST \
  --url 'https://fkfayfcmkidc.sealosbja.site/v1/tasks/<TASK_ID>/cancel' \
  --header 'Authorization: Bearer astra_sk_<your-key>' \
  --header 'Content-Type: application/json' \
  --data '{}'
```

取消是幂等操作。任务已经处于 `completed`、`failed` 或 `canceled` 时，接口返回最新任务状态，不会改变已完成事实。

## 9. 常见错误

错误响应统一为：

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "model_capability_mismatch",
    "message": "model capability does not support requested parameters",
    "retryable": false,
    "request_id": "req_019b..."
  }
}
```

| HTTP | `code` | 常见原因 | 是否可重试 |
| ---: | --- | --- | --- |
| 400 | `invalid_json`、`invalid_idempotency_key` | JSON 无效或幂等键格式错误 | 否 |
| 401/403 | `unauthorized`、`insufficient_scope`、`project_access_denied` | API Key 无效或项目/权限不匹配 | 否 |
| 404 | `model_not_found`、`task_not_found`、`file_not_found` | 模型、任务或文件 ID 不存在/不可见 | 否 |
| 409 | `idempotency_conflict` | 同一个幂等键对应了不同请求内容 | 否，换键前先核对请求 |
| 410 | `asset_expired` | 输出文件已过期 | 否 |
| 422 | `unknown_parameter` | 请求包含未声明字段 | 否，删除字段 |
| 422 | `model_capability_mismatch` | 比例、分辨率、时长、音频模式或输入角色不在 H3 能力内 | 否，改用合法值 |
| 422 | `invalid_input_media`、`media_validation_failed` | URL 下载失败、MIME/解码/媒体信息不符合声明 | 否，换可访问且格式正确的素材 |
| 429 | `rate_limit_exceeded` | 项目或 API Key 限流 | 是，遵守 `Retry-After` |
| 503 | `capacity_unavailable` | 暂无可用 GPU；任务创建通常仍保持 `queued`，以响应中的状态为准 | 是，继续查询任务 |

## 10. 最小可用调用顺序

1. 用 `GET /v1/models?type=video` 确认模型 ID 和能力矩阵。
2. 用 `POST /v1/videos/generations` 创建任务；参考素材使用 HTTPS URL，`audio.mode=reference` 时至少提供一个参考音频。
3. 保存返回的 `id`，用 `GET /v1/tasks/<TASK_ID>` 查询。
4. 任务为 `completed` 后读取 `output_files[0].url` 或调用 `/v1/files/<OUTPUT_FILE_ID>/content` 下载。
5. 需要中止时调用 `POST /v1/tasks/<TASK_ID>/cancel`，然后继续查询到 `canceled` 或其他终态。

