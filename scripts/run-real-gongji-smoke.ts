import { loadProviderControllerConfig } from "@astra/config";

const config = loadProviderControllerConfig();
if (config.PROVIDER_DRIVER !== "gongji") throw new Error("PROVIDER_DRIVER=gongji is required");
if (!config.ASTRA_LOCAL_ENABLE_REAL_PROVIDER) throw new Error("ASTRA_LOCAL_ENABLE_REAL_PROVIDER=true is required");
if (config.ASTRA_REAL_RUN_MAX_COST_MINOR === undefined) throw new Error("ASTRA_REAL_RUN_MAX_COST_MINOR is required");
if (!config.ASTRA_REAL_RUN_AUTO_RECLAIM) throw new Error("ASTRA_REAL_RUN_AUTO_RECLAIM=true is required");
if (config.ASTRA_REAL_RUN_MAX_REPLICAS !== 2) throw new Error("real smoke is fixed to at most two replicas");

console.log(JSON.stringify({
  event: "real_gongji_smoke_guard_passed",
  provider: config.PROVIDER_DRIVER,
  max_cost_minor: config.ASTRA_REAL_RUN_MAX_COST_MINOR,
  max_replicas: config.ASTRA_REAL_RUN_MAX_REPLICAS,
  auto_reclaim: config.ASTRA_REAL_RUN_AUTO_RECLAIM,
  workflow_profile: "minimax-h3-fl2va-turbo4-direct",
  note: "Use the control-plane provisioning and dispatcher services to execute the documented lifecycle; credentials are loaded from the encrypted repository.",
}));
