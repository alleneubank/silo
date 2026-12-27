import { afterEach, describe, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { checkPortListeners } from "./port_listeners";
import { checkPortFree } from "../core/ports";
import { OperationInterrupts, operationSignal } from "../utils/interrupt";

const releases: (() => void)[] = [];
afterEach(() => { for (const release of releases.splice(0)) release(); });

const freePort = async (): Promise<number> => {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = 20_000 + Math.floor(Math.random() * 9000);
    if (await checkPortFree(port)) return port;
  }
  throw new Error("No free port for the test");
};
const listen = async (hostname = "127.0.0.1"): Promise<number> => {
  const port = await freePort();
  const server = Bun.listen({ hostname, port, socket: { data() {} } });
  releases.push(() => server.stop(true));
  return port;
};
const publishing = (port: number, running = true) => ({ running, hostNetwork: false, publishedPorts: [port] });
const unchanged = async <T>(container: T): Promise<T> => container;
const untilAborted = (signal: AbortSignal) => new Promise<never>((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });
// The machine's own address on its network: a bind test on wildcard and loopback addresses misses a listener there.
const networkAddress = Object.values(networkInterfaces()).flat().find(address => address?.family === "IPv4" && !address.internal)?.address;

describe("checkPortListeners", () => {
  for (const hostname of ["127.0.0.1", "0.0.0.0", "::1", ...(networkAddress ? [networkAddress] : [])]) test(`reports a program listening on ${hostname === networkAddress ? "a network address" : hostname}, and only its port`, async () => {
    const port = await listen(hostname);
    expect(await checkPortListeners({ FREE_PORT: await freePort(), APP_PORT: port }, [], unchanged)).toEqual({ complete: true, listeners: [{ name: "APP_PORT", port }], unchecked: [] });
  });

  test("reports a UDP socket that accepts from anyone, not a connected one", async () => {
    const port = await freePort();
    const [socket, client] = [createSocket("udp4"), createSocket("udp4")];
    releases.push(() => socket.close(), () => client.close());
    await new Promise<void>(resolve => socket.bind(port, "127.0.0.1", resolve));
    const clientPort = await freePort();
    await new Promise<void>(resolve => client.bind(clientPort, "127.0.0.1", () => client.connect(port, "127.0.0.1", resolve)));
    expect((await checkPortListeners({ APP_PORT: port, CLIENT_PORT: clientPort }, [], unchanged)).listeners).toEqual([{ name: "APP_PORT", port }]);
  });

  test("a port that a running container publishes is unchecked, but no other", async () => {
    const published = await listen(), other = await listen();
    const owned = [publishing(published)];
    expect(await checkPortListeners({ WEB_PORT: published, APP_PORT: other }, owned, unchanged)).toEqual({ complete: true, listeners: [{ name: "APP_PORT", port: other }], unchecked: [{ name: "WEB_PORT", port: published }] });
  });

  test("beside a running container on the host's network every port is unchecked, busy or not", async () => {
    const port = await listen(), free = await freePort();
    expect(await checkPortListeners({ APP_PORT: port, FREE_PORT: free }, [{ running: true, hostNetwork: true, publishedPorts: [] }], unchanged))
      .toEqual({ complete: true, listeners: [], unchecked: [{ name: "APP_PORT", port }, { name: "FREE_PORT", port: free }] });
  });

  test("the port of a container that restarted since its first inspection is unchecked", async () => {
    const port = await listen();
    expect(await checkPortListeners({ APP_PORT: port }, [publishing(port, false)], async () => publishing(port))).toEqual({ complete: true, listeners: [], unchecked: [{ name: "APP_PORT", port }] });
  });

  test("a stopped container leaves its port checked", async () => {
    const port = await listen(), owned = [publishing(port, false)];
    expect(await checkPortListeners({ APP_PORT: port }, owned, unchanged)).toEqual({ complete: true, listeners: [{ name: "APP_PORT", port }], unchecked: [] });
  });

  test("the port of a container that stops during the check is unchecked", async () => {
    const web = await listen(), port = await listen();
    expect(await checkPortListeners({ WEB_PORT: web, APP_PORT: port }, [publishing(web)], async () => publishing(web, false)))
      .toEqual({ complete: true, listeners: [{ name: "APP_PORT", port }], unchecked: [{ name: "WEB_PORT", port: web }] });
  });

  test("many busy ports take one listing", async () => {
    const ports = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`P${index}_PORT`, 30_000 + index]));
    let listings = 0;
    const check = await checkPortListeners(ports, [], unchanged, async () => { listings++; return new Set(Object.values(ports)); });
    expect({ listings, complete: check.complete, listeners: check.listeners.length }).toEqual({ listings: 1, complete: true, listeners: 60 });
  });

  test("a listing and a second inspection share one time limit", async () => {
    const port = await freePort();
    const slowly = async <T>(value: T, signal: AbortSignal) => Promise.race([Bun.sleep(150).then(() => value), untilAborted(signal)]);
    const check = (timeoutMs: number) => checkPortListeners({ APP_PORT: port }, [publishing(port, false)], (container, signal) => slowly(container, signal), signal => slowly(new Set([port]), signal), timeoutMs);
    expect(await check(10_000)).toEqual({ complete: true, listeners: [{ name: "APP_PORT", port }], unchecked: [] });
    expect(await check(200)).toEqual({ complete: false, listeners: [], unchecked: [] });
  });

  test("containers are inspected again one at a time, up to the first failure", async () => {
    const port = await freePort(), started: number[] = [];
    let running = 0, together = 0;
    const inspect = (failing: number) => async (container: ReturnType<typeof publishing>) => {
      started.push(container.publishedPorts[0]!);
      together = Math.max(together, ++running);
      await Bun.sleep(5);
      running--;
      if (container.publishedPorts[0] === failing) throw new Error("inspection failed");
      return container;
    };
    const owned = [1, 2, 3].map(other => publishing(other));
    expect(await checkPortListeners({ APP_PORT: port }, owned, inspect(0), async () => new Set([port]))).toEqual({ complete: true, listeners: [{ name: "APP_PORT", port }], unchecked: [] });
    expect(await checkPortListeners({ APP_PORT: port }, owned, inspect(2), async () => new Set([port]))).toEqual({ complete: false, listeners: [], unchecked: [] });
    expect({ started, together, running }).toEqual({ started: [1, 2, 3, 1, 2], together: 1, running: 0 });
  });

  test("a failing listing leaves the check incomplete without throwing", async () => {
    expect(await checkPortListeners({ APP_PORT: 30_000 }, [], unchanged, async () => { throw new Error("listing failed"); })).toEqual({ complete: false, listeners: [], unchecked: [] });
  });

  test("an interrupt during the listing still interrupts the command", async () => {
    const interrupts = new OperationInterrupts("up", ["SIGINT"]);
    releases.push(() => interrupts.close());
    const listing = Promise.withResolvers<void>();
    const check = interrupts.run(() => checkPortListeners({ APP_PORT: 30_000 }, [], unchanged, signal => { listing.resolve(); return untilAborted(operationSignal(signal)!); }));
    await listing.promise;
    process.emit("SIGINT");
    await expect(check).rejects.toMatchObject({ code: "INTERRUPTED" });
  });
});
