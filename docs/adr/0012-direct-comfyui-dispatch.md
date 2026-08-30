# ADR-0012: Experimental Direct ComfyUI Dispatch

## Decision

`direct_comfyui` is an active outbound dispatch mode for experimental GPU Pools. Astra Scheduler continues to create immutable reservations; the Dispatcher claims the reservation with a PostgreSQL CAS and calls the registered ComfyUI endpoint. The existing Worker Agent pull mode remains available as `worker_agent`.

Endpoint records are persisted in PostgreSQL with a generation. Provider remote-port responses are normalized into `worker_endpoints`; public URLs are never stored in Redis or embedded in provider resource IDs. `dispatch_attempts` records the remote prompt ID and reconciliation state.

ComfyUI queue/history and webhooks are not sources of truth. Astra PostgreSQL Attempt/Lease state and S3 objects define task completion. A prompt timeout is reconciled by the recorded prompt ID before any retry. Endpoint failures stop new dispatches and trigger Provider reconciliation.

The mode is restricted to explicitly enabled experimental Pools. The original H3 image and permissive CORS listener are allowed only for that experiment; Stable releases must reject this profile until the network boundary is hardened. Real Provider runs require an explicit cost ceiling and automatic reclaim guard.

## Consequences

- Direct public networking is a deliberate exception and must be visible in the admin console and audit log.
- Endpoint rotation preserves old generations for orphan reconciliation.
- The fixed FL2VA turbo 4-step workflow is a separate profile and cannot reuse Ref2VA weights.
