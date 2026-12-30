import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import type { ProjectOperation } from "./lease_store";
import { digest } from "./lease_store";
import { parseConfig } from "./config";
import { buildInstanceState } from "./instance";
import { allocatePorts, livePortSpace, type PortAllocationEvent } from "./ports";
import { logPortAllocations } from "../utils/logger";
import { generateName, sanitizeName } from "./name";
import { applyProfile, resolveAndApplyProfile } from "./profile";
import type { FileRole, FileTarget } from "./file_target";
import { resourceClaims } from "./resource_claims";
import { assertNothingThere, projectMarks } from "../backends/ownership";
import { captureEngine } from "../backends/docker";
import { validateK3dArgs } from "../backends/k3d";
import { SiloError } from "../utils/errors";
import type { Allocation, LifecyclePhase } from "./lease_types";
import type { Lockfile, PortConfigValue, ResolvedConfig } from "./types";

const MAX_NAME_ATTEMPTS = 32;
// Each attempt follows a lost port claim race; no more ports exist than this.
const MAX_PORT_ATTEMPTS = 65535;
const MAX_CONFIG_BYTES = 1024 * 1024;

export const storedConfig = (allocation: Allocation): ResolvedConfig => {
  const base = parseConfig(allocation.configSource, allocation.configPath);
  return allocation.state.profile ? applyProfile(base, allocation.state.profile) : base;
};

const fileTargets = (owner: ProjectOperation, config: ResolvedConfig, allocation: Allocation): { role: FileRole; target: FileTarget }[] => {
  const targets: { role: FileRole; target: FileTarget }[] = [
    { role: "env", target: owner.prepareTarget(owner.root, config.output, "env") },
    { role: "lock", target: owner.prepareTarget(owner.root, ".silo.lock", "lock") },
    { role: "config", target: owner.prepareTarget(owner.root, path.relative(owner.root, config.configPath), "config") },
  ];
  if (allocation.state.identity.kubeconfigPath) {
    const base = config.k3d?.kubeconfigPath === undefined ? os.homedir() : owner.root;
    const relative = config.k3d?.kubeconfigPath ?? path.relative(base, allocation.state.identity.kubeconfigPath);
    targets.push({ role: "kubeconfig", target: owner.prepareTarget(base, relative, "kubeconfig") });
  }
  return targets;
};

/**
 * Decides whether a request that differs from, or forces past, the current
 * generation may replace it. That takes --force and a project that owns nothing.
 */
export const replacementRefusal = (current: { name: string; phase: LifecyclePhase }, force: boolean): SiloError | null => {
  const occupation = current.phase === "running" ? "is running"
    : current.phase === "retained" ? "still holds resources from its last run"
    : current.phase === "cleanup-required" ? "needs cleanup"
    : null;
  if (occupation && force) {
    return new SiloError("ALREADY_RUNNING: --force works only after silo down has removed everything, with --delete-cluster if there is a cluster. Parallel stacks need separate folders and names.", "ALREADY_RUNNING");
  }
  if (occupation) {
    return new SiloError(`ALREADY_RUNNING: instance "${current.name}" ${occupation} and this request changes its name, profile or config. Run silo down first, with --delete-cluster if there is a cluster. Parallel stacks need separate folders and names.`, "ALREADY_RUNNING");
  }
  if (!force) return new SiloError("CONFIG_CHANGED: the name, profile or silo.toml changed. Use --force to apply it. To change the path of a generated file, run silo down --clean first.", "CONFIG_CHANGED");
  return null;
};

