import type { InstanceState, ResolvedConfig } from "./types";
import { writeLockfile } from "./lockfile";
import { logger } from "../utils/logger";
import type { ProjectOperation } from "./lease_store";
import { parseConfig } from "./config";
import { applyProfile } from "./profile";
import { appendToRunnerFile, ENV_FILE_MARK } from "./generated_file";

const toEnvLine = (key: string, value: string | number): string =>
  `${key}=${String(value)}`;

const renderGithubEnv = (env: Record<string, string>): string => {
  const lines = Object.entries(env)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => toEnvLine(key, value));
  if (lines.length === 0) {
    return "";
  }
  return `${lines.join("\n")}\n`;
};

export const buildEnvVars = (state: InstanceState, urls: Record<string, string>): Record<string, string> => {
  const env: Record<string, string> = {
    WORKSPACE_NAME: state.identity.name,
    COMPOSE_PROJECT_NAME: state.identity.composeName,
    DOCKER_NETWORK: state.identity.dockerNetwork,
    VOLUME_PREFIX: state.identity.volumePrefix,
    CONTAINER_PREFIX: state.identity.containerPrefix,
  };

  if (state.profile) {
    env.SILO_PROFILE = state.profile;
  }

  Object.entries(state.identity.hosts).forEach(([key, value]) => {
    env[key] = value;
  });

  Object.entries(state.ports).forEach(([key, value]) => {
    env[key] = String(value);
  });

  if (state.identity.k3dClusterName) {
    env.K3D_CLUSTER_NAME = state.identity.k3dClusterName;
  }
  if (state.identity.k3dRegistryName) {
    env.K3D_REGISTRY_NAME = state.identity.k3dRegistryName;
  }
  if (state.identity.kubeconfigPath) {
    env.KUBECONFIG = state.identity.kubeconfigPath;
  }

  Object.entries(urls).forEach(([key, value]) => {
    env[key] = value;
  });

  return env;
};

export const buildSiloProcessEnv = (params: {
  state: InstanceState;
  envFilePath: string;
  projectId: string;
  generation: number;
}): Record<string, string> => ({
  SILO_ACTIVE: "1",
  SILO_WORKSPACE: params.state.identity.name,
  SILO_ENV_FILE: params.envFilePath,
  SILO_PROJECT_ID: params.projectId,
  SILO_GENERATION: String(params.generation),
});

const renderEnvFile = (params: {
  state: InstanceState;
  config: ResolvedConfig;
  urls: Record<string, string>;
  hostOrder: string[];
  portOrder: string[];
  urlOrder: string[];
  projectId: string;
  generation: number;
}): string => {
  const { state, config, urls, hostOrder, portOrder, urlOrder } = params;
  const generatedAt = state.createdAt;
  const lines: string[] = [];

  lines.push(ENV_FILE_MARK);
  lines.push(`# Instance: ${state.name}`);
  lines.push(`# Generated: ${generatedAt}`);
  lines.push(`# Project: ${params.projectId}; generation: ${params.generation}`);
  lines.push("");

  lines.push("# === Instance Identity ===");
  lines.push(toEnvLine("WORKSPACE_NAME", state.identity.name));
  lines.push(toEnvLine("SILO_PROJECT_ID", params.projectId));
  lines.push(toEnvLine("SILO_GENERATION", params.generation));
  lines.push(toEnvLine("COMPOSE_PROJECT_NAME", state.identity.composeName));
  lines.push(toEnvLine("DOCKER_NETWORK", state.identity.dockerNetwork));
  lines.push(toEnvLine("VOLUME_PREFIX", state.identity.volumePrefix));
  lines.push(toEnvLine("CONTAINER_PREFIX", state.identity.containerPrefix));
  if (state.profile) {
    lines.push(toEnvLine("SILO_PROFILE", state.profile));
  }
  lines.push("");

  lines.push("# === Hosts (browser isolation) ===");
  hostOrder.forEach((key) => {
    const value = state.identity.hosts[key];
    if (value !== undefined) {
      lines.push(toEnvLine(key, value));
    }
  });
  lines.push("");

  lines.push("# === Allocated Ports ===");
  portOrder.forEach((key) => {
    const value = state.ports[key];
    if (value !== undefined) {
      lines.push(toEnvLine(key, value));
    }
  });
  lines.push("");

  if (config.k3d?.enabled) {
    lines.push("# === k3d (if enabled) ===");
    if (state.identity.k3dClusterName) {
      lines.push(toEnvLine("K3D_CLUSTER_NAME", state.identity.k3dClusterName));
    }
    if (state.identity.k3dRegistryName) {
      lines.push(toEnvLine("K3D_REGISTRY_NAME", state.identity.k3dRegistryName));
    }
    if (state.identity.kubeconfigPath) {
      lines.push(toEnvLine("KUBECONFIG", state.identity.kubeconfigPath));
    }
    lines.push("");
  }

  if (urlOrder.length > 0) {
    lines.push("# === Derived URLs ===");
    urlOrder.forEach((key) => {
      const value = urls[key];
      if (value !== undefined) {
        lines.push(toEnvLine(key, value));
      }
    });
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
};

/** Rewrites the env file and lockfile from the current allocation without reporting. */
export const refreshEnvAndLockfile = (owner: ProjectOperation): { envPath: string; changed: boolean } => {
  const current = owner.current();
  if (!current) throw new Error("Cannot export an unallocated project");
  const { state, urls, hostOrder, portOrder, urlOrder, configSource, configPath } = current.allocation;
  const base = parseConfig(configSource, configPath);
  const config = state.profile ? applyProfile(base, state.profile) : base;
  const envFile = owner.file("env");
  const envContent = renderEnvFile({
    state,
    config,
    urls,
    hostOrder,
    portOrder,
    urlOrder,
    projectId: owner.projectId,
    generation: owner.generation,
  });

  // Before this project has a cluster, a kubeconfig here came with a copied folder and opens the original's cluster.
  if (state.identity.kubeconfigPath && !state.k3dClusterCreated) owner.file("kubeconfig").remove();
  const envChanged = envFile.publish(envContent);
  const lockChanged = writeLockfile(owner);
  return { envPath: envFile.path, changed: envChanged || lockChanged };
};

/** Writes the env file and lockfile and reports them; a command reports its exports once and refreshes after that. */
export const writeEnvAndLockfile = (owner: ProjectOperation): { envPath: string; changed: boolean } => {
  const written = refreshEnvAndLockfile(owner);
  logger.info(`Generated env file at ${written.envPath}`);
  logger.info("Wrote lockfile");
  return written;
};

export const appendGithubEnv = (owner: ProjectOperation, githubEnvPath: string): void => {
  const current = owner.current();
  if (!current) throw new Error("Cannot export an unallocated project");
  const { state, urls } = current.allocation;
  const content = renderGithubEnv({ ...buildEnvVars(state, urls), SILO_PROJECT_ID: owner.projectId, SILO_GENERATION: String(owner.generation) });
  if (content.length === 0) {
    return;
  }
  appendToRunnerFile(githubEnvPath, content);
  logger.info(`Exported env vars to ${githubEnvPath}`);
};
