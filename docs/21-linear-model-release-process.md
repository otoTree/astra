# 线性模型 Release 发布流程（简化规范）

本文档把“创建模型、创建 Release、预热、验收、切流、排空、回滚”收敛为一条可重复执行的发布流程。发布入口只收集镜像地址和该镜像需要的环境变量；平台不读取镜像内的业务 Manifest、label、annotation 或工作流元数据。本文档是现有 [08-model-release-and-roadmap.md](./08-model-release-and-roadmap.md)、[model-rollout runbook](./runbooks/model-rollout.md) 和 ADR-0005 的编排补充；不改变 Task、Attempt、Lease、Provider Operation 或 Worker Contract 的状态机。

## 1. 结论

生产发布只保留四个业务阶段：

1. **登记（Register）**：创建 Model（首次可与首个 Release 同事务完成），输入镜像地址并固定 OCI digest。
2. **验证（Qualify）**：在一台临时 Replica 上一次性完成合同、产物、资源和已签署质量证据校验，形成可发布 Release。
3. **切换（Rollout）**：预热目标 digest，原子切换新 Task，逐 Replica 排空旧版本并回收。
4. **收尾（Finalize）**：Pool deployment target 固定为目标 digest，旧版本进入保留/退役窗口；Alias 如需变更由独立路由操作完成，异常时从同一 Rollout 反向执行回滚。

`预热`、`灰度`、`排空`不是独立发布阶段，而是验证或切换阶段内的动作；Alias 切换属于独立的模型路由操作，不是 Pool Rollout 的动作。灰度默认关闭；需要灰度时，它只是切换阶段的流量策略，不产生另一套生命周期。

GPU Pool 是预先划分好的独立算力资源分区，不绑定 Model；但一个 Pool 在稳定运行时只能部署一个镜像。Pool 可以组合不同 GPU 类型、单卡目标和多卡整机目标。任意 Model Release 都可以从全部已划分的 Pool 中选择一个或多个满足硬件、区域、预算和容量要求的 Pool，无论这些 Pool 当前为空还是已经运行其他镜像；发布时只建立本次部署绑定，按 Rollout 将 target 镜像替换进池内。后续可在排空旧镜像后把 Pool 重新分配给另一个 Release。

**发布绑定不等于把池子填满**：绑定只确定该 Pool 新建 Replica 使用的 target image。常驻机器数仍由该 Pool 的
`capacity_policy` 每轮计算，按队列、服务时间、到达率、目标利用率、预算和库存动态变化；Rollout Preview 中的副本数只是当时的容量计划，不是永久副本数上限或保底数量。

```mermaid
flowchart LR
    R[Model Release] --> S{选择已划分的目标 Pool}
    S --> P1[GPU Pool A\n混合 GPU/单卡/多卡\n当前只运行一个镜像]
    S --> P2[GPU Pool B\n混合 GPU/单卡/多卡\n当前只运行一个镜像]
    M[另一个 Model Release] --> P3[GPU Pool C\n与其他 Pool 隔离]
```

### 1.1 需要删除的流程分叉

| 当前容易造成混乱的做法 | 统一后的规则 |
| --- | --- |
| 读取镜像 Manifest/annotation 再拼装 Release | Release 登记只填模型、镜像地址、环境变量、原因；Rollout 再选择目标 Pool |
| `draft -> experimental -> candidate -> stable` 每级都人工推进 | 生产路径只使用 `draft -> candidate -> stable`；`experimental` 作为模型团队隔离环境标签，不进入生产 Rollout |
| 把构建、合同、机械、资源、质量拆成多个串行审批页 | 在一次 Qualify 中并行执行自动门，质量报告作为同一 Release 的签署证据 |
| 先单独预热，再单独发布，再单独灰度 | 预热和可选灰度都归入一个 Rollout；Rollout 只有一个 owner 和一个版本 |
| Alias 切换被混入 Pool 发布 | Pool Rollout 只替换 Pool 镜像；Alias 是独立的 PostgreSQL 原子路由操作 |
| 失败后重新创建“回滚发布” | 原 Rollout 进入 `rolling_back`，复用 source digest 和同一逐机算法 |

