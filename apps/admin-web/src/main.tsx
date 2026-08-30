import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { adminApiRequestUrl, api, mutate, saveCsrfToken } from "./admin-api.ts";
import { parseEnvironmentText, parsePortList, rolloutStrategyFromForm } from "./release-form.ts";
import "./styles.css";

type Row = Record<string, unknown>;
type ListResponse = { data: Row[]; has_more: boolean; next_after: string | null };
type Session = { display_name: string | null; email: string | null; project_id: string; permissions: string[] };
type View = "overview" | "tasks" | "models" | "capacity" | "releases" | "access" | "audit";

const text = (value: unknown, fallback = "-"): string =>
  value === null || value === undefined || value === "" ? fallback : String(value);
const time = (value: unknown): string =>
  typeof value === "number" ? new Date(value * 1000).toLocaleString("zh-CN", { hour12: false }) : "-";

function Status({ value }: { value: unknown }) {
  const status = text(value, "unknown");
  return <span className={`status status-${status}`}>{status}</span>;
}
function Empty({ label }: { label: string }) {
  return <div className="empty">{label}</div>;
}

const modelErrorMessage = (cause: unknown, fallback: string): string => {
  const code = cause instanceof Error ? cause.message : fallback;
  const messages: Record<string, string> = {
    model_has_dependencies: "该模型存在 Release、Alias 或发布历史，不能永久删除。",
    model_must_be_disabled: "请先下架模型，再执行永久删除。",
    model_not_found: "模型不存在或已被删除。",
    version_conflict: "模型已被其他操作更新，请刷新后重试。",
  };
  return messages[code] ?? code;
};

const poolErrorMessage = (cause: unknown, fallback: string): string => {
  const code = cause instanceof Error ? cause.message : fallback;
  const messages: Record<string, string> = {
    approved_release_not_found: "关联 Release 不存在或尚未批准。",
    pool_has_active_resources: "模型池仍有运行资源或发布任务，请完成排空后再修改配置。",
    pool_has_dependencies: "模型池已有策略、Replica、调度或容量历史，不能永久删除；可以保持停用。",
    pool_must_be_disabled: "请先停用模型池，再修改配置或永久删除。",
    pool_not_found: "模型池不存在或已被删除。",
    pool_policy_incomplete: "启用前需要先到“池策略”发布容量、预算、区域和重试策略。",
    provider_gpu_inventory_not_available: "所选 GPU 供给已不可用，请同步库存后重新选择。",
    provider_region_not_available: "所选区域当前不可用，请同步库存后重新选择。",
    rollout_hardware_incompatible: "所选 GPU 与 Release 声明的硬件要求不兼容。",
    internal_error: "策略发布暂时失败，请稍后重试。",
    version_conflict: "模型池已被其他操作更新，请刷新后重试。",
  };
  return messages[code] ?? code;
};

const releaseErrorMessage = (cause: unknown, fallback: string): string => {
  const code = cause instanceof Error ? cause.message : fallback;
  const messages: Record<string, string> = {
    approved_release_not_found: "Release 不存在、尚未批准，或不属于当前模型。",
    alias_not_found: "模型 alias 不存在，请刷新后重试。",
    rollout_pool_not_active: "目标 GPU Pool 当前已停用，请先在容量页启用后再发布。",
    rollout_dispatch_mode_mismatch: "Release 与 GPU Pool 的派发模式不一致，请选择相同模式的 Pool。",
    rollout_target_not_found: "目标 GPU Pool 不存在或已被删除，请刷新后重试。",
    release_policy_incomplete: "目标 GPU Pool 尚未发布完整的容量、预算、区域和重试策略。",
    rollout_already_active: "目标 GPU Pool 已有发布任务，请等待当前发布完成。",
    provider_snapshot_stale: "GPU 供给库存已过期，请先同步库存后重试。",
    version_precondition_failed: "GPU Pool 在预览后发生了变化，请重新生成影响预览。",
    version_conflict: "目标 GPU Pool 已被其他操作更新，请刷新后重试。",
  };
  return messages[code] ?? code;
};

function Modal({
  title,
  onClose,
  children,
  dismissible = true,
  wide = false,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  dismissible?: boolean;
  wide?: boolean;
}) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && dismissible) onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      document.body.style.overflow = previousOverflow;
    };
  }, [dismissible, onClose]);
  return (
    <div className="modal-backdrop">
      <section
        aria-labelledby="modal-title"
        aria-modal="true"
        className={`modal${wide ? " modal-wide" : ""}`}
        role="dialog"
      >
        <header className="modal-head">
          <h2 id="modal-title">{title}</h2>
          {dismissible && (
            <button className="icon-button" type="button" onClick={onClose} aria-label="关闭" title="关闭">
              ×
            </button>
          )}
        </header>
        {children}
      </section>
    </div>
  );
}

function TaskTable({ onSelect }: { onSelect: (id: string) => void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [after, setAfter] = useState<string | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async (cursor: string | null) => {
    setLoading(true);
    const result = await api<ListResponse>(
      `/admin/v1/tasks?limit=50${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`,
    );
    setRows(result.data);
    setNext(result.next_after);
    setLoading(false);
  }, []);
  useEffect(() => void load(after), [after, load]);
  if (loading) return <Empty label="正在读取任务" />;
  return (
    <>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Task</th>
              <th>模型</th>
              <th>类型</th>
              <th>优先级</th>
              <th>状态</th>
              <th>进度</th>
              <th>创建时间</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={text(row.id)} onClick={() => onSelect(text(row.id))} tabIndex={0}>
                <td className="mono">{text(row.id)}</td>
                <td>{text(row.model)}</td>
                <td>{text(row.type)}</td>
                <td>{text(row.priority)}</td>
                <td>
                  <Status value={row.status} />
                </td>
                <td>{row.progress === null ? "-" : `${text(row.progress)}%`}</td>
                <td>{time(row.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && <Empty label="当前项目暂无任务" />}
      <div className="pager">
        <button type="button" disabled={!after} onClick={() => setAfter(null)}>
          首页
        </button>
        <button type="button" disabled={!next} onClick={() => setAfter(next)}>
          下一页
        </button>
      </div>
    </>
  );
}

function TaskDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const [detail, setDetail] = useState<Row | null>(null);
  useEffect(() => void api<Row>(`/admin/v1/tasks/${id}`).then(setDetail), [id]);
  return (
    <aside className="drawer">
      <div className="drawer-head">
        <div>
          <span className="label">TASK</span>
          <h2>{id}</h2>
        </div>
        <button className="icon-button" type="button" onClick={onClose} aria-label="关闭">
          ×
        </button>
      </div>
      {!detail ? (
        <Empty label="正在读取时间线" />
      ) : (
        <>
          <dl className="facts">
            <div>
              <dt>状态</dt>
              <dd>
                <Status value={detail.status} />
              </dd>
            </div>
            <div>
              <dt>Release</dt>
              <dd className="mono">{text(detail.model_release_id)}</dd>
            </div>
            <div>
              <dt>版本</dt>
              <dd>{text(detail.version)}</dd>
            </div>
            <div>
              <dt>请求哈希</dt>
              <dd className="mono hash">{text(detail.request_hash)}</dd>
            </div>
          </dl>
          <h3>状态时间线</h3>
          <ol className="timeline">
            {(detail.timeline as Row[]).map((event) => (
              <li key={text(event.id)}>
                <Status value={event.to_status} />
                <span>{time(event.created_at)}</span>
                <small>{text(event.reason, "无附加原因")}</small>
              </li>
            ))}
          </ol>
          <h3>执行尝试</h3>
          {(detail.attempts as Row[]).length === 0 ? (
            <Empty label="尚未创建 Attempt" />
          ) : (
            <pre>{JSON.stringify(detail.attempts, null, 2)}</pre>
          )}
        </>
      )}
    </aside>
  );
}

