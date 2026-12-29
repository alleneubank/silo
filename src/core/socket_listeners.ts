import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { SOCKET_TABLE_TIMEOUT_MS } from "./constants";
import { runCommand, type CommandResult } from "../utils/exec";
import { SiloError } from "../utils/errors";
import { withTimeout } from "../utils/timeout";
import { operationSignal } from "../utils/interrupt";

const OBSERVATION_BYTES_MAX = 1024 * 1024;
// A kernel socket row is under 200 bytes. Tables are streamed, so only one
// unterminated row is ever buffered; a busy host's table size is unbounded.
const ROW_BYTES_MAX = 4096;
const IPV6_SYSCTL = "/proc/sys/net/ipv6";
const TABLES = ["tcp", "udp", "tcp6", "udp6"] as const;
type Table = (typeof TABLES)[number];

type Observation =
  | { platform: "linux"; readTable: (path: string, signal: AbortSignal) => AsyncIterable<string>; exists: (path: string, signal: AbortSignal) => Promise<boolean> }
  | { platform: "darwin"; listSockets: (signal: AbortSignal) => Promise<CommandResult> }
  | { platform: "unsupported" };

const refuse = (context: string): never => {
  throw new SiloError(`Cannot prove listener absence: ${context}`, "SOCKET_OBSERVATION_FAILED");
};
const missing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

// Validate the whole observation, through its final newline, before using any
// row as evidence of absence.
const linuxTablePorts = async (table: Table, chunks: AsyncIterable<string>): Promise<Set<number>> => {
  const endpoint = table.endsWith("6") ? /^[0-9A-F]{32}:[0-9A-F]{4}$/ : /^[0-9A-F]{8}:[0-9A-F]{4}$/;
  const validState = table.startsWith("tcp") ? /^(0[1-9A-D])$/ : /^(01|07)$/;
  const acceptingState = table.startsWith("tcp") ? "0A" : "07";
  let headerSeen = false;
  const accepts = new Set<number>();
  const consume = (line: string): void => {
    if (!headerSeen) {
      headerSeen = true;
      const columns = line.trim().split(/\s+/);
      if (columns[0] !== "sl" || columns[1] !== "local_address" ||
          !["rem_address", "remote_address"].includes(columns[2] ?? "") || columns[3] !== "st") refuse(`${table}: unexpected header`);
      return;
    }
    if (!line.trim()) return;
    const fields = line.trim().split(/\s+/);
    const [slot = "", local = "", remote = "", state = "", queues = "", timer = "", retransmits = "", uid = "", timeout = "", inode = ""] = fields;
    if (fields.length < 10 || !/^\d+:$/.test(slot) || !endpoint.test(local) || !endpoint.test(remote) ||
        !validState.test(state) || !/^[0-9A-F]{8}:[0-9A-F]{8}$/.test(queues) ||
        !/^[0-9A-F]{2}:[0-9A-F]{8}$/.test(timer) || !/^[0-9A-F]{8}$/.test(retransmits) ||
        ![uid, timeout, inode].every(value => /^\d+$/.test(value))) refuse(`${table}: malformed socket row`);
    if (state === acceptingState) accepts.add(Number.parseInt(local.slice(-4), 16));
  };
  let pending = "";
  for await (const chunk of chunks) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > ROW_BYTES_MAX) refuse(`${table}: oversized row`);
    for (const line of lines) consume(line);
  }
  if (!headerSeen || pending !== "") refuse(`${table}: incomplete table`);
  return accepts;
};

const linuxPorts = async (source: Extract<Observation, { platform: "linux" }>, signal: AbortSignal): Promise<Set<number>> => {
  const observations = await Promise.all(TABLES.map(async table => {
    try { return { table, accepts: await linuxTablePorts(table, source.readTable(`/proc/net/${table}`, signal)) }; }
    catch (error) {
      if (table.endsWith("6") && missing(error)) return { table, accepts: null };
      throw error;
    }
  }));
  const missingIPv6 = observations.filter(({ accepts }) => accepts === null);
  // Per-interface disable flags can differ from conf/all. Only absence of the
  // kernel's IPv6 sysctl subtree independently explains missing IPv6 tables.
  if (missingIPv6.length > 0 && (missingIPv6.length !== 2 || await source.exists(IPV6_SYSCTL, signal))) {
    refuse("missing IPv6 socket table without proof that IPv6 is unavailable");
  }
  return new Set(observations.flatMap(({ accepts }) => [...accepts ?? []]));
};

const TCP_STATES = new Set(["CLOSED", "LISTEN", "SYN_SENT", "SYN_RCVD", "ESTABLISHED", "CLOSE_WAIT", "FIN_WAIT_1", "CLOSING", "LAST_ACK", "FIN_WAIT_2", "TIME_WAIT"]);