## 2. 不可妥协的约束

- **Release 不可变**：镜像 tag 只允许作为输入；创建 Release 时解析并冻结 `repository@sha256:digest`。工作流、节点 commit、权重 SHA-256、能力和输出 Schema 任一变化都必须创建新 Release。
- **PostgreSQL 是真源**：Release、Alias、Rollout、Step、Provider Operation、Task 固定的 `model_release` 和审计记录都以数据库为准；Redis 只做可重建索引和事件投递。
- **Provider 单一出口**：所有预热、provision、drain、terminate 由 `provider-controller` 通过 Provider Adapter 执行，发布编排器不直接调用供应商。
- **验证容量不接单**：验证 Replica 标记为 `rollout_reserved`，通过 readiness、capabilities、smoke 和稳定窗口前不计入可调度容量。
- **单 Pool 单镜像**：稳定运行时一个 GPU Pool 只有一个调度目标 Release；Rollout 创建即关闭旧 Replica 的新任务入口，旧 Replica 仅排空既有 Task，不构成第二个并行服务。
- **任务不迁移**：Task 创建时固定 Release。旧 Release 的 queued/running Task 在旧 Worker 上排空；不因 Alias 切换而改写 Task 或抢占 Attempt。
- **排空后才回收**：旧 Replica 必须 `drained`，且 PostgreSQL 不存在有效 Lease、running/reserved/unknown Attempt，Provider 才能 terminate。
- **每个 Pool 只有一个活动 Rollout**：所有管理写请求带 `Idempotency-Key`、适用的 `If-Match` 和原因；Controller 以数据库租约和 CAS 收敛重复消息。

## 3. 目标总流程

```mermaid
flowchart LR
    A[登记\nModel + 镜像地址] --> B[固定身份\n解析 OCI digest]
    B --> C[验证\n临时 Replica + 一次性 Qualify]
    C -->|失败| Cx[拒绝/修复\n不创建生产流量]
    C -->|通过| D[创建 Rollout\n预览成本与容量]
    D --> E[切换\n预热目标并原子接新 Task]
    E --> F[逐机排空\n旧版本完成后回收]
    F --> G[收尾\nPool target 生效\nAlias 独立管理]
    E -->|门槛失败| H[暂停\n保留运行任务和证据]
    H -->|恢复| E
    H -->|回滚| I[反向 Rollout\nPool target 恢复 source]
    I --> G
```

### 3.1 页面只展示四个阶段

后台详情页将数据库状态映射为四个阶段视图，不新增数据库状态：

| 页面阶段 | 读取的现有状态/证据 | 可执行动作 |
| --- | --- | --- |
| 登记 | Release `draft`、source image、resolved digest、环境变量名 | 取消草稿、重新解析镜像 |
| 验证 | Release technical status `approved` 前的 validation report；Rollout Step `validating` | 查看失败证据、重新验证 |
| 切换 | Rollout `pending/provisioning/validating/rolling`；Step `target_ready/draining_old/replacing` | 暂停、恢复、回滚 |
| 收尾 | Rollout `completed/rolled_back`；Alias、旧 Replica `drained/terminated` | 查看成本、审计、退役旧 Release |

现有数据库 Release maturity `candidate/stable/deprecated` 继续保留：`candidate` 表示已通过 Qualify 但尚未成为稳定 Alias，`stable` 表示当前 Alias 指向，`deprecated` 表示不再接收新项目。`experimental` 不作为生产 Release 的推进状态；如需记录实验，放在模型团队实验登记或隔离项目中。这里的 Release 业务配置是平台记录，不等同于镜像内的 OCI/application Manifest。

## 4. 四阶段的单一入口和退出条件

### 阶段 A：登记

**输入**：Model alias、图片/视频类型、镜像地址、该镜像所需环境变量、发布原因。

Release 登记不选择 Pool。发布的目的不是给 Model 创建专属 Pool，而是在 Rollout 时从已经划分好的 GPU Pool 中选择一个或多个满足当前 Release 硬件、区域、预算和容量要求的 Pool；候选池不要求空闲，当前运行任何镜像的池都可以作为替换目标。系统逐池建立部署绑定，并在每个池内按机器逐台滚动替换镜像。