/** The only allocation path used by env, up and ci. Probes never confer authority. */
export const allocateProject = async (owner: ProjectOperation, nameArg: string | undefined, options: {
  config: string; force: boolean; profile: string | undefined;
}, validateConfig?: (config: ResolvedConfig) => void): Promise<Allocation> => {
  const configPath = path.join(owner.root, path.basename(path.resolve(options.config)));
  const bytes = readFileSync(configPath);
  if (bytes.byteLength > MAX_CONFIG_BYTES) throw new SiloError("silo.toml exceeds 1 MiB", "INVALID_CONFIG");
  const configSource = bytes.toString("utf8");
  const baseConfig = parseConfig(configSource, configPath);
  const current = owner.current();
  const snapshot: Lockfile | null = current ? {
    version: 2, projectId: owner.projectId, generation: owner.generation,
    generatedAt: current.allocation.state.createdAt, instance: current.allocation.state,
  } : null;
  const { config, profileName } = resolveAndApplyProfile({ baseConfig, profileFlag: options.profile, lockfile: snapshot, force: options.force });
  if (Object.keys(config.ports).length === 0) throw new SiloError("INVALID_CONFIG: ports must define at least one entry for env, up and ci", "INVALID_CONFIG");
  validateConfig?.(config);
  const name = nameArg ? sanitizeName(nameArg) : current?.allocation.state.name ?? generateName(owner.root);
  const fingerprint = digest(JSON.stringify({ configSource, name, profile: profileName ?? null, home: config.k3d?.enabled && config.k3d.kubeconfigPath === undefined ? os.homedir() : null }));
  const engine = await captureEngine(owner);
  if (current) {
    const recorded = current.allocation.engine;
    if (recorded?.id !== engine.id || recorded.endpoint !== engine.endpoint) {
      if (current.allocation.lifecycle.start) {
        throw new SiloError(`ENGINE_CHANGED: this project started in the Docker engine at ${recorded?.endpoint}, and this shell selects another one. Run silo down first. If that engine no longer exists, run silo down --clean --without-docker.`, "ENGINE_CHANGED");
      }
      owner.recordEngine(engine);
    }
    if (!options.force && fingerprint === current.allocation.fingerprint) return owner.current()!.allocation;
    const refusal = replacementRefusal({ name: current.allocation.state.name, phase: owner.phase() }, options.force);
    if (refusal) throw refusal;
  }
  const portsConfig: Record<string, PortConfigValue> = {
    ...config.ports,
    ...(config.k3d?.enabled && config.ports.K3D_API_PORT === undefined ? { K3D_API_PORT: "random" as const } : {}),
  };
  const generated = nameArg === undefined && current === null;
  let chosenName = name;
  const space = livePortSpace();
  for (let nameAttempt = 0; nameAttempt < MAX_NAME_ATTEMPTS; nameAttempt++) {
    for (let portAttempt = 0; portAttempt < MAX_PORT_ATTEMPTS; portAttempt++) {
      const events: PortAllocationEvent[] = [];
      const ports = await allocatePorts({ ports: portsConfig, order: Object.keys(portsConfig), lockfilePorts: undefined, force: options.force, space, excludedPorts: owner.excludedPorts(), onEvent: event => events.push(event) });
      const rendered = buildInstanceState({ config, name: chosenName, profile: profileName, ports });
      // Under the same Compose name, the volumes an earlier cleanup kept are still this project's data.
      const cleanup = current?.allocation.state.identity.composeName === rendered.state.identity.composeName ? current.allocation.lifecycle.cleanup : null;
      const allocation: Allocation = {
        ...rendered, configPath, configSource,
        fingerprint: chosenName === name ? fingerprint : digest(JSON.stringify({ configSource, name: chosenName, profile: profileName ?? null, home: config.k3d?.enabled && config.k3d.kubeconfigPath === undefined ? os.homedir() : null })),
        engine, lifecycle: { start: null, cleanup },
      };
      validateK3dArgs(allocation.k3dArgs, allocation.state.ports);
      const claims = resourceClaims(allocation.state, config);
      try {
        await assertNothingThere(projectMarks(owner.projectId, allocation), claims, { root: owner.root, signal: owner.signal, engine }, cleanup !== null);
        const targets = fileTargets(owner, config, allocation);
        owner.allocate(allocation, claims, targets);
        logPortAllocations(events);
        return allocation;
      } catch (error) {
        if (error instanceof SiloError && error.code === "PORT_CLAIM_CONFLICT") continue;
        if (generated && error instanceof SiloError && error.code === "NAME_CONFLICT") break;
        throw error;
      }
    }
    if (!generated) throw new SiloError("Port claim search exhausted", "PORTS_EXHAUSTED");
    chosenName = generateName(owner.root);
  }
  throw new SiloError("Generated name search exhausted; choose an explicit name", "NAME_CONFLICT");
};
