import { START_LISTENER_CHECK_TIMEOUT_MS } from "../core/constants";
import { checkPortFree } from "../core/ports";
import { createNativeListenerProbe } from "../core/socket_listeners";
import { operationSignal } from "../utils/interrupt";
import { logger } from "../utils/logger";
import type { InspectedObject } from "./docker";

export type PortCheck = { complete: boolean; listeners: { name: string; port: number }[] };

type PortHolder = Pick<InspectedObject, "running" | "hostNetwork" | "publishedPorts">;

/** Docker lists no ports for a container on the host's network, so such a container may hold any of them. */
const mayHold = (container: PortHolder, port: number): boolean =>
  container.running && (container.hostNetwork || container.publishedPorts.includes(port));

/**
 * Warns about each port that something other than the project's containers
 * listens on. A check that fails or takes too long is reported, never thrown.
 */
export const checkPortListeners = async (ports: Record<string, number>, owned: PortHolder[],
  listenerAbsent = createNativeListenerProbe(START_LISTENER_CHECK_TIMEOUT_MS)): Promise<PortCheck> => {
  const listeners: PortCheck["listeners"] = [];
  try {
    for (const [name, port] of Object.entries(ports)) {
      if (owned.some(container => mayHold(container, port))) continue;
      if (await checkPortFree(port) || await listenerAbsent(port)) continue;
      listeners.push({ name, port });
      logger.warn(`Something already listens on ${name} (${port}). If that is not intended, clients may reach it instead of this project. To see it: lsof -nP -iTCP:${port} -sTCP:LISTEN; lsof -nP -iUDP:${port}`);
    }
    return { complete: true, listeners };
  } catch (error) {
    operationSignal()?.throwIfAborted();
    logger.warn(`Could not check every port for other listeners: ${error instanceof Error ? error.message : String(error)}`);
    return { complete: false, listeners };
  }
};