环境变量由发布人员或模型团队显式填写；平台不从镜像反推变量名、默认值或配置文件。平台只校验变量名的允许范围，并在运行时注入已加密的变量值。

**系统动作**：

1. 首次发布时，在一个数据库事务中创建 Model、Release 草稿和审计事件；已有 Model 只创建 Release。
2. Registry Resolver 只将地址解析为固定 digest，并执行平台基础设施的可拉取/签名/架构校验；这些不是 Release 业务配置，也不解析镜像内业务 Manifest、label、annotation 或工作流文件。
3. 保存 source image、resolved digest、环境变量名、操作者和原因。环境变量值只进入加密 Provider Operation，不进入日志或响应。

**退出条件**：Release 的镜像地址、固定 digest 和环境变量已保存。解析或签名失败时停在 `draft`/拒绝，不进入 Rollout。

### 阶段 B：验证

Qualify 是一个门，不是四个审批阶段。自动检查可以并行，但只有全部结果收齐才产生一个结论。

| 检查组 | 最小证据 | 失败处理 |
| --- | --- | --- |
| 镜像可用性 | 地址可拉取、digest 固定、平台运行时安全策略通过 | Release 保持不可发布；不读取镜像业务元数据 |
| Worker 合同 | capabilities、幂等、心跳、取消、超时、错误码 | 不启动公共任务 |
| 产物机械门 | MIME、SHA-256、完整解码、尺寸/FPS/时长/音频符合 Release Schema | 拒绝该 Release |
| 资源门 | 冷/暖启动、峰值显存、稳定服务时间、并发上限、重启恢复 | 降低声明能力或创建新 Release |
| 质量证据 | 模型团队固定样本集的人工盲审/音画审计签署 | 只能留在 candidate 或实验环境 |

验证 Replica 必须完成 `/health/ready`、`/v1/capabilities`、一条受控 smoke generation 和连续就绪窗口。smoke 产物只用于合同/机械校验，不得冒充真实模型质量结果。

**退出条件**：数据库保存一份带 Release ID、digest、检查版本、报告 hash、操作者和时间的 Qualify report，Release technical status 为 `approved`、maturity 置为 `candidate`。报告缺项不得“先上线后补”。

### 阶段 C：切换

**输入**：已通过验证的 Release、一个或多个目标 GPU Pool、滚动策略和发布原因。

1. 创建 Rollout Preview：锁定 source/target 镜像 Release、GPU Pool、当前容量计划、`max_surge`、`max_unavailable`、预算、超时和回滚 digest；展示临时容量和成本。Preview 只引用 Release 记录中的镜像地址、固定 digest 和环境变量。一个 Pool 的调度目标始终只有 target 镜像；source 镜像仅作为存量 Task 的排空来源。预览必须展示旧镜像受影响的任务、容量和排空风险，但不按 Model 类型区分替换规则。
2. 每个选中的 GPU Pool 创建一个独立 Rollout；不同 Pool 可以并行，同一 Pool 同时只能有一个活动 Rollout。**Rollout 创建即视为开始发布**：在同一事务中关闭该 Pool 所有旧 Replica 的 `accept_new_tasks`，并将其置为排空准备；每次创建均使用 `Idempotency-Key`。默认 `max_surge=1`、`max_unavailable=0`、`batch_size=1`。
3. Provider Controller 申请预热实例；目标实例在验证通过前为 `rollout_reserved`，不接收公共 Task。旧 Replica 继续完成已领取的 Attempt，但不再领取新的 Attempt；目标尚未 ready 时，新 Task 保持 queued/capacity_pending，不回流旧版本。
4. 首个目标实例验证通过后，在一个 PostgreSQL 事务中：该 Pool 的 deployment target 和调度路由指向 target 镜像，target `accept_new_tasks=true`；source 保持 `accept_new_tasks=false`、`accept_existing_tasks=true`。Pool Rollout 只更新镜像部署绑定，不根据 Model 类型执行额外分支；Model Alias/模型目录记录不由 Pool Rollout 自动改写。
5. 按 Step 顺序逐机回收旧机器。每一步都必须先确认目标 ready，再等待对应旧 Replica 的运行/预约槽位归零并完成 `drained`，然后才 terminate；预算或库存不满足时等待/暂停，不隐式降低模型能力。
6. 灰度如有需要，只改变第 4 步的路由权重（项目 allowlist 或确定性百分比）；灰度指标异常直接暂停当前 Rollout，不另建“灰度发布”实体。

