import { readListeningPorts } from "../core/socket_listeners";
import { operationSignal } from "../utils/interrupt";
import { logger } from "../utils/logger";
import type { InspectedObject } from "./docker";

type NamedPort = { name: string; port: number };
/** `unchecked`: ports that a running container of the project may hold, where another program would go unnoticed. */
export type PortCheck = { complete: boolean; listeners: NamedPort[]; unchecked: NamedPort[] };
type PortHolder = Pick<InspectedObject, "running" | "hostNetwork" | "publishedPorts">;

/** Docker lists no ports for a container on the host's network, so such a container may hold any of them. */
const mayHold = (port: number) => ({ running, hostNetwork, publishedPorts }: PortHolder): boolean =>
  running && (hostNetwork || publishedPorts.includes(port));

/** Warns about listeners that the project's containers do not explain. A check that fails or takes too long is reported, never thrown. */
export const checkPortListeners = async <Container extends PortHolder>(ports: Record<string, number>, owned: Container[], inspectAgain: (container: Container, signal: AbortSignal) => Promise<PortHolder>,
  readPorts = readListeningPorts, timeoutMs = 2000): Promise<PortCheck> => {
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const listening = await readPorts(signal);
    const named = Object.entries(ports).map(([name, port]) => ({ name, port }));
    const found = named.filter(({ port }) => listening.has(port) && !owned.some(mayHold(port)));
    // A container of the project may have restarted since its first inspection. One at a time, so a failure leaves no inspection running.
    const current: PortHolder[] = [];
    if (found.length > 0) for (const container of owned) current.push(await inspectAgain(container, signal));
    const unchecked = named.filter(({ port }) => [...owned, ...current].some(mayHold(port)));
    const listeners = found.filter(entry => !unchecked.includes(entry));
    for (const { name, port } of listeners) logger.warn(`Another program may already be using ${name} (${port}). Requests can go to it instead of this project, which is fine if that is intended. See silo doc troubleshooting for what to do. To find it: lsof -nP -iTCP:${port} -sTCP:LISTEN; lsof -nP -iUDP:${port} | grep -v -e '->'`);
    return { complete: true, listeners, unchecked };
  } catch (error) {
    operationSignal()?.throwIfAborted();
    logger.warn(`Could not check this project's ports for other listeners: ${error instanceof Error ? error.message : String(error)}`);
    return { complete: false, listeners: [], unchecked: [] };
  }
};
