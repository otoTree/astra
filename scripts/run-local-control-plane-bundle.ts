import { resolveLocalProviderCredentialEnvironment } from "@astra/config";

type ManagedProcess = {
  name: string;
  process: Bun.Subprocess<"ignore", "inherit", "inherit">;
};

const parseEnabled = (name: string): boolean => {
  const value = process.env[name] ?? "false";
  if (value !== "true" && value !== "false") throw new Error(`${name} must be true or false`);
  return value === "true";
};

if (process.env.ASTRA_ENV !== "local" && process.env.ASTRA_ENV !== "test") {
  throw new Error("control_plane_bundle_is_local_or_test_only");
}

const bundleEnvironment = resolveLocalProviderCredentialEnvironment(process.env);
// The host-run bundle reaches the Compose Redis cluster through mapped ports.
// Redis advertises container IPs, so provide the client with a runtime map to
// the corresponding loopback ports. Container deployments do not need this.
if ((bundleEnvironment.ASTRA_ENV ?? "local") !== "production" && bundleEnvironment.REDIS_URL) {
  const redisHost = new URL(bundleEnvironment.REDIS_URL).hostname;
  if (["127.0.0.1", "localhost", "::1"].includes(redisHost) && !bundleEnvironment.REDIS_NODE_ADDRESS_MAP) {
    const ports = [56379, 56381, 56382, 56383, 56384, 56385].map((fallback, index) =>
      Number(process.env[`ASTRA_LOCAL_REDIS_NODE_${index + 1}_PORT`] ?? (index === 0 ? process.env.ASTRA_LOCAL_REDIS_PORT : fallback)),
    );
    const mapping: Record<string, { host: string; port: number }> = {};
    for (let index = 0; index < ports.length; index += 1) {
      const service = `redis-node-${index + 1}`;
      const lookup = Bun.spawnSync([
        "docker",
        "compose",
        "--env-file",
        ".env.local",
        "-p",
        "astra-local",
        "-f",
        "deploy/compose/docker-compose.yml",
        "ps",
        "-q",
        service,
      ]);
      if (lookup.exitCode !== 0) continue;
      const containerId = new TextDecoder().decode(lookup.stdout).trim();
      if (!containerId) continue;
      const inspect = Bun.spawnSync(["docker", "inspect", "-f", "{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}", containerId]);
      if (inspect.exitCode !== 0) continue;
      const address = new TextDecoder().decode(inspect.stdout).trim();
      if (address) mapping[`${address}:6379`] = { host: "127.0.0.1", port: ports[index] };
    }
    if (Object.keys(mapping).length > 0) {
      bundleEnvironment.REDIS_NODE_ADDRESS_MAP = JSON.stringify(mapping);
      bundleEnvironment.REDIS_MODE = "cluster";
    }
  }
}
const providerCredentialEncryptionKey = bundleEnvironment.PROVIDER_CREDENTIAL_ENCRYPTION_KEY;
console.log(
  JSON.stringify({
    component: "local-control-plane-bundle",
    event: "bundle_secret_preflight",
    provider_credential_key_present: Boolean(process.env.PROVIDER_CREDENTIAL_ENCRYPTION_KEY),
    local_provider_credential_key_present: Boolean(process.env.ASTRA_LOCAL_PROVIDER_CREDENTIAL_ENCRYPTION_KEY),
    resolved_source: process.env.PROVIDER_CREDENTIAL_ENCRYPTION_KEY
      ? "provider_credential_encryption_key"
      : process.env.ASTRA_LOCAL_PROVIDER_CREDENTIAL_ENCRYPTION_KEY
        ? "local_alias"
        : "missing",
    minimum_length_valid: Boolean(providerCredentialEncryptionKey && providerCredentialEncryptionKey.length >= 32),
  }),
);
if (!providerCredentialEncryptionKey || providerCredentialEncryptionKey.length < 32) {
  throw new Error(
    "PROVIDER_CREDENTIAL_ENCRYPTION_KEY must contain at least 32 characters; local/test bundles may provide ASTRA_LOCAL_PROVIDER_CREDENTIAL_ENCRYPTION_KEY instead",
  );
}

const runOnce = async (name: string, command: string[]): Promise<void> => {
  const child = Bun.spawn(command, {
    env: bundleEnvironment,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(`${name}_failed:${exitCode}`);
};

if (parseEnabled("ASTRA_BUNDLE_RUN_MIGRATIONS")) {
  await runOnce("database_migration", ["bun", "run", "packages/database/src/migrate.ts"]);
}
if (parseEnabled("ASTRA_BUNDLE_BOOTSTRAP_IDENTITY")) {
  await runOnce("identity_bootstrap", ["bun", "run", "scripts/bootstrap-local-identity.ts"]);
}
if (parseEnabled("ASTRA_BUNDLE_BOOTSTRAP_WORKER")) {
  await runOnce("worker_bootstrap", ["bun", "run", "scripts/bootstrap-local-worker.ts"]);
}

const commands: ReadonlyArray<readonly [name: string, command: string[]]> = [
  ["control-plane-edge", ["bun", "run", "scripts/control-plane-edge.ts"]],
  ["public-api", ["bun", "run", "apps/api/src/public.ts"]],
  ["admin-api", ["bun", "run", "apps/api/src/admin.ts"]],
  ["worker-control-api", ["bun", "run", "apps/api/src/worker-control.ts"]],
  ["scheduler", ["bun", "run", "apps/scheduler/src/main.ts"]],
  ["provider-controller", ["bun", "run", "apps/provider-controller/src/main.ts"]],
  ["event-relay", ["bun", "run", "apps/event-relay/src/main.ts"]],
  ["file-sweeper", ["bun", "run", "apps/api/src/file-sweeper.ts"]],
  ["worker-dispatcher", ["bun", "run", "apps/worker-dispatcher/src/main.ts"]],
];

const children: ManagedProcess[] = commands.map(([name, command]) => ({
  name,
  process: Bun.spawn(command, {
    env: bundleEnvironment,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  }),
}));

let stopping = false;
const stop = async (signal: NodeJS.Signals): Promise<void> => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.process.kill(signal);
  await Promise.allSettled(children.map((child) => child.process.exited));
};

process.on("SIGINT", () => void stop("SIGINT"));
process.on("SIGTERM", () => void stop("SIGTERM"));

const firstExit = await Promise.race(
  children.map(async (child) => ({ name: child.name, exitCode: await child.process.exited })),
);
if (!stopping) {
  console.error(
    JSON.stringify({
      component: "local-control-plane-bundle",
      event: "child_exited",
      service: firstExit.name,
      exit_code: firstExit.exitCode,
    }),
  );
  await stop("SIGTERM");
  process.exit(firstExit.exitCode === 0 ? 1 : firstExit.exitCode);
}