Rollout 完成后自动恢复该 Pool 的冷热扩容循环。`min_ready_replicas` 是热池下限（在线服务通常至少为 1，允许冷启动的批量池可以显式设为 0），不是发布时必须启动的机器数；`max_replicas` 是硬上限。低负载时，Replica 必须经过空闲窗口、预测安全性、最小持有时间、缩容冷却和最低净节省校验后才进入 `draining`，不能因为发布完成就保留满池。出现积压或预计 P95 等待超标时，Capacity Planner 按同一套服务时间和成本收益算法生成扩容计划，新建 Replica 仍使用本次 Rollout 的 target digest。

```mermaid
flowchart LR
    B[Pool deployment binding\ntarget image/digest] --> CP[Capacity Planner\nqueue + service time + budget]
    CP -->|低负载且满足迟滞| SD[draining\n逐机缩容]
    CP -->|积压或 P95 超标| SU[provisioning\n逐机扩容]
    SD --> H[热池\nready replicas]
    SU --> H
    H -->|新 Task| W[Worker slots]
    H -->|空闲窗口| CP
```

单台 Step 沿用现有状态，不增加新字符串：

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> provisioning: 申请目标 Replica
    pending --> draining_old: 无 surge，先排空旧 Replica
    provisioning --> validating: Agent 注册/ready
    validating --> target_ready: capabilities + smoke + 稳定窗口
    validating --> failed: 超时/不匹配/健康失败
    target_ready --> draining_old: 目标可接单后选择旧 Replica
    draining_old --> replacing: drained 且 Lease=0
    replacing --> completed: 回收旧 Replica
    replacing --> failed: 更新或回收失败
    failed --> [*]
    completed --> [*]
```

**暂停条件**：镜像拉取、注册、readiness、smoke、OOM/Xid、错误率/P95/产物门槛、进度 deadline、库存或预算任一失败。暂停不取消正常 Attempt，不删除健康的目标 Replica。

### 阶段 D：收尾

- 所有 Step `completed` 后，Rollout `completed`，Pool deployment target 镜像切换为 target，target maturity 置为 `stable`。Pool Rollout 不自动修改任何 Model Alias；Alias/模型目录的变更使用独立的模型路由操作。
- source Release 仍保留到其 queued/running Task 终结、回滚保留窗口结束；只有没有任务、回滚或其他部署依赖时，才可置 `deprecated` 并按保留策略清理 Replica/镜像。
- 写入最终成本、容量、成功率、P95、输出验收、排空时长、Provider Operation 和审计摘要。
- 收尾检查必须同时读取 PostgreSQL 期望状态、Worker `drained`、Provider 观察状态和账单结果；供应商控制台单独显示成功不算完成。

## 5. 回滚只有一条路径

回滚不创建新的“紧急发布”或临时镜像：

```mermaid
sequenceDiagram
    participant O as 操作者
    participant A as Admin API
    participant DB as PostgreSQL
    participant R as Rollout Controller
    participant P as Provider Controller/Adapter
    participant W as Worker 集群

    O->>A: rollback(rollout_id, reason, Idempotency-Key)
    A->>DB: CAS 暂停当前 Rollout，记录审计
    A->>DB: 恢复 Pool deployment target=source；target 禁止新 Task
    R->>P: 预热 source 固定 digest（无热实例时）
    P-->>R: source Replica ready
    R->>W: target drain；保留其固定 Task
    W-->>DB: drained + Lease=0
    R->>P: 回收 target，按同一 Step 算法补足 source
    R->>DB: Rollout=rolled_back，保存证据/成本/影响范围