function ResourceTable({
  title,
  path,
  columns,
  pageSize,
  refreshMs,
}: {
  title: string;
  path: string;
  columns: string[];
  pageSize?: number;
  refreshMs?: number;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [cursorHistory, setCursorHistory] = useState<(string | null)[]>([null]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const cursor = cursorHistory.at(-1) ?? null;
  const limit = pageSize ?? 100;
  const page = cursorHistory.length;
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      const query = new URLSearchParams({ limit: String(limit) });
      if (cursor) query.set("after", cursor);
      setLoading(true);
      setError(null);
      void api<ListResponse>(`${path}?${query.toString()}`)
        .then((value) => {
          if (cancelled) return;
          setRows(value.data);
          setNext(value.next_after);
        })
        .catch((cause) => {
          if (!cancelled) setError(cause instanceof Error ? cause.message : "resource_load_failed");
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const timer = refreshMs ? window.setInterval(load, refreshMs) : undefined;
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [cursor, limit, path, refreshMs]);
  const firstPage = () => {
    setLoading(true);
    setCursorHistory([null]);
  };
  const previousPage = () => {
    setLoading(true);
    setCursorHistory((history) => history.slice(0, -1));
  };
  const nextPage = () => {
    if (next) {
      setLoading(true);
      setCursorHistory((history) => [...history, next]);
    }
  };
  return (
    <section className="band">
      <div className="section-title">
        <h2>{title}</h2>
        <span>{pageSize ? `第 ${page} 页 · ${rows.length} 条` : rows.length}</span>
      </div>
      {loading ? (
        <Empty label="正在读取记录" />
      ) : rows.length === 0 ? (
        <Empty label="暂无记录" />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {columns.map((column) => (
                  <th key={column}>{column.replaceAll("_", " ")}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={text(row.id)}>
                  {columns.map((column) => (
                    <td key={column}>
                      {column === "gpu_targets" ? (
                        poolGpuSummary(row)
                      ) : column.includes("status") || column.includes("state") ? (
                        <Status value={row[column]} />
                      ) : column.endsWith("_at") ? (
                        time(row[column])
                      ) : (
                        text(row[column])
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && <div className="operation-result operation-error">{error}</div>}
      {pageSize && !loading && !error && (
        <nav className="pager resource-pager" aria-label={`${title}分页`}>
          <span className="pager-status">第 {page} 页</span>
          <button type="button" disabled={page === 1} onClick={firstPage}>
            首页
          </button>
          <button type="button" disabled={page === 1} onClick={previousPage}>
            上一页
          </button>
          <button type="button" disabled={!next} onClick={nextPage}>
            下一页
          </button>
        </nav>
      )}
    </section>
  );
}

function GpuInventoryPanel() {
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const requestSequence = useRef(0);
  useEffect(() => {
    const sequence = ++requestSequence.current;
    setError(null);
    void api<ListResponse>("/admin/v1/inventory?limit=200")
      .then((value) => {
        if (sequence === requestSequence.current) setRows(value.data);
      })
      .catch((cause) => {
        if (sequence === requestSequence.current) {
          setError(cause instanceof Error ? cause.message : "gpu_inventory_load_failed");
        }
      });
    return () => {
      requestSequence.current += 1;
    };
  }, []);
  const visibleRows = useMemo(() => {
    // A local reference snapshot may remain for contract tests. Once a real
    // Gongji snapshot exists, never present that virtual inventory alongside
    // the real provider inventory in the operator view.
    return rows.some((row) => text(row.provider) === "gongji")
      ? rows.filter((row) => text(row.provider) === "gongji")
      : rows;
  }, [rows]);
  const groups = useMemo(() => {
    const grouped = new Map<string, Row[]>();
    for (const row of visibleRows) {
      const key = `${text(row.provider)}|${text(row.gpu_sku)}|${Number(row.gpu_count ?? 1)}`;
      grouped.set(key, [...(grouped.get(key) ?? []), row]);
    }
    return [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right));
  }, [visibleRows]);
  return (
    <section className="band">
      <div className="section-title">
        <h2>GPU 整机规格库存</h2>
        <span>{groups.length} 种规格</span>
      </div>
      {groups.length === 0 ? (
        <Empty label="暂无 GPU 库存" />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>provider</th>
                <th>GPU 类型</th>
                <th>单机卡数</th>
                <th>可创建实例</th>
                <th>规格 GPU 数</th>
                <th>区域分布</th>
                <th>单卡显存</th>
                <th>更新时间</th>
              </tr>
            </thead>
            <tbody>
              {groups.map(([key, items]) => {
                const first = items[0] ?? {};
                const gpuCount = Number(first.gpu_count ?? 1);
                const totalInstances = items.reduce((sum, row) => sum + Number(row.available_replicas ?? 0), 0);
                return (
                  <tr key={key}>
                    <td>{text(first.provider)}</td>
                    <td className="mono">{text(first.gpu_sku)}</td>
                    <td>{gpuCount === 1 ? "单卡" : `${gpuCount} 卡`}</td>
                    <td>{totalInstances} 台</td>
                    <td>{totalInstances * gpuCount} 颗</td>
                    <td>
                      {items
                        .map(
                          (row) => `${text(row.region_name, text(row.region_id))}: ${text(row.available_replicas)} 台`,
                        )
                        .join("；")}
                    </td>
                    <td>{Math.round(Number(first.gpu_memory_bytes ?? 0) / 1024 / 1024 / 1024)} GB</td>
                    <td>{time(first.observed_at)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {error && <div className="operation-result operation-error">{error}</div>}
    </section>
  );
}

const poolGpuSummary = (pool: Row): string => {
  const targets = Array.isArray(pool.gpu_targets) ? (pool.gpu_targets as Row[]) : [];
  if (targets.length === 0)
    return `${text(pool.provider)} · ${text(pool.region_id)} · ${text(pool.gpu_sku)} · ${Number(pool.gpu_count ?? 1)} 卡`;
  const skus = [...new Set(targets.map((target) => text(target.gpu_sku)))];
  const counts = [...new Set(targets.map((target) => Number(target.gpu_count ?? 1)))].sort(
    (left, right) => left - right,
  );
  const regions = [...new Set(targets.map((target) => text(target.region_id)))];
  return `${skus.join(" + ")} · ${counts.map((count) => (count === 1 ? "单卡" : `${count} 卡`)).join(" + ")} · ${regions.length} 个区域 · ${targets.length} 个供给目标`;
};

function Overview() {
  const [counts, setCounts] = useState({ queued: 0, replicas: 0, workers: 0, releases: 0 });
  useEffect(() => {
    void Promise.all([
      api<ListResponse>("/admin/v1/tasks?limit=200"),
      api<ListResponse>("/admin/v1/replicas?limit=200"),
      api<ListResponse>("/admin/v1/workers?limit=200"),
      api<ListResponse>("/admin/v1/releases?limit=200"),
    ]).then(([tasks, replicas, workers, releases]) =>
      setCounts({
        queued: tasks.data.filter((row) => row.status === "queued").length,
        replicas: replicas.data.filter((row) => row.observed_state === "ready").length,
        workers: workers.data.filter((row) => row.status === "ready" || row.status === "busy").length,
        releases: releases.data.filter((row) => row.accept_new_tasks === true).length,
      }),
    );
  }, []);
  return (
    <>
      <section className="metrics">
        <div>
          <span>排队任务</span>
          <strong>{counts.queued}</strong>
        </div>
        <div>
          <span>Ready Replica</span>
          <strong>{counts.replicas}</strong>
        </div>
        <div>
          <span>在线 Worker</span>
          <strong>{counts.workers}</strong>
        </div>
        <div>
          <span>接流量 Release</span>
          <strong>{counts.releases}</strong>
        </div>
      </section>
      <ResourceTable
        title="最近任务"
        path="/admin/v1/tasks"
        columns={["id", "model", "status", "priority", "created_at"]}
      />
    </>
  );
}

function ModelCatalog({ canManage, onReleaseCreated }: { canManage: boolean; onReleaseCreated: (id: string) => void }) {
  const [models, setModels] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [selected, setSelected] = useState<Row | null>(null);
  const [reason, setReason] = useState("");
  const [deleteMode, setDeleteMode] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [dispatchMode, setDispatchMode] = useState<"worker_agent" | "direct_comfyui">("worker_agent");
  const load = useCallback(() => {
    void api<ListResponse>("/admin/v1/models?limit=200")
      .then((value) => setModels(value.data))
      .catch((cause) => setError(cause instanceof Error ? cause.message : "model_load_failed"));
  }, []);
  useEffect(load, [load]);
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    let environment: Record<string, string>;
    let remotePorts: number[];
    try {
      environment = parseEnvironmentText(String(values.get("environment") ?? ""));
      remotePorts = dispatchMode === "direct_comfyui" ? parsePortList(String(values.get("remote_ports") ?? "")) : [];
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "environment_invalid");
      return;
    }
    setBusy(true);
    setError(null);
    void mutate<Row>(
      "/admin/v1/models",
      "POST",
      {
        alias: values.get("alias"),
        modality: values.get("modality"),
        description: values.get("description") ?? "",
        source_image: values.get("source_image"),
        dispatch_mode: values.get("dispatch_mode"),
        ...(dispatchMode === "direct_comfyui"
          ? {
              workflow_profile: values.get("workflow_profile"),
              comfyui_port: Number(values.get("comfyui_port")),
              remote_ports: remotePorts,
            }
          : {}),
        max_concurrency: Number(values.get("max_concurrency")),
        environment,
        reason: values.get("reason"),
      },
      crypto.randomUUID(),
    )
      .then((value) => {
        form.reset();
        setCreateOpen(false);
        load();
        if (value.release_id) onReleaseCreated(String(value.release_id));
      })
      .catch((cause) => setError(modelErrorMessage(cause, "model_create_failed")))
      .finally(() => setBusy(false));
  };
  const openModel = (model: Row) => {
    setSelected(model);
    setReason("");
    setDeleteMode(false);
    setDeleteConfirmation("");
    setError(null);
  };
  const changeStatus = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected) return;
    const nextStatus = selected.status === "active" ? "disabled" : "active";
    const version = Number(selected.version);
    setBusy(true);
    setError(null);
    void mutate<Row>(
      `/admin/v1/models/${encodeURIComponent(text(selected.id))}`,
      "PATCH",
      {
        expected_version: version,
        status: nextStatus,
        description: text(selected.description, ""),
        reason,
      },
      crypto.randomUUID(),
      version,
    )
      .then(() => {
        setSelected(null);
        load();
      })
      .catch((cause) => setError(modelErrorMessage(cause, "model_status_update_failed")))
      .finally(() => setBusy(false));
  };
  const permanentlyDelete = () => {
    if (selected?.status !== "disabled" || deleteConfirmation !== text(selected.alias)) return;
    const version = Number(selected.version);
    setBusy(true);
    setError(null);
    void mutate<Row>(
      `/admin/v1/models/${encodeURIComponent(text(selected.id))}`,
      "DELETE",
      { expected_version: version, reason },
      crypto.randomUUID(),
      version,
    )
      .then(() => {
        setSelected(null);
        load();
      })
      .catch((cause) => setError(modelErrorMessage(cause, "model_delete_failed")))
      .finally(() => setBusy(false));
  };
  return (
    <section className="band">
      <div className="section-title section-title-actions">
        <div className="title-group">
          <h2>已有模型</h2>
          <span>{models.length}</span>
        </div>
        {canManage && (
          <button
            className="primary"
            type="button"
            onClick={() => {
              setError(null);
              setDispatchMode("worker_agent");
              setCreateOpen(true);
            }}
          >
            创建模型
          </button>
        )}
      </div>
      {models.length === 0 ? (
        <Empty label="尚未创建模型" />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>名称</th>
                <th>类型</th>
                <th>描述</th>
                <th>状态</th>
                <th>创建时间</th>
                {canManage && <th aria-label="操作" />}
              </tr>
            </thead>
            <tbody>
              {models.map((model) => (
                <tr className={model.status === "disabled" ? "model-disabled" : undefined} key={text(model.id)}>
                  <td className="mono">{text(model.alias)}</td>
                  <td>{text(model.modality)}</td>
                  <td>{text(model.description, "-")}</td>
                  <td>
                    <Status value={model.status} />
                  </td>
                  <td>{time(model.created_at)}</td>
                  {canManage && (
                    <td className="action-cell">
                      <button
                        className="icon-button compact-icon"
                        type="button"
                        onClick={() => openModel(model)}
                        aria-label={`管理模型 ${text(model.alias)}`}
                        title="管理模型"
                      >
                        ⋯
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && !createOpen && !selected && <div className="operation-result operation-error">{error}</div>}
      {createOpen && (
        <Modal title="创建模型" onClose={() => !busy && setCreateOpen(false)}>
          <form className="modal-form" onSubmit={submit}>
            <label>
              模型名称
              <input required name="alias" pattern="[a-z0-9][a-z0-9_.-]*" placeholder="例如：h3-video" />
            </label>
            <label>
              类型
              <select name="modality" defaultValue="video">
                <option value="video">视频</option>
                <option value="image">图片</option>
              </select>
            </label>
            <label>
              描述（可选）
              <input name="description" placeholder="例如：内部视频生成模型" />
            </label>
            <label>
              首个 Release 镜像地址
              <input required name="source_image" placeholder="registry.example.com/team/model:v1" />
            </label>
            <label>
              派发模式
              <select name="dispatch_mode" value={dispatchMode} onChange={(event) => setDispatchMode(event.target.value as "worker_agent" | "direct_comfyui")}>
                <option value="worker_agent">Worker Agent</option>
                <option value="direct_comfyui">Direct ComfyUI（实验）</option>
              </select>
            </label>
            {dispatchMode === "direct_comfyui" && <label>
              公网端口（逗号分隔）
              <input name="remote_ports" defaultValue="8188,3000" inputMode="numeric" />
            </label>}
            {dispatchMode === "direct_comfyui" && <label>
              Workflow Profile
              <select name="workflow_profile" defaultValue="minimax-h3-ref2va">
                <option value="minimax-h3-ref2va">H3 Ref2VA</option>
                <option value="minimax-h3-fl2va-turbo4-direct">H3 FL2VA Turbo 4-step</option>
              </select>
            </label>}
            {dispatchMode === "direct_comfyui" && <label>
              ComfyUI 端口
              <input name="comfyui_port" type="number" min="1" max="65535" defaultValue="8188" />
            </label>}
            <label>
              最大并发
              <input name="max_concurrency" type="number" min="1" max="16" defaultValue="1" />
            </label>
            <label className="wide">
              首个 Release 环境变量（每行 KEY=VALUE）
              <textarea
                className="environment-editor"
                name="environment"
                spellCheck={false}
                placeholder="MODEL_WEIGHT_ROOT=/weights"
              />
            </label>
            <p className="section-note wide">创建模型时会同时创建首个已批准 Release，发布页只需选择 GPU 池并上线。</p>
            <label>
              创建原因
              <input required minLength={8} name="reason" placeholder="说明模型用途" />
            </label>
            {error && <div className="operation-result operation-error">{error}</div>}
            <div className="modal-actions">
              <button className="secondary" disabled={busy} type="button" onClick={() => setCreateOpen(false)}>
                取消
              </button>
              <button className="primary" disabled={busy} type="submit">
                {busy ? "创建中" : "创建模型"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {selected && (
        <Modal title="管理模型" onClose={() => !busy && setSelected(null)}>
          <dl className="facts compact-facts">
            <div>
              <dt>模型</dt>
              <dd className="mono">{text(selected.alias)}</dd>
            </div>
            <div>
              <dt>类型</dt>
              <dd>{text(selected.modality)}</dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>
                <Status value={selected.status} />
              </dd>
            </div>
          </dl>
          <form className="modal-form" onSubmit={changeStatus}>
            <label>
              操作原因
              <input
                required
                minLength={8}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder={selected.status === "active" ? "说明下架原因" : "说明重新启用原因"}
              />
            </label>
            {error && <div className="operation-result operation-error">{error}</div>}
            <div className="modal-actions lifecycle-actions">
              <button className={selected.status === "active" ? "secondary" : "primary"} disabled={busy} type="submit">
                {busy ? "处理中" : selected.status === "active" ? "下架模型" : "重新启用"}
              </button>
              {selected.status === "disabled" && !deleteMode && (
                <button className="danger" disabled={busy} type="button" onClick={() => setDeleteMode(true)}>
                  永久删除
                </button>
              )}
            </div>
          </form>
          {selected.status === "active" && <p className="section-note">永久删除前必须先下架模型。</p>}
          {deleteMode && (
            <div className="delete-confirmation">
              <strong>永久删除不可恢复</strong>
              <p>存在 Release、Alias 或发布历史时，平台会拒绝删除。请输入模型名称确认。</p>
              <label>
                模型名称
                <input
                  value={deleteConfirmation}
                  onChange={(event) => setDeleteConfirmation(event.target.value)}
                  placeholder={text(selected.alias)}
                />
              </label>
              <div className="modal-actions">
                <button className="secondary" disabled={busy} type="button" onClick={() => setDeleteMode(false)}>
                  取消
                </button>
                <button
                  className="danger danger-solid"
                  disabled={busy || reason.trim().length < 8 || deleteConfirmation !== text(selected.alias)}
                  type="button"
                  onClick={permanentlyDelete}
                >
                  确认永久删除
                </button>
              </div>
            </div>
          )}
        </Modal>
      )}
    </section>
  );
}

function ProviderCredentialPanel() {
  const [credential, setCredential] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void api<Row>("/admin/v1/provider-credentials/gongji")
      .then(setCredential)
      .catch((cause) => setError(cause instanceof Error ? cause.message : "credential_load_failed"));
  }, []);
  useEffect(load, [load]);
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    setBusy(true);
    setError(null);
    void mutate<Row>(
      "/admin/v1/provider-credentials/gongji",
      "POST",
      { token: values.get("token"), reason: values.get("reason") },
      crypto.randomUUID(),
    )
      .then((value) => {
        setCredential(value);
        form.reset();
      })
      .catch((cause) => setError(cause instanceof Error ? cause.message : "credential_update_failed"))
      .finally(() => setBusy(false));
  };
  const revoke = () => {
    const version = Number(credential?.version);
    if (!version || !window.confirm("确认吊销当前共绩云 Token？吊销后共绩算力将不可用。")) return;
    setBusy(true);
    setError(null);
    void mutate<Row>(
      "/admin/v1/provider-credentials/gongji/revoke",
      "POST",
      { expected_version: version, reason: "Revoke Gongji credential from admin console" },
      crypto.randomUUID(),
      version,
    )
      .then(setCredential)
      .catch((cause) => setError(cause instanceof Error ? cause.message : "credential_revoke_failed"))
      .finally(() => setBusy(false));
  };
  const configured = credential?.configured === true;
  const fingerprint = text(credential?.token_fingerprint, "");
  return (
    <section className="band credential-band">
      <div className="section-title">
        <h2>共绩云 Token</h2>
        <Status value={configured ? "ready" : "unavailable"} />
      </div>
      <div className="credential-layout">
        <dl className="facts compact-facts">
          <div>
            <dt>状态</dt>
            <dd>{configured ? "已配置" : "未配置"}</dd>
          </div>
          <div>
            <dt>版本</dt>
            <dd>{text(credential?.version)}</dd>
          </div>
          <div>
            <dt>指纹</dt>
            <dd className="mono">{fingerprint ? `…${fingerprint.slice(-12)}` : "-"}</dd>
          </div>
          <div>
            <dt>更新时间</dt>
            <dd>{time(credential?.updated_at)}</dd>
          </div>
        </dl>
        <form className="inline-form" onSubmit={submit}>
          <label className="wide">
            {configured ? "新 Token" : "Token"}
            <input required name="token" type="password" autoComplete="off" />
          </label>
          <label className="wide">
            变更原因
            <input required minLength={8} name="reason" />
          </label>
          <div className="form-actions wide">
            <button className="primary" disabled={busy} type="submit">
              {configured ? "轮换 Token" : "保存 Token"}
            </button>
            {configured && (
              <button className="danger" disabled={busy} type="button" onClick={revoke}>
                吊销
              </button>
            )}
          </div>
        </form>
      </div>
      {error && <div className="operation-result operation-error">{error}</div>}
    </section>
  );
}

function ProviderSyncPanel({ onSynced }: { onSynced: () => void }) {
  const [latest, setLatest] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void api<ListResponse>("/admin/v1/provider-syncs?limit=20")
      .then((value) => setLatest(value.data.find((row) => row.provider === "gongji") ?? null))
      .catch((cause) => setError(cause instanceof Error ? cause.message : "provider_sync_load_failed"));
  }, []);
  useEffect(load, [load]);
  const sync = () => {
    setBusy(true);
    setError(null);
    void mutate<Row>(
      "/admin/v1/provider-syncs/gongji",
      "POST",
      { reason: "Refresh Gongji GPU inventory from admin console" },
      crypto.randomUUID(),
    )
      .then((value) => {
        setLatest(value);
        const started = Date.now();
        const poll = () => {
          void api<ListResponse>("/admin/v1/provider-syncs?limit=20")
            .then((result) => {
              const current = result.data.find((row) => row.id === value.id) ?? value;
              setLatest(current);
              if (current.status === "succeeded") {
                onSynced();
                setBusy(false);
              } else if (current.status === "failed" || Date.now() - started > 30_000) {
                setBusy(false);
              } else {
                window.setTimeout(poll, 800);
              }
            })
            .catch(() => setBusy(false));
        };
        poll();
      })
      .catch((cause) => {
        setError(cause instanceof Error ? cause.message : "provider_sync_request_failed");
        setBusy(false);
      });
  };
  return (
    <section className="band provider-sync-band">
      <div className="section-title">
        <h2>共绩 GPU 供给</h2>
        <Status value={busy ? "running" : (latest?.status ?? "ready")} />
      </div>
      <p className="section-note">
        这里的数据来自共绩资源接口，不需要手工录入设备。点击同步会实时获取 GPU
        型号、区域、可用数量和价格；平台只保存标准化库存快照。创建和回收真实算力时，Provider Controller 需要启用 Gongji
        Driver。
      </p>
      <div className="sync-actions">
        <button className="primary" disabled={busy} type="button" onClick={sync}>
          {busy ? "同步中…" : "立即同步 GPU 设备"}
        </button>
        <span className="sync-meta">
          {latest?.status === "succeeded"
            ? `最近成功：${time(latest.completed_at ?? latest.updated_at)}`
            : latest?.status === "failed"
              ? `同步失败：${text(latest.error_code, "未知错误")}`
              : latest?.status === "pending" || latest?.status === "running"
                ? "同步请求已提交，等待 Provider Controller 执行"
                : "尚未执行手动同步"}
        </span>
      </div>
      {error && <div className="operation-result operation-error">{error}</div>}
    </section>
  );
}

function ModelPoolPanel({
  canManage,
  initialReleaseId,
}: {
  canManage: boolean;
  initialReleaseId?: string | null | undefined;
}) {
  const [pools, setPools] = useState<Row[]>([]);
  const [inventory, setInventory] = useState<Row[]>([]);
  const [dialog, setDialog] = useState<"create" | "manage" | null>(null);
  const [selected, setSelected] = useState<Row | null>(null);
  const [reason, setReason] = useState("");
  const [deleteMode, setDeleteMode] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoOpened, setAutoOpened] = useState(false);
  const [createDispatchMode, setCreateDispatchMode] = useState<"worker_agent" | "direct_comfyui">("worker_agent");
  const inventoryGroups = useMemo(() => {
    const groups = new Map<string, Row[]>();
    for (const row of inventory) {
      const sku = text(row.gpu_sku);
      groups.set(sku, [...(groups.get(sku) ?? []), row]);
    }
    return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right));
  }, [inventory]);
  const load = useCallback(() => {
    return Promise.all([
      api<ListResponse>("/admin/v1/pools?limit=200"),
      api<ListResponse>("/admin/v1/inventory?limit=200"),
    ])
      .then(([poolList, inventoryList]) => {
        setPools(poolList.data);
        const healthy = inventoryList.data.filter(
          (row) =>
            ["healthy", "degraded"].includes(String(row.region_status)) && Number(row.available_replicas ?? 0) > 0,
        );
        const realProviderRows = healthy.filter((row) => text(row.provider) === "gongji");
        setInventory(realProviderRows.length > 0 ? realProviderRows : healthy);
      })
      .catch((cause) => setError(cause instanceof Error ? cause.message : "pool_resources_load_failed"));
  }, []);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    if (initialReleaseId && canManage && !autoOpened) {
      setDialog("create");
      setAutoOpened(true);
    }
  }, [autoOpened, canManage, initialReleaseId]);
  useEffect(() => {
    let cancelled = false;
    if (!initialReleaseId) {
      setCreateDispatchMode("worker_agent");
      return () => {
        cancelled = true;
      };
    }
    void api<ListResponse>("/admin/v1/releases?limit=200")
      .then((response) => {
        if (cancelled) return;
        const release = response.data.find((row) => text(row.id) === initialReleaseId);
        setCreateDispatchMode(text(release?.dispatch_mode, "worker_agent") === "direct_comfyui" ? "direct_comfyui" : "worker_agent");
      })
      .catch(() => {
        if (!cancelled) setCreateDispatchMode("worker_agent");
      });
    return () => {
      cancelled = true;
    };
  }, [initialReleaseId]);
  const targetsFrom = (values: FormData) =>
    values.getAll("gpu_target").flatMap((value) => {
      const [provider, region_id, gpu_sku, gpuCountValue] = String(value).split("|");
      const gpu_count = Number(gpuCountValue);
      return provider && region_id && gpu_sku && Number.isInteger(gpu_count) && gpu_count > 0
        ? [{ provider, region_id, gpu_sku, gpu_count }]
        : [];
    });
  const targetValues = (pool: Row): string[] =>
    (Array.isArray(pool.gpu_targets) ? (pool.gpu_targets as Row[]) : []).map(
      (target) =>
        `${text(target.provider)}|${text(target.region_id)}|${text(target.gpu_sku)}|${Number(target.gpu_count ?? 1)}`,
    );
  const create = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const targets = targetsFrom(values);
    if (targets.length === 0) {
      setError("请至少选择一种 GPU 类型/区域供给");
      return;
    }
    setBusy(true);
    setError(null);
    void mutate<Row>(
      "/admin/v1/pools",
      "POST",
      {
        gpu_targets: targets,
        execution_mode: values.get("execution_mode"),
        dispatch_mode: values.get("dispatch_mode"),
        reason: values.get("reason"),
      },
      crypto.randomUUID(),
    )
      .then(() => {
        form.reset();
        setDialog(null);
        void load();
      })
      .catch((cause) => setError(poolErrorMessage(cause, "pool_create_failed")))
      .finally(() => setBusy(false));
  };
  const updateConfiguration = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected) return;
    const values = new FormData(event.currentTarget);
    const targets = targetsFrom(values);
    if (targets.length === 0) {
      setError("请至少选择一种 GPU 类型/区域供给");
      return;
    }
    const version = Number(selected.version);
    setBusy(true);
    setError(null);
    void mutate<Row>(
      `/admin/v1/pools/${encodeURIComponent(text(selected.id))}`,
      "PATCH",
      {
        expected_version: version,
        gpu_targets: targets,
        execution_mode: values.get("execution_mode"),
        dispatch_mode: values.get("dispatch_mode"),
        reason,
      },
      crypto.randomUUID(),
      version,
    )
      .then((pool) => {
        setSelected(pool);
        setReason("");
        void load();
      })
      .catch((cause) => setError(poolErrorMessage(cause, "pool_update_failed")))
      .finally(() => setBusy(false));
  };
  const changeStatus = (status: "active" | "disabled") => {
    if (!selected) return;
    const version = Number(selected.version);
    setBusy(true);
    setError(null);
    void mutate<Row>(
      `/admin/v1/pools/${encodeURIComponent(text(selected.id))}`,
      "PATCH",
      { expected_version: version, status, reason },
      crypto.randomUUID(),
      version,
    )
      .then((pool) => {
        setSelected(pool);
        setReason("");
        void load();
      })
      .catch((cause) => setError(poolErrorMessage(cause, "pool_status_update_failed")))
      .finally(() => setBusy(false));
  };
  const permanentlyDelete = () => {
    if (selected?.status !== "disabled" || deleteConfirmation !== "永久删除") return;
    const version = Number(selected.version);
    setBusy(true);
    setError(null);
    void mutate<Row>(
      `/admin/v1/pools/${encodeURIComponent(text(selected.id))}`,
      "DELETE",
      { expected_version: version, reason },
      crypto.randomUUID(),
      version,
    )
      .then(() => {
        setDialog(null);
        setSelected(null);
        void load();
      })
      .catch((cause) => setError(poolErrorMessage(cause, "pool_delete_failed")))
      .finally(() => setBusy(false));
  };
  const closeDialog = () => {
    if (busy) return;
    setDialog(null);
    setSelected(null);
    setReason("");
    setDeleteMode(false);
    setDeleteConfirmation("");
    setError(null);
  };
  const openPool = (pool: Row) => {
    setSelected(pool);
    setDialog("manage");
    setReason("");
    setDeleteMode(false);
    setDeleteConfirmation("");
    setError(null);
  };
  const gpuTargetField = (defaultValue: string[] = [], disabled = false) => (
    <fieldset>
      <legend>GPU 供给（按型号和整机卡数选择，可多选）</legend>
      <select
        required
        multiple
        name="gpu_target"
        size={Math.min(12, Math.max(4, inventory.length))}
        defaultValue={defaultValue}
        disabled={disabled}
      >
        {inventoryGroups.map(([sku, rows]) => (
          <optgroup
            key={sku}
            label={`${sku} · ${new Set(rows.map((row) => Number(row.gpu_count ?? 1))).size} 种整机规格`}
          >
            {rows.map((row) => {
              const gpuCount = Number(row.gpu_count ?? 1);
              const value = `${row.provider}|${row.region_id}|${row.gpu_sku}|${gpuCount}`;
              return (
                <option key={value} value={value}>
                  {gpuCount === 1 ? "单卡设备" : `${gpuCount} 卡设备`} · {text(row.provider)} ·{" "}
                  {text(row.region_name, text(row.region_id))} · 可创建 {text(row.available_replicas)} 台
                </option>
              );
            })}
          </optgroup>
        ))}
      </select>
      <small>按住 Command/Ctrl 可多选；同一池可以混合多个 GPU 型号、卡数和区域。</small>
    </fieldset>
  );
  return (
    <section className="band">
      <div className="section-title section-title-actions">
        <div className="title-group">
          <h2>GPU Pool</h2>
          <span>{pools.length}</span>
        </div>
        {canManage && (
          <button
            className="primary"
            type="button"
            onClick={() => {
              setError(null);
              setDialog("create");
            }}
          >
            创建 GPU Pool
          </button>
        )}
      </div>
      {pools.length === 0 ? (
        <Empty label="尚未划分 GPU Pool" />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>当前镜像</th>
                <th>GPU 供给</th>
                <th>执行模式</th>
                <th>状态</th>
                <th>更新时间</th>
                {canManage && <th aria-label="操作" />}
              </tr>
            </thead>
            <tbody>
              {pools.map((pool) => {
                return (
                  <tr key={text(pool.id)}>
                    <td>
                      <strong>{text(pool.current_model_alias, "未部署")}</strong>
                      <small className="table-subline mono">{text(pool.current_image_digest, "等待发布")}</small>
                      <small className="table-subline mono">{text(pool.id)}</small>
                    </td>
                    <td>{poolGpuSummary(pool)}</td>
                    <td>{pool.execution_mode === "batch" ? "批处理" : "在线服务"}</td>
                    <td>
                      <Status value={pool.status} />
                    </td>
                    <td>{time(pool.updated_at)}</td>
                    {canManage && (
                      <td className="action-cell">
                        <button className="secondary" type="button" onClick={() => openPool(pool)}>
                          管理
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {error && !dialog && <div className="operation-result operation-error">{error}</div>}
      {dialog === "create" && (
        <Modal title="创建 GPU Pool" onClose={closeDialog} wide>
          <form className="modal-form pool-modal-form" onSubmit={create}>
            {gpuTargetField()}
            <label>
              执行模式
              <select name="execution_mode" defaultValue="deployment">
                <option value="deployment">在线服务</option>
                <option value="batch">批处理</option>
              </select>
            </label>
            <label>
              派发模式
              <select name="dispatch_mode" value={createDispatchMode} onChange={(event) => setCreateDispatchMode(event.target.value as "worker_agent" | "direct_comfyui")}>
                <option value="direct_comfyui">Direct ComfyUI（公网端点）</option>
                <option value="worker_agent">Worker Agent（出站拉取）</option>
              </select>
            </label>
            <label>
              创建原因
              <input required minLength={8} name="reason" placeholder="例如：为 H3 配置 H20 在线池" />
            </label>
            {inventory.length === 0 && <p className="section-note">暂无可用 GPU，请先同步共绩库存。</p>}
            {error && <div className="operation-result operation-error">{error}</div>}
            <div className="modal-actions">
              <button className="secondary" disabled={busy} type="button" onClick={closeDialog}>
                取消
              </button>
              <button
                className="primary"
                disabled={busy || inventory.length === 0}
                type="submit"
              >
                {busy ? "创建中" : "创建 GPU Pool"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {dialog === "manage" && selected && (
        <Modal title="管理 GPU Pool" onClose={closeDialog} wide>
          <div className="pool-dialog-summary">
            <span className="mono">{text(selected.id)}</span>
            <Status value={selected.status} />
          </div>
          <form className="modal-form pool-modal-form" onSubmit={updateConfiguration}>
            <p className="section-note">池只保存资源规划；当前镜像由发布流程独立替换。</p>
            {gpuTargetField(targetValues(selected), selected.status !== "disabled")}
            <label>
              执行模式
              <select
                name="execution_mode"
                defaultValue={text(selected.execution_mode, "deployment")}
                disabled={selected.status !== "disabled"}
              >
                <option value="deployment">在线服务</option>
                <option value="batch">批处理</option>
              </select>
            </label>
            <label>
              派发模式
              <select
                name="dispatch_mode"
                defaultValue={text(selected.dispatch_mode, "worker_agent")}
                disabled={selected.status !== "disabled"}
              >
                <option value="direct_comfyui">Direct ComfyUI（公网端点）</option>
                <option value="worker_agent">Worker Agent（出站拉取）</option>
              </select>
            </label>
            <label>
              操作原因
              <input
                required
                minLength={8}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="说明本次修改或状态变更原因"
              />
            </label>
            {selected.status !== "disabled" && (
              <p className="section-note">修改 GPU 供给或执行模式前，需要先停用并完成资源排空。</p>
            )}
            {error && <div className="operation-result operation-error">{error}</div>}
            <div className="modal-actions pool-actions">
              {selected.status === "disabled" ? (
                <>
                  <button className="secondary" disabled={busy || reason.trim().length < 8} type="submit">
                    保存修改
                  </button>
                  <button
                    className="primary"
                    disabled={busy || reason.trim().length < 8}
                    type="button"
                    onClick={() => changeStatus("active")}
                  >
                    启用模型池
                  </button>
                </>
              ) : (
                <button
                  className="danger"
                  disabled={busy || reason.trim().length < 8}
                  type="button"
                  onClick={() => changeStatus("disabled")}
                >
                  停用模型池
                </button>
              )}
            </div>
          </form>
          {selected.status === "disabled" && !deleteMode && (
            <div className="pool-delete-entry">
              <button className="danger" disabled={busy} type="button" onClick={() => setDeleteMode(true)}>
                永久删除
              </button>
            </div>
          )}
          {deleteMode && (
            <div className="delete-confirmation">
              <strong>永久删除只适用于从未使用过的模型池</strong>
              <p>已有策略、Replica、调度、发布或容量历史时，平台会拒绝删除。请输入“永久删除”确认。</p>
              <input
                value={deleteConfirmation}
                onChange={(event) => setDeleteConfirmation(event.target.value)}
                placeholder="永久删除"
              />
              <div className="modal-actions">
                <button className="secondary" disabled={busy} type="button" onClick={() => setDeleteMode(false)}>
                  取消
                </button>
                <button
                  className="danger danger-solid"
                  disabled={busy || reason.trim().length < 8 || deleteConfirmation !== "永久删除"}
                  type="button"
                  onClick={permanentlyDelete}
                >
                  确认永久删除
                </button>
              </div>
            </div>
          )}
        </Modal>
      )}
    </section>
  );
}

const apiKeyScopes = [
  ["generations:create", "创建图片和视频任务"],
  ["tasks:read", "查询任务"],
  ["tasks:cancel", "取消任务"],
  ["files:write", "上传素材"],
  ["files:read", "读取素材"],
  ["models:read", "查询模型"],
  ["tasks:read_sensitive", "读取敏感请求"],
] as const;

function ApiKeyPanel() {
  const [keys, setKeys] = useState<Row[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void api<ListResponse>("/admin/v1/api-keys?limit=100")
      .then((value) => setKeys(value.data))
      .catch((cause) => setError(cause instanceof Error ? cause.message : "api_key_load_failed"));
  }, []);
  useEffect(load, [load]);
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const scopes = apiKeyScopes.flatMap(([scope]) => (values.get(`scope:${scope}`) === "on" ? [scope] : []));
    setBusy(true);
    setError(null);
    void mutate<Row>(
      "/admin/v1/api-keys",
      "POST",
      {
        name: values.get("name"),
        scopes,
        ...(values.get("expires_at")
          ? { expires_at: Math.floor(new Date(String(values.get("expires_at"))).getTime() / 1000) }
          : {}),
        reason: values.get("reason"),
      },
      crypto.randomUUID(),
    )
      .then((value) => {
        setNewKey(text(value.api_key, ""));
        setCopied(false);
        form.reset();
        load();
      })
      .catch((cause) => setError(cause instanceof Error ? cause.message : "api_key_create_failed"))
      .finally(() => setBusy(false));
  };
  const closeCreate = () => {
    if (busy) return;
    setCreateOpen(false);
    setNewKey(null);
    setCopied(false);
    setError(null);
  };
  const revoke = (row: Row) => {
    if (!window.confirm(`确认吊销 API Key「${text(row.name)}」？外部调用会立即失效。`)) return;
    setBusy(true);
    setError(null);
    void mutate<Row>(
      `/admin/v1/api-keys/${encodeURIComponent(text(row.id))}/revoke`,
      "POST",
      { reason: "Revoke API Key from admin console" },
      crypto.randomUUID(),
    )
      .then(() => load())
      .catch((cause) => setError(cause instanceof Error ? cause.message : "api_key_revoke_failed"))
      .finally(() => setBusy(false));
  };
  return (
    <section className="band access-band">
      <div className="section-title section-title-actions">
        <div className="title-group">
          <h2>平台 API Key</h2>
          <span>Bearer Token</span>
        </div>
        <button
          className="primary"
          type="button"
          onClick={() => {
            setError(null);
            setNewKey(null);
            setCopied(false);
            setCreateOpen(true);
          }}
        >
          创建 API Key
        </button>
      </div>
      <p className="section-note">外部系统通过 Authorization: Bearer API_KEY 访问 /v1。密钥只在创建成功后显示一次。</p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>名称</th>
              <th>Key</th>
              <th>权限</th>
              <th>状态</th>
              <th>最后使用</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {keys.map((row) => (
              <tr key={text(row.id)}>
                <td>{text(row.name)}</td>
                <td className="mono">
                  {text(row.key_prefix)}…{text(row.key_last_four)}
                </td>
                <td>{Array.isArray(row.scopes) ? row.scopes.map(String).join(", ") : "-"}</td>
                <td>
                  <Status value={row.status} />
                </td>
                <td>{time(row.last_used_at)}</td>
                <td>
                  {row.status === "active" && (
                    <button className="danger" disabled={busy} type="button" onClick={() => revoke(row)}>
                      吊销
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {keys.length === 0 && <Empty label="尚未创建 API Key" />}
      </div>
      {error && !createOpen && <div className="operation-result operation-error">{error}</div>}
      {createOpen && (
        <Modal title={newKey ? "API Key 已创建" : "创建 API Key"} onClose={closeCreate} dismissible={!newKey}>
          {newKey ? (
            <div className="modal-key-result">
              <p>密钥只显示这一次，请立即保存。</p>
              <div className="key-copy-row">
                <code>{newKey}</code>
                <button
                  className="secondary"
                  type="button"
                  onClick={() =>
                    void navigator.clipboard?.writeText(newKey).then(() => {
                      setCopied(true);
                    })
                  }
                >
                  {copied ? "已复制" : "复制"}
                </button>
              </div>
              <div className="modal-actions">
                <button className="primary" type="button" onClick={closeCreate}>
                  我已保存
                </button>
              </div>
            </div>
          ) : (
            <form className="modal-form api-key-form" onSubmit={submit}>
              <label>
                名称
                <input required name="name" placeholder="例如：生产渲染服务" />
              </label>
              <label>
                过期时间（可选）
                <input name="expires_at" type="date" />
              </label>
              <fieldset>
                <legend>允许的操作</legend>
                <div className="api-scope-grid">
                  {apiKeyScopes.map(([scope, label]) => (
                    <label className="api-scope" key={scope}>
                      <input
                        defaultChecked={scope !== "tasks:read_sensitive"}
                        name={`scope:${scope}`}
                        type="checkbox"
                      />
                      <span>{label}</span>
                      <small className="mono">{scope}</small>
                    </label>
                  ))}
                </div>
              </fieldset>
              <label>
                创建原因
                <input required minLength={8} name="reason" placeholder="说明调用方和用途" />
              </label>
              {error && <div className="operation-result operation-error">{error}</div>}
              <div className="modal-actions">
                <button className="secondary" disabled={busy} type="button" onClick={closeCreate}>
                  取消
                </button>
                <button className="primary" disabled={busy} type="submit">
                  {busy ? "处理中" : "创建 API Key"}
                </button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </section>
  );
}

function ReleaseWorkbench({
  onOpenCapacity,
  initialReleaseId,
}: {
  onOpenCapacity: () => void;
  initialReleaseId: string | null;
}) {
  const [releases, setReleases] = useState<Row[]>([]);
  const [pools, setPools] = useState<Row[]>([]);
  const [selectedReleaseId, setSelectedReleaseId] = useState("");
  const [preview, setPreview] = useState<Row | null>(null);
  const [rollout, setRollout] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const [releaseList, poolList] = await Promise.all([
      api<ListResponse>("/admin/v1/releases?limit=200"),
      api<ListResponse>("/admin/v1/pools?limit=200"),
    ]);
    const approvedReleases = releaseList.data.filter((row) => row.status === "approved");
    setReleases(approvedReleases);
    if (initialReleaseId) {
      const initialRelease = approvedReleases.find((row) => text(row.id) === initialReleaseId);
      if (initialRelease) setSelectedReleaseId(initialReleaseId);
    }
    setPools(poolList.data);
  }, [initialReleaseId]);
  useEffect(() => void load().catch(() => setError("release_resources_load_failed")), [load]);
  const execute = async (operation: () => Promise<Row>, destination: (value: Row) => void) => {
    setBusy(true);
    setError(null);
    try {
      destination(await operation());
    } catch (cause) {
      setError(releaseErrorMessage(cause, "release_operation_failed"));
    } finally {
      setBusy(false);
    }
  };
  const previewRollout = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const targetPoolIds = values.getAll("target_pool_ids").map(String).filter(Boolean);
    if (targetPoolIds.length === 0) {
      setError("请选择至少一个 GPU Pool");
      return;
    }
    const expectedPoolVersions = Object.fromEntries(
      targetPoolIds.map((poolId) => [poolId, Number(pools.find((row) => row.id === poolId)?.version ?? 0)]),
    );
    void execute(
      () =>
        mutate<Row>(
          "/admin/v1/rollouts/preview",
          "POST",
          {
            release_id: values.get("release_id"),
            target_pool_ids: targetPoolIds,
            expected_pool_versions: expectedPoolVersions,
            strategy: rolloutStrategyFromForm(values),
            reason: values.get("reason"),
          },
          crypto.randomUUID(),
          undefined,
        ),
      setPreview,
    );
  };
  const startRollout = () => {
    if (!preview) return;
    const previews = Array.isArray(preview.previews) ? (preview.previews as Row[]) : [preview];
    const poolIds = previews.map((item) => text(item.pool_id)).filter((value) => value !== "-");
    const previewIds = previews.map((item) => text(item.id)).filter((value) => value !== "-");
    void execute(
      () =>
        mutate<Row>(
          "/admin/v1/rollouts",
          "POST",
          {
            release_id: text(preview.target_release_id, selectedReleaseId),
            ...(poolIds.length > 1
              ? { target_pool_ids: poolIds, preview_ids: previewIds }
              : {
                  pool_id: poolIds[0],
                  preview_id: previewIds[0],
                  expected_pool_version: Number(previews[0]?.pool_version ?? 0),
                }),
            reason: "Start reviewed model image rollout",
          },
          crypto.randomUUID(),
          poolIds.length === 1 ? Number(previews[0]?.pool_version ?? 0) : undefined,
        ),
      (value) => {
        setPreview(null);
        setRollout(value);
      },
    );
  };
  const selectableReleases = releases;
  const previewImpact = preview?.impact as Row | undefined;
  const previewStrategy = preview?.strategy as Row | undefined;
  const eligiblePools = pools.filter((pool) => text(pool.status) === "active");
  return (
    <section className="band release-workbench">
      <div className="section-title">
        <h2>上线模型</h2>
        <Status value={busy ? "submitting" : "idle"} />
      </div>
      <form className="release-form rollout-form" onSubmit={previewRollout}>
        <p className="section-note wide">
          选择已批准 Release 和一个或多个 GPU Pool。Pool 只代表资源分区，当前运行什么镜像由本次发布决定。
        </p>
        {selectableReleases.length === 0 && (
          <p className="operation-result wide">暂无已批准 Release，请先在“模型管理”创建模型并填写首个 Release。</p>
        )}
        <div className="subsection-title wide">
          <h3>上线发布</h3>
        </div>
        <p className="section-note wide">只有确认发布后，平台才会按目标 GPU 池预热镜像、创建实例并逐步切换流量。</p>
        <label>
          目标 Release
          <select
            required
            name="release_id"
            value={selectedReleaseId}
            onChange={(event) => setSelectedReleaseId(event.target.value)}
          >
            <option value="">选择已批准 Release</option>
            {selectableReleases.map((release) => (
              <option key={text(release.id)} value={text(release.id)}>
                {text(release.alias)} · {text(release.image_digest).slice(0, 20)}…
              </option>
            ))}
          </select>
        </label>
        <label>
          目标模型池
          <select key={selectedReleaseId || "pool-select"} required multiple name="target_pool_ids" defaultValue={[]}>
            {pools.map((pool) => (
              <option key={text(pool.id)} value={text(pool.id)} disabled={text(pool.status) !== "active"}>
                {poolGpuSummary(pool)} · {text(pool.status)} · 当前 {text(pool.current_image_digest, "未部署")}
              </option>
            ))}
          </select>
        </label>
        {pools.length > 0 && eligiblePools.length < pools.length && (
          <p className="section-note wide">已停用的 GPU Pool 仅展示状态，启用后才能选择发布。</p>
        )}
        {eligiblePools.length === 0 && selectedReleaseId && (
          <div className="operation-result wide">
            暂无已启用的 GPU Pool，请先在容量页启用资源池。
            <button className="secondary" type="button" onClick={onOpenCapacity}>
              去容量管理 GPU Pool
            </button>
          </div>
        )}
        <p className="section-note wide">
          发布创建后立即排空旧机器；目标镜像就绪前新任务保持排队，之后逐机替换并继续按策略冷热扩缩容。
        </p>
        <label>
          额外实例
          <input required name="max_surge" type="number" min="0" max="100" defaultValue="1" />
        </label>
        <label>
          最大不可用实例
          <input required name="max_unavailable" type="number" min="0" max="100" defaultValue="0" />
        </label>
        <label>
          额外成本上限（分）
          <input required name="maximum_extra_cost_minor" type="number" min="0" defaultValue="600" />
        </label>
        <label className="wide">
          发布原因
          <input required minLength={8} name="reason" />
        </label>
        <details className="advanced wide">
          <summary>高级设置</summary>
          <div className="advanced-grid">
            <label>
              单批实例
              <input required name="batch_size" type="number" min="1" max="100" defaultValue="1" />
            </label>
            <label>
              就绪超时（秒）
              <input required name="readiness_timeout_seconds" type="number" min="60" defaultValue="1800" />
            </label>
            <label>
              稳定窗口（秒）
              <input required name="readiness_stability_seconds" type="number" min="10" defaultValue="60" />
            </label>
            <label>
              总超时（秒）
              <input required name="progress_deadline_seconds" type="number" min="300" defaultValue="7200" />
            </label>
            <label>
              最大失败率（基点）
              <input required name="maximum_failure_rate_basis_points" type="number" min="0" defaultValue="500" />
            </label>
            <label>
              最大耗时回退（基点）
              <input
                required
                name="maximum_duration_regression_basis_points"
                type="number"
                min="0"
                defaultValue="2500"
              />
            </label>
            <label>
              币种
              <select name="currency" defaultValue="CNY">
                <option value="CNY">CNY</option>
              </select>
            </label>
            <label>
              回滚保留（秒）
              <input required name="rollback_retention_seconds" type="number" min="3600" defaultValue="604800" />
            </label>
            <label className="check-label">
              <input name="skip_prewarm" type="checkbox" />
              跳过镜像预热
            </label>
            <label className="check-label">
              <input name="pause_on_failure" type="checkbox" defaultChecked />
              失败时暂停
            </label>
          </div>
        </details>
        <button
          className="primary"
          disabled={busy || selectableReleases.length === 0 || eligiblePools.length === 0}
          type="submit"
        >
          生成影响预览
        </button>
      </form>
      {preview && (
        <div className="release-result">
          <div className="section-title">
            <h2>影响预览</h2>
            <button className="primary" disabled={busy} type="button" onClick={startRollout}>
              确认发布
            </button>
          </div>
          <dl className="facts result-facts">
            <div>
              <dt>源 Digest</dt>
              <dd className="mono hash">{text(preview.source_image_digest)}</dd>
            </div>
            <div>
              <dt>目标 Digest</dt>
              <dd className="mono hash">{text(preview.target_image_digest)}</dd>
            </div>
            <div>
              <dt>替换实例</dt>
              <dd>{text(previewImpact?.replacement_steps)}</dd>
            </div>
            <div>
              <dt>额外成本</dt>
              <dd>
                {text(previewImpact?.estimated_extra_cost_minor)} {text(previewStrategy?.currency, "CNY")}
              </dd>
            </div>
            <div>
              <dt>镜像预热</dt>
              <dd>{previewStrategy?.skip_prewarm === true ? "已跳过" : "启用"}</dd>
            </div>
          </dl>
        </div>
      )}
      {rollout && (
        <div className="release-result">
          <div className="section-title">
            <h2>发布已开始</h2>
            <Status value={rollout.status} />
          </div>
          <span className="mono">{text(rollout.id)}</span>
        </div>
      )}
      {error && <div className="operation-result operation-error">{error}</div>}
    </section>
  );
}

function PublicTrafficPanel({ canManage }: { canManage: boolean }) {
  const [releases, setReleases] = useState<Row[]>([]);
  const [aliases, setAliases] = useState<Row[]>([]);
  const [rollouts, setRollouts] = useState<Row[]>([]);
  const [selected, setSelected] = useState<Row | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const [releaseList, aliasList, rolloutList] = await Promise.all([
      api<ListResponse>("/admin/v1/releases?limit=200"),
      api<ListResponse>("/admin/v1/aliases?limit=200"),
      api<ListResponse>("/admin/v1/rollouts?limit=200"),
    ]);
    setReleases(releaseList.data.filter((row) => row.status === "approved"));
    setAliases(aliasList.data);
    setRollouts(rolloutList.data);
  }, []);
  useEffect(() => void load().catch(() => setError("public_traffic_load_failed")), [load]);

  const openTraffic = async () => {
    if (!selected) return;
    const alias = text(selected.alias, "");
    const activeAlias = aliases.find((row) => text(row.alias) === alias && row.status === "active");
    const expectedVersion = activeAlias ? Number(activeAlias.version) : 0;
    setBusy(true);
    setError(null);
    try {
      await mutate<Row>(
        `/admin/v1/aliases/${encodeURIComponent(alias)}/switch`,
        "POST",
        {
          model_id: text(selected.model_id),
          release_id: text(selected.id),
          expected_version: expectedVersion,
          reason,
        },
        crypto.randomUUID(),
        expectedVersion,
      );
      setSelected(null);
      setReason("");
      await load();
    } catch (cause) {
      setError(releaseErrorMessage(cause, "public_traffic_open_failed"));
    } finally {
      setBusy(false);
    }
  };

  const candidates = releases.filter((release) => release.accept_new_tasks !== true);
  return (
    <section className="band">
      <div className="section-title section-title-actions">
        <div className="title-group">
          <h2>公共流量</h2>
          <span>{candidates.length} 条待切换</span>
        </div>
      </div>
      <p className="section-note">
        Rollout 完成只代表实例已替换。只有能力验证通过且存在已完成 Rollout 的 Release，才能在这里切换模型 alias
        并接收公共任务。
      </p>
      {releases.length === 0 ? (
        <Empty label="暂无已批准 Release" />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>模型 alias</th>
                <th>Release</th>
                <th>能力</th>
                <th>成熟度</th>
                <th>接收公共任务</th>
                {canManage && <th aria-label="操作" />}
              </tr>
            </thead>
            <tbody>
              {releases.map((release) => {
                const rolledOut = rollouts.some(
                  (rollout) => text(rollout.target_release_id) === text(release.id) && rollout.status === "completed",
                );
                const directRelease = release.dispatch_mode === "direct_comfyui";
                const verified = release.capabilities_status === "verified" || directRelease;
                const enabled = release.accept_new_tasks === true;
                return (
                  <tr key={text(release.id)}>
                    <td className="mono">{text(release.alias)}</td>
                    <td className="mono">{text(release.id)}</td>
                    <td>
                      <Status value={text(release.capabilities_status, "unknown")} />
                    </td>
                    <td>
                      <Status value={release.maturity} />
                    </td>
                    <td>
                      <Status value={enabled ? "enabled" : "disabled"} />
                    </td>
                    {canManage && (
                      <td className="action-cell">
                        {enabled ? (
                          <span className="section-note">已开放</span>
                        ) : (
                          <button
                            className="primary compact-action"
                            type="button"
                            disabled={!verified || !rolledOut}
                            title={!verified ? "等待能力验证" : !rolledOut ? "等待 Rollout 完成" : "开放公共流量"}
                            onClick={() => {
                              setError(null);
                              setReason("");
                              setSelected(release);
                            }}
                          >
                            开放公共流量
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {error && <div className="operation-result operation-error">{error}</div>}
      {selected && (
        <Modal title="开放公共流量" onClose={() => !busy && setSelected(null)}>
          <p className="section-note">
            即将把 <span className="mono">{text(selected.alias)}</span> 指向 Release{" "}
            <span className="mono">{text(selected.id)}</span>，之后新任务会进入该 Release。
          </p>
          <label>
            操作原因
            <input
              required
              minLength={8}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="说明开放公共流量原因"
            />
          </label>
          {error && <div className="operation-result operation-error">{error}</div>}
          <div className="modal-actions">
            <button className="secondary" disabled={busy} type="button" onClick={() => setSelected(null)}>
              取消
            </button>
            <button className="primary" disabled={busy || reason.trim().length < 8} type="button" onClick={openTraffic}>
              {busy ? "切换中" : "确认开放"}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}

type CapacitySection = "inventory" | "pools" | "policies" | "runtime" | "endpoints" | "provider";

const policyTypes = ["capacity", "budget", "region", "retry"] as const;
type PolicyType = (typeof policyTypes)[number];

const policyLabels: Record<PolicyType, string> = {
  capacity: "容量",
  budget: "预算",
  region: "区域",
  retry: "重试",
};

const basePolicyConfiguration = (pool: Row): Record<PolicyType, Record<string, unknown>> => {
  const targets = Array.isArray(pool.gpu_targets) ? (pool.gpu_targets as Row[]) : [];
  const regions = [...new Set((targets.length ? targets : [pool]).map((target) => text(target.region_id)))].filter(
    (value) => value !== "-",
  );
  const providers = [...new Set((targets.length ? targets : [pool]).map((target) => text(target.provider)))].filter(
    (value) => value !== "-",
  );
  return {
    capacity: {
      mode: "automatic",
      min_replicas: 0,
      max_replicas: 10,
      queue_target_seconds: 60,
      max_queue_eta_seconds: 900,
      backlog_drain_seconds: 1800,
      target_utilization_percent: 75,
      scale_up_step: 2,
      emergency_scale_up_step: 10,
      scale_down_step_percent: 10,
      idle_window_seconds: 900,
      scale_down_observation_seconds: 900,
      scale_down_cooldown_seconds: 1200,
      scale_up_cooldown_seconds: 60,
      hysteresis_percent: 10,
      scale_down_safety_margin_percent: 25,
      min_hold_seconds: 1800,
      provisioning_p90_seconds: 300,
      min_net_benefit_minor: 0,
      min_net_saving_minor: 0,
      wait_value_minor_per_minute: 0,
    },
    budget: { currency: "CNY", hourly_limit_minor: 3000, daily_limit_minor: 30000, minimum_margin_minor: 10 },
    region: {
      allowed_regions: regions,
      ...(providers.length > 0 ? { allowed_providers: providers } : {}),
      max_price_per_gpu_hour_minor: 10000,
      completion_weight: 5,
      cost_weight: 5,
      failure_weight: 5,
      cold_start_weight: 5,
      transfer_weight: 5,
    },
    retry: {
      max_attempts: 3,
      initial_backoff_seconds: 30,
      max_backoff_seconds: 300,
      retryable_codes: ["provider_unavailable", "operation_timeout", "rate_limited"],
    },
  };
};

function PolicySetupPanel({ canManage }: { canManage: boolean }) {
  const [pools, setPools] = useState<Row[]>([]);
  const [policies, setPolicies] = useState<Row[]>([]);
  const [selectedPoolId, setSelectedPoolId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const [poolList, policyList] = await Promise.all([
      api<ListResponse>("/admin/v1/pools?limit=200"),
      api<ListResponse>("/admin/v1/policies?limit=200"),
    ]);
    setPools(poolList.data);
    setPolicies(policyList.data);
    if (!selectedPoolId && poolList.data[0]) setSelectedPoolId(text(poolList.data[0].id, ""));
  }, [selectedPoolId]);
  useEffect(() => void load().catch(() => setError("策略记录读取失败")), [load]);
  const selectedPool = pools.find((pool) => text(pool.id) === selectedPoolId);
  const published = new Set(
    policies
      .filter((policy) => text(policy.pool_id) === selectedPoolId && text(policy.status) === "published")
      .map((policy) => text(policy.policy_type)),
  );
  const publishBasePolicies = async () => {
    if (!selectedPool || !canManage) return;
    setBusy(true);
    setError(null);
    try {
      const configurations = basePolicyConfiguration(selectedPool);
      for (const policyType of policyTypes) {
        if (published.has(policyType)) continue;
        const reason = `Publish baseline ${policyType} policy for model pool`;
        const validated = await mutate<Row>(
          "/admin/v1/policies/validate",
          "POST",
          { policy_type: policyType, pool_id: selectedPool.id, configuration: configurations[policyType], reason },
          crypto.randomUUID(),
        );
        const version = Number(validated.version);
        const preview = await mutate<Row>(
          `/admin/v1/policies/${encodeURIComponent(text(validated.id))}/impact-previews`,
          "POST",
          { expected_policy_version: version, horizon_seconds: 3600, reason },
          crypto.randomUUID(),
          version,
        );
        await mutate<Row>(
          `/admin/v1/policies/${encodeURIComponent(text(validated.id))}/publish`,
          "POST",
          { expected_policy_version: version, preview_id: preview.id, reason },
          crypto.randomUUID(),
          version,
        );
      }
      await load();
    } catch (cause) {
      setError(poolErrorMessage(cause, "策略发布失败"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="band policy-setup">
      <div className="section-title section-title-actions">
        <div className="title-group">
          <h2>池策略</h2>
          <span>启用前置条件</span>
        </div>
      </div>
      <p className="section-note">
        模型池必须分别发布容量、预算、区域和重试策略后才能启用。下面的基础策略会明确写入数据库，并可在后续策略版本中调整。
      </p>
      {pools.length === 0 ? (
        <Empty label="暂无模型池" />
      ) : (
        <>
          <label>
            目标模型池
            <select value={selectedPoolId} onChange={(event) => setSelectedPoolId(event.target.value)}>
              {pools.map((pool) => (
                <option key={text(pool.id)} value={text(pool.id)}>
                  {poolGpuSummary(pool)} · {text(pool.status)}
                </option>
              ))}
            </select>
          </label>
          <div className="policy-status-grid">
            {policyTypes.map((policyType) => (
              <div className="policy-status" key={policyType}>
                <strong>{policyLabels[policyType]}</strong>
                <Status value={published.has(policyType) ? "published" : "missing"} />
              </div>
            ))}
          </div>
          <p className="section-note">
            基础配置：自动扩缩容（0-10 实例）、CNY 30 元/小时与 300 元/天预算、仅允许当前池区域、最多重试 3 次。
          </p>
          {canManage ? (
            <button
              className="primary"
              disabled={busy || !selectedPool || published.size === policyTypes.length}
              type="button"
              onClick={() => void publishBasePolicies()}
            >
              {busy ? "发布策略中" : published.size === policyTypes.length ? "四类策略已发布" : "发布基础策略"}
            </button>
          ) : (
            <p className="section-note">当前账号没有策略写权限。</p>
          )}
          {error && <div className="operation-result operation-error">{error}</div>}
        </>
      )}
    </section>
  );
}

function ReplicaReclaimTable({ canManage }: { canManage: boolean }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    void api<ListResponse>("/admin/v1/replicas?limit=200")
      .then((value) => setRows(value.data))
      .catch((cause) => setError(cause instanceof Error ? cause.message : "replica_load_failed"));
  }, []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [load]);
  const reclaim = (ids: string[]) => {
    if (!ids.length) return;
    if (!window.confirm(`确认回收 ${ids.length} 台算力实例？当前无活跃任务的实例会提交 Stop/Reclaim。`)) return;
    setBusy(true);
    setError(null);
    void mutate<Row>(
      ids.length === 1
        ? `/admin/v1/replicas/${encodeURIComponent(ids[0] ?? "")}/reclaim`
        : "/admin/v1/replicas/reclaim",
      "POST",
      ids.length === 1 ? { reason: "管理员手动回收算力实例" } : { replica_ids: ids, reason: "管理员批量回收算力实例" },
      crypto.randomUUID(),
    )
      .then(() => {
        setSelected(new Set());
        load();
      })
      .catch((cause) => setError(cause instanceof Error ? cause.message : "replica_reclaim_failed"))
      .finally(() => setBusy(false));
  };
  return (
    <section className="band">
      <div className="section-title section-title-actions">
        <div className="title-group"><h2>运行机器 / Replica</h2><span>{rows.length}</span></div>
        {canManage && <button className="primary" type="button" disabled={busy || selected.size === 0} onClick={() => reclaim([...selected])}>批量回收 ({selected.size})</button>}
      </div>
      {rows.length === 0 ? <Empty label="暂无算力实例" /> : <div className="table-wrap"><table>
        <thead><tr><th>{canManage ? "选择" : ""}</th><th>Replica</th><th>Provider 资源</th><th>GPU</th><th>状态</th><th>期望状态</th><th>操作</th></tr></thead>
        <tbody>{rows.map((row) => { const id = text(row.id); const checked = selected.has(id); return <tr key={id}>
          <td>{canManage && <input type="checkbox" aria-label={`选择 ${id}`} checked={checked} onChange={() => setSelected((current) => { const next = new Set(current); checked ? next.delete(id) : next.add(id); return next; })} />}</td>
          <td className="mono">{id}</td><td className="mono">{text(row.provider_resource_id)}</td><td>{text(row.gpu_sku)} × {text(row.gpu_count)}</td><td><Status value={row.observed_state} /></td><td><Status value={row.desired_state} /></td>
          <td>{canManage && <button className="secondary" type="button" disabled={busy || ["terminated", "draining"].includes(text(row.observed_state))} onClick={() => reclaim([id])}>回收</button>}</td>
        </tr>; })}</tbody>
      </table></div>}
      {error && <div className="operation-result operation-error">{error}</div>}
    </section>
  );
}

function CapacityConsole({
  permissions,
  initialReleaseId,
}: {
  permissions: string[];
  initialReleaseId?: string | null;
}) {
  const [section, setSection] = useState<CapacitySection>("inventory");
  const [providerSyncVersion, setProviderSyncVersion] = useState(0);
  const canManagePools = permissions.includes("policies:write");
  const canManageProvider = permissions.includes("provider_credentials:write");
  const sections: ReadonlyArray<readonly [CapacitySection, string]> = [
    ["inventory", "GPU 库存"],
    ["pools", "GPU Pool"],
    ["policies", "池策略"],
    ["runtime", "运行状态"],
    ["endpoints", "算力实例"],
    ["provider", "Provider 设置"],
  ];
  useEffect(() => {
    if (initialReleaseId) setSection("pools");
  }, [initialReleaseId]);
  return (
    <>
      <nav className="section-tabs" aria-label="容量与算力功能">
        {sections.map(([value, label]) => (
          <button
            className={section === value ? "active" : ""}
            key={value}
            type="button"
            onClick={() => setSection(value)}
          >
            {label}
          </button>
        ))}
      </nav>
      {section === "inventory" && (
        <>
          {canManageProvider && <ProviderSyncPanel onSynced={() => setProviderSyncVersion((value) => value + 1)} />}
          <GpuInventoryPanel key={`gpu-inventory-${providerSyncVersion}`} />
        </>
      )}
      {section === "pools" && (
        <ModelPoolPanel
          key={`model-pools-${providerSyncVersion}-${initialReleaseId ?? ""}`}
          canManage={canManagePools}
          initialReleaseId={initialReleaseId}
        />
      )}
      {section === "policies" && <PolicySetupPanel canManage={canManagePools} />}
      {section === "runtime" && (
        <>
          <ResourceTable
            title="容量计划"
            path="/admin/v1/capacity-plans"
            columns={[
              "id",
              "pool_id",
              "status",
              "current_replicas",
              "desired_replicas",
              "queue_slo_replicas",
              "cost_minor",
              "net_benefit_minor",
              "suppression_reason",
              "created_at",
            ]}
          />
          <ReplicaReclaimTable canManage={permissions.includes("workers:drain")} />
          <ResourceTable
            title="Worker"
            path="/admin/v1/workers"
            refreshMs={5000}
            columns={["id", "replica_id", "pool_id", "model_alias", "release_id", "status", "ready", "health_status", "replica_observed_state", "provider_operation_status", "last_heartbeat_at"]}
          />
        </>
      )}
      {section === "endpoints" && (
        <>
          <ReplicaReclaimTable canManage={permissions.includes("workers:drain")} />
          <ResourceTable
            title="公网端点"
            path="/admin/v1/worker-endpoints"
            refreshMs={5000}
            columns={["id", "replica_id", "provider_resource_id", "host", "port", "status", "generation", "last_probe_at", "current_attempt_id", "current_attempt_status"]}
          />
          <ResourceTable
            title="Direct ComfyUI 派发"
            path="/admin/v1/dispatch-attempts"
            refreshMs={3000}
            columns={["id", "attempt_id", "task_id", "replica_id", "endpoint_generation", "remote_prompt_id", "status", "retry_count", "last_error", "submitted_at", "completed_at"]}
          />
        </>
      )}
      {section === "provider" &&
        (canManageProvider ? <ProviderCredentialPanel /> : <Empty label="没有 Provider 设置权限" />)}
    </>
  );
}

function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [authError, setAuthError] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [view, setView] = useState<View>("overview");
  const [taskId, setTaskId] = useState<string | null>(null);
  const [releaseToPublish, setReleaseToPublish] = useState<string | null>(null);
  useEffect(
    () =>
      void api<Session>("/admin/v1/sessions/current")
        .then(setSession)
        .catch(() => setAuthError(true)),
    [],
  );
  const title = useMemo(
    () =>
      ({
        overview: "运行概览",
        tasks: "任务排障",
        models: "模型管理",
        capacity: "容量与算力",
        releases: "模型发布",
        access: "访问控制",
        audit: "安全审计",
      })[view],
    [view],
  );
  const localSignIn = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoginBusy(true);
    setLoginError(null);
    const response = await fetch(adminApiRequestUrl("/admin/v1/sessions/login"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ username, password }),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: { code?: string } };
      setLoginError(payload.error?.code ?? "登录失败");
      setLoginBusy(false);
      return;
    }
    const issued = (await response.json()) as Session & { csrf_token: string };
    saveCsrfToken(issued.csrf_token);
    setSession(issued);
    setAuthError(false);
    setLoginBusy(false);
  };
  if (authError)
    return (
      <main className="auth-state">
        <div className="brand">ASTRA</div>
        <h1>登录控制台</h1>
        <form onSubmit={(event) => void localSignIn(event)}>
          <label>
            用户名
            <input required value={username} onChange={(event) => setUsername(event.target.value)} />
          </label>
          <label>
            密码
            <input required type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
          </label>
          {loginError && <div className="operation-error">{loginError}</div>}
          <button className="primary" disabled={loginBusy} type="submit">
            {loginBusy ? "登录中" : "登录"}
          </button>
        </form>
      </main>
    );
  if (!session)
    return (
      <main className="auth-state">
        <div className="spinner" role="status" aria-label="加载中" />
      </main>
    );
  const labels: Record<View, string> = {
    overview: "概览",
    tasks: "任务",
    models: "模型",
    capacity: "容量",
    releases: "发布",
    access: "访问控制",
    audit: "审计",
  };
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">ASTRA</div>
        <nav>
          {(Object.keys(labels) as View[]).map((item) =>
            item === "access" && !session.permissions.includes("identity:admin") ? null : (
              <button type="button" key={item} className={view === item ? "active" : ""} onClick={() => setView(item)}>
                {labels[item]}
              </button>
            ),
          )}
        </nav>
        <div className="identity">
          <strong>{session.display_name ?? session.email ?? "Operator"}</strong>
          <span>{session.project_id}</span>
        </div>
      </aside>
      <main className="workspace">
        <header className="topbar">
          <div>
            <span className="label">CONTROL PLANE</span>
            <h1>{title}</h1>
          </div>
          <Status value="healthy" />
        </header>
        {view === "overview" && <Overview />}
        {view === "tasks" && (
          <section className="band">
            <TaskTable onSelect={setTaskId} />
          </section>
        )}
        {view === "models" && (
          <ModelCatalog
            canManage={session.permissions.includes("releases:write")}
            onReleaseCreated={(releaseId) => {
              setReleaseToPublish(releaseId);
              setView("capacity");
            }}
          />
        )}
        {view === "capacity" && (
          <CapacityConsole permissions={session.permissions} initialReleaseId={releaseToPublish} />
        )}
        {view === "releases" && (
          <>
            {session.permissions.includes("releases:write") && session.permissions.includes("rollouts:write") && (
              <ReleaseWorkbench onOpenCapacity={() => setView("capacity")} initialReleaseId={releaseToPublish} />
            )}
            <PublicTrafficPanel canManage={session.permissions.includes("rollouts:write")} />
            <ResourceTable
              title="Release"
              path="/admin/v1/releases"
              columns={["id", "alias", "maturity", "image_digest", "dispatch_mode", "workflow_profile", "comfyui_port", "max_concurrency", "accept_new_tasks", "created_at"]}
            />
            <ResourceTable
              title="Rollout"
              path="/admin/v1/rollouts"
              refreshMs={5000}
              columns={["id", "pool_id", "target_release_id", "status", "updated_at"]}
            />
          </>
        )}
        {view === "access" &&
          (session.permissions.includes("identity:admin") ? <ApiKeyPanel /> : <Empty label="没有访问控制权限" />)}
        {view === "audit" && (
          <ResourceTable
            title="不可变审计"
            path="/admin/v1/audit-events"
            pageSize={25}
            columns={["created_at", "actor_id", "action", "resource_id", "outcome", "reason_code"]}
          />
        )}
      </main>
      {taskId && <TaskDetail id={taskId} onClose={() => setTaskId(null)} />}
    </div>
  );
}
const root = document.getElementById("root");
if (!root) throw new Error("admin_web_root_missing");
const reactRoot: Root = import.meta.hot?.data.reactRoot ?? createRoot(root);
if (import.meta.hot) import.meta.hot.data.reactRoot = reactRoot;
reactRoot.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
