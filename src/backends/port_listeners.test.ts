import { afterEach, describe, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { checkPortListeners } from "./port_listeners";
import { checkPortFree } from "../core/ports";
import { createListenerProbe } from "../core/socket_listeners";
import { OperationInterrupts } from "../utils/interrupt";

const releases: (() => void)[] = [];
afterEach(() => { for (const release of releases.splice(0)) release(); });

const freePort = async (): Promise<number> => {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = 20_000 + Math.floor(Math.random() * 9000);
    if (await checkPortFree(port)) return port;
  }
  throw new Error("No free port for the test");
};
const listen = async (hostname: string): Promise<number> => {
  const port = await freePort();
  const server = Bun.listen({ hostname, port, socket: { data() {} } });
  releases.push(() => server.stop(true));
  return port;
};
const hangingListing = (timeoutMs: number) => createListenerProbe({ platform: "darwin", listSockets: () => new Promise(() => {}) }, timeoutMs);

describe("checkPortListeners", () => {
  for (const hostname of ["127.0.0.1", "0.0.0.0", "::1"]) test(`reports a program listening on ${hostname}, and only its port`, async () => {
    const port = await listen(hostname);
    expect(await checkPortListeners({ FREE_PORT: await freePort(), APP_PORT: port }, [])).toEqual({ complete: true, listeners: [{ name: "APP_PORT", port }] });
  });

  test("reports a UDP socket that accepts from anyone", async () => {
    const port = await freePort();
    const socket = createSocket("udp4");
    releases.push(() => socket.close());
    await new Promise<void>(resolve => socket.bind(port, "127.0.0.1", resolve));
    expect((await checkPortListeners({ APP_PORT: port }, [])).listeners).toEqual([{ name: "APP_PORT", port }]);
  });

  test("a running container explains the port it publishes, but no other", async () => {
    const published = await listen("127.0.0.1"), other = await listen("127.0.0.1");
    expect(await checkPortListeners({ WEB_PORT: published, APP_PORT: other }, [{ running: true, hostNetwork: false, publishedPorts: [published] }]))
      .toEqual({ complete: true, listeners: [{ name: "APP_PORT", port: other }] });
  });

  test("a running container on the host's network may hold any port", async () => {
    const port = await listen("127.0.0.1");
    expect(await checkPortListeners({ APP_PORT: port }, [{ running: true, hostNetwork: true, publishedPorts: [] }])).toEqual({ complete: true, listeners: [] });
  });

  test("a stopped container explains nothing", async () => {
    const port = await listen("127.0.0.1");
    expect((await checkPortListeners({ APP_PORT: port }, [{ running: false, hostNetwork: true, publishedPorts: [port] }])).listeners).toEqual([{ name: "APP_PORT", port }]);
  });

  test("a listing that hangs or fails leaves the check incomplete without throwing", async () => {
    const ports = { APP_PORT: await listen("127.0.0.1") };
    expect(await checkPortListeners(ports, [], hangingListing(25))).toEqual({ complete: false, listeners: [] });
    const failing = createListenerProbe({ platform: "darwin", listSockets: async () => ({ exitCode: 1, stdout: "", stderr: "" }) });
    expect(await checkPortListeners(ports, [], failing)).toEqual({ complete: false, listeners: [] });
  });

  test("an interrupt during the check still interrupts the command", async () => {
    const port = await listen("127.0.0.1");
    const interrupts = new OperationInterrupts("up", ["SIGINT"]);
    releases.push(() => interrupts.close());
    const check = interrupts.run(() => checkPortListeners({ APP_PORT: port }, [], hangingListing(10_000)));
    process.emit("SIGINT");
    await expect(check).rejects.toMatchObject({ code: "INTERRUPTED" });
  });
});