```

运行中的 Attempt 默认继续完成；只有事故指挥明确选择取消时才批量取消并记录审计。source digest 必须来自原 Release 记录，禁止重新解析 mutable tag。回滚失败时保持 `paused`，不自动尝试第三个版本。

## 6. 职责边界

| 角色/组件 | 只负责 | 明确不负责 |
| --- | --- | --- |
| 模型团队 | 镜像、固定资产元数据、能力/输出合同、质量和 GPU 报告 | 直接改 Alias、操作 Provider、迁移线上 Task |
| Admin API/Web | 表单、预览、权限、幂等、审计、阶段视图 | 直接调用共绩或自行判断 Worker 状态 |
| Rollout Controller | 预热验证编排、Pool deployment/routing 门控、Step 顺序、暂停/恢复/回滚 | 供应商签名、资源 API、模型推理 |
| Provider Controller/Adapter | provision/prewarm/drain/terminate、重试、熔断、reconcile、成本 | 决定哪个 Release 接收 Task |
| Scheduler | 只使用数据库期望状态和可用槽位做放置 | 解析镜像、切换 Alias、跳过 drain |
| Worker Agent | 注册、领取、心跳、取消、产物校验、`drained` | 删除 Provider 实例、修改 Release 身份 |

## 7. 发布人员检查清单

### 登记与验证

- [ ] Model alias、模态和项目正确；登记阶段不选择 Pool。
- [ ] source image 已解析为固定 digest；签名、SBOM、许可证和运行时安全门通过。
- [ ] `/v1/capabilities`、Worker Contract、输出 Manifest 和媒体完整性通过。
- [ ] 资源/稳定性报告和模型团队质量签署均引用同一 Release ID/digest。
- [ ] Qualify report 完整，Release 为 `candidate`。

### 切换与收尾

- [ ] Rollout Preview 的 source/target 镜像、目标 Pool（可运行任意现有镜像）、容量、预算、回滚 digest 和旧任务排空风险已确认。
- [ ] 同一 Pool 无其他活动 Rollout；写请求携带幂等键、版本条件和原因。
- [ ] 目标 Replica 通过 ready 前保持 `rollout_reserved`，未接公共 Task。
- [ ] 新 Task 接单门和旧 Task 排空门按事务切换；没有改写已有 Task 的 Release。
- [ ] 旧 Replica `drained`、Lease=0 后才 terminate；成本和审计已落库。

### 异常

- [ ] 失败时先暂停并保留证据，不删除运行实例或历史记录。
- [ ] 回滚先恢复 Pool 的 source deployment target，再按固定 source digest 反向 Rollout；Pool Rollout 不自动修改 Model Alias。
- [ ] 事故取消、许可/安全问题和影响范围均有操作者、原因和审计事件。

## 8. 实施影响与迁移顺序

本方案首先是流程和页面简化，不要求立即新增数据库字段。实现时按以下顺序收敛：

1. 将 Admin Web 的发布入口合并为“登记并验证”与“创建 Rollout”两个主按钮；隐藏 Release 配置 JSON、低频策略 JSON 和重复确认页。
2. 在 Admin API 中保持现有 Release/Approval/Rollout Contract；阶段视图由已有状态和报告组合计算，不引入平行状态枚举。
3. 将 Qualify 自动门聚合为一份不可变报告；现有各类报告保留为证据子项，页面只展示一个通过/失败结论。
4. 将预热、灰度、排空和回滚统一放入现有 Rollout Controller；Alias 切换保留为独立路由操作，删除需要人工复制 ID 或重新创建回滚 Rollout 的操作路径。
5. 用 reference Provider、reference Model App 和带运行任务的 Rollout 黑盒测试验证：重复提交、暂停恢复、旧任务排空、预算等待、Provider 超时、回滚和 Redis 重建。

在代码和 OpenAPI 真正采用本方案前，需补充/更新对应 ADR 和合同兼容性测试；在此之前，现有状态机和 [08](./08-model-release-and-roadmap.md) 的机器可执行约束仍是最终依据。

## 9. 观测与验收

发布页只需要围绕四阶段展示以下指标：

- **登记/验证**：digest 解析耗时、Qualify 各门结果、`time_to_ready`、smoke 和输出拒绝码。
- **切换**：Rollout/Step 状态、旧/新队列深度、目标 ready 容量、排空时长、Provider operation backlog、额外成本。
- **收尾**：成功率、P95、GPU 服务秒、失败错误码、旧 Lease 数、回滚保留期。

最小验收场景：正常单机 Rollout、带运行任务的排空、无 surge 的容量下降提示、验证失败自动暂停、Provider 超时后幂等恢复、Pool deployment 反向 Rollout 且 Alias 不变、重复请求不产生第二个计费资源。

## 10. 管理后台的实时机器视图

GPU Pool 和运行机器是两个不同的视角，后台必须分开呈现：

| 视图 | 看什么 | 是否动态 |
| --- | --- | --- |
| GPU Pool | Pool ID、GPU 类型/卡数/区域目标、库存、容量策略、当前 target Release、`min_ready_replicas`/`max_replicas`、当前/期望副本数、预算和队列 | 资源规划视图；Pool 可长期保留，即使当前没有机器 |
| 机器/Replica | 实际启动的 Provider 实例、所在 Pool、Model/Release、镜像 digest、GPU、Worker 和健康状态 | 动态运行视图；机器可随扩缩容、Rollout 和故障出现/消失 |

发布一个 Release 到多个 Pool 后，机器页面按 Pool 分组，但每台机器只显示一个当前服务镜像。旧 Release 的排空机器必须继续显示，直到 `drained`、Lease 归零并完成回收；不能因为 Alias 已切换就从页面隐藏。

### 10.1 机器行的最小字段

`GET /admin/v1/replicas` 返回机器视图所需的关联字段，至少包括：

- 身份：`replica_id`、Provider resource/instance ID、Worker ID、Pool ID/名称、区域。
- 部署：Model ID/alias、Release ID、source image、固定 `image_digest`、Rollout ID/Step ID。
- 规格：实际 `provider`、`gpu_sku`、`gpu_count`、显存和目标类型（单卡/多卡）。
- 生命周期：`desired_state`、`observed_state`、`ready`、`draining`、创建/更新时间和当前操作 ID。
- 健康：Model App readiness、Worker 状态、最近心跳、最近错误码、健康原因和 Provider 观察状态。
- 容量：`max_concurrency`、running/reserved/unknown 槽位、当前 Attempt ID（无任务时为空）。
- 容量计划：Pool 当前 `desired_replicas`、`ready_replicas`、最近 `capacity_plan_id`、预计冷启动时间和本轮扩/缩容原因在 Pool 汇总中展示；它们不改变机器行的实际 observed 状态。

Model/Release 信息通过 `replicas.release_id -> model_releases -> models` 关联得到，不从镜像内容推断。Provider resource ID 用于跳转排障，但不能替代 PostgreSQL 的 Replica 状态。

### 10.2 刷新和状态颜色

管理台打开机器页面后每 5 秒刷新一次 `/admin/v1/replicas`、`/admin/v1/workers` 和必要的 `/admin/v1/provider-operations`；请求带不透明游标和 Pool/Release/状态筛选。刷新失败保留上一次数据并显示“数据更新时间”和 stale 标记，不显示为健康。

状态展示至少区分：`provisioning/loading`（启动中）、`ready`（可接单）、`busy`（有执行）、`draining`（只排空）、`unknown/unhealthy`（不可新增任务）、`failed/stopped`（不可用）。健康状态和调度资格不能只用一个绿色/红色字段合并表示。

```mermaid
flowchart LR
    Inv[Provider 实例/节点观察] --> PC[Provider Controller]
    PC --> DB[(PostgreSQL\nReplica + Worker + Release + Pool)]
    DB --> API[Admin API\n关联机器视图]
    API --> UI[管理台机器页面\n5 秒刷新/筛选/详情]
    Pool[GPU Pool 规划记录] --> DB
```

机器详情页应支持按 Pool、Model/alias、Release、Provider、GPU 类型、区域、生命周期和健康状态筛选，并能从一台机器展开当前 Attempt、最近心跳、Rollout Step、Provider Operation 和最近错误。页面上的“可用机器数”只统计 `ready` 且有空槽的 Replica；Provider 库存里的 `available_replicas` 不得直接当成已启动机器。