const endpointPort = (endpoint: string): number => {
  const separator = endpoint.lastIndexOf(":");
  const address = endpoint.slice(0, separator);
  const value = endpoint.slice(separator + 1);
  const ip = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  // lsof represents unbound sockets as *:*. They accept no declared port.
  if (separator < 0 || (address !== "*" && isIP(ip) === 0) || !/^(\d{1,5}|\*)$/.test(value)) refuse("lsof: malformed endpoint");
  if (value === "*") return 0;
  const port = Number(value);
  if (port > 65535) refuse("lsof: port out of range");
  return port;
};

const lsofPort = (line: string): number | null => {
  const fields = line.split("\0");
  // The descriptor is a number, or a name such as `fp.` for a socket held by a macOS fileport.
  if (fields.pop() !== "" || !/^f\S+$/.test(fields.shift() ?? "")) refuse("lsof: malformed file record");
  const values = new Map<string, string>();
  for (const field of fields) {
    const tag = field[0] ?? "";
    if (!["P", "n", "T"].includes(tag) || values.has(tag)) refuse("lsof: unexpected or duplicate field");
    values.set(tag, field.slice(1));
  }
  const protocol = values.get("P");
  if (protocol !== "TCP" && protocol !== "UDP") refuse("lsof: missing socket protocol");
  const endpoints = (values.get("n") ?? "").split("->");
  if (endpoints.length > 2) refuse("lsof: malformed socket name");
  const localPort = endpointPort(endpoints[0] ?? "");
  if (endpoints[1] !== undefined) endpointPort(endpoints[1]);
  if (protocol === "UDP") {
    if (values.has("T")) refuse("lsof: unexpected UDP state");
    return endpoints.length === 1 ? localPort : null;
  }
  const state = values.get("T") ?? "";
  if (!state.startsWith("ST=") || !TCP_STATES.has(state.slice(3))) refuse("lsof: missing or unknown TCP state");
  return state === "ST=LISTEN" ? localPort : null;
};

const darwinPorts = async (source: Extract<Observation, { platform: "darwin" }>, signal: AbortSignal): Promise<Set<number>> => {
  const { exitCode, stdout, stderr } = await source.listSockets(signal);
  if (exitCode !== 0 || stderr !== "" || !stdout.endsWith("\0\n") || stdout.length > OBSERVATION_BYTES_MAX) refuse("lsof: failed or incomplete listing");
  let files = 0;
  let processSeen = false;
  const accepts = new Set<number>();
  for (const line of stdout.slice(0, -1).split("\n")) {
    if (line.endsWith("\0") && /^p[1-9]\d*$/.test(line.slice(0, -1))) {
      if (processSeen && files === 0) refuse("lsof: incomplete process record");
      processSeen = true;
      files = 0;
    } else {
      if (!processSeen) refuse("lsof: missing process record");
      const port = lsofPort(line);
      if (port !== null) accepts.add(port);
      files++;
    }
  }
  if (!processSeen || files === 0) refuse("lsof: no complete socket records");
  return accepts;
};

/** Every port with a TCP listener or a peerless UDP socket, from one complete listing. */
const observePorts = async (source: Observation, signal: AbortSignal): Promise<Set<number>> => {
  if (source.platform === "linux") return await linuxPorts(source, signal);
  if (source.platform === "darwin") return await darwinPorts(source, signal);
  return refuse("listener observation is supported only on Linux and macOS");
};

/** A failed observation rejects; callers retain ownership on rejection. */
export const createListenerProbe = (source: Observation, timeoutMs = SOCKET_TABLE_TIMEOUT_MS) => (port: number): Promise<boolean> => {
  const cancellation = new AbortController();
  const observe = async () => !(await observePorts(source, cancellation.signal)).has(port);
  return withTimeout({ result: observe(), cancel: () => cancellation.abort() }, timeoutMs, `socket observation for port ${port}`, operationSignal());
};

const nativeObservation = (): Observation => {
  switch (process.platform) {
    case "linux": return {
      platform: "linux",
      readTable: (file, signal) => createReadStream(file, { encoding: "utf8", signal }),
      exists: async file => {
        try { await stat(file); return true; }
        catch (error) { if (missing(error)) return false; throw error; }
      },
    };
    case "darwin": return {
      platform: "darwin",
      // NUL fields and numeric endpoints avoid column widths, names and locale.
      listSockets: signal => runCommand(["/usr/sbin/lsof", "-nP", "-iTCP", "-iUDP", "-F0pfPnT", "-Ts"], {
        signal, stdio: "pipe", timeoutMs: SOCKET_TABLE_TIMEOUT_MS, context: "native socket listing", env: { LC_ALL: "C" },
      }),
    };
    default: return { platform: "unsupported" };
  }
};

export const checkListenerAbsent = createListenerProbe(nativeObservation());
export const readListeningPorts = (signal: AbortSignal): Promise<Set<number>> => observePorts(nativeObservation(), signal);
