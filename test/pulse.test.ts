import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Pulse, type PulseConfig } from "../src/index";

const originalFetch = globalThis.fetch;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.DO_NOT_TRACK;
  delete process.env.FINGERPRINTIQ_OPTOUT;
  vi.restoreAllMocks();
});

describe("Pulse SDK", () => {
  it("should be disabled when DO_NOT_TRACK=1", async () => {
    process.env.DO_NOT_TRACK = "1";
    const pulse = new Pulse({ apiKey: "test", tool: "test-cli", version: "1.0.0" });
    await pulse.track("command:test");
    await pulse.shutdown();
  });

  it("should be disabled when FINGERPRINTIQ_OPTOUT=1", async () => {
    process.env.FINGERPRINTIQ_OPTOUT = "1";
    const pulse = new Pulse({ apiKey: "test", tool: "test-cli", version: "1.0.0" });
    await pulse.track("command:test");
    await pulse.shutdown();
  });

  it("should construct without errors", () => {
    const pulse = new Pulse({ apiKey: "test", tool: "my-cli", version: "2.0.0" });
    expect(pulse).toBeDefined();
  });

  it("should accept metadata with track calls", async () => {
    process.env.DO_NOT_TRACK = "1";
    const pulse = new Pulse({ apiKey: "test", tool: "my-cli", version: "2.0.0" });
    await pulse.track("command:deploy", { target: "production", durationMs: 3400 });
    await pulse.shutdown();
  });

  it("does not wait for identify before resolving track", async () => {
    const identify = deferred<Response>();

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/pulse/identify")) return identify.promise;
      if (url.endsWith("/v1/pulse/event")) return Promise.resolve(Response.json({ accepted: 1 }));
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const pulse = new Pulse({ apiKey: "test", tool: "my-cli", version: "2.0.0" });
    let trackResolved = false;
    const track = pulse.track("command:deploy").then(() => {
      trackResolved = true;
    });

    await Promise.resolve();
    expect(trackResolved).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    identify.resolve(Response.json({ machineId: "machine_123" }));
    await track;
    await pulse.shutdown();

    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it("waits for an in-flight batch flush during shutdown", async () => {
    let resolveEventFetch: (() => void) | null = null;
    let shutdownResolved = false;

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/pulse/identify")) {
        return Response.json({ machineId: "machine_123" });
      }

      if (url.endsWith("/v1/pulse/event")) {
        await new Promise<void>((resolve) => {
          resolveEventFetch = resolve;
        });
        return Response.json({ accepted: 1 });
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const pulse = new Pulse({
      apiKey: "test",
      tool: "my-cli",
      version: "2.0.0",
      maxBatchSize: 1,
    });

    await pulse.track("command:deploy");
    const shutdown = pulse.shutdown().then(() => {
      shutdownResolved = true;
    });

    await vi.waitFor(() => expect(resolveEventFetch).toBeTypeOf("function"));
    expect(shutdownResolved).toBe(false);

    resolveEventFetch?.();
    await shutdown;

    expect(shutdownResolved).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("when we do not know the machine", () => {
  /** Answers with `machines` in turn. Gives the calls, as machine IDs and commands. */
  function answer(...machines: Response[]) {
    const calls: unknown[] = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith("identify")) {
        calls.push("identify");
        await sleep(1);
        return machines.shift()!;
      }
      const { machineId, events } = JSON.parse(String(init!.body)) as { machineId: unknown; events: Array<{ command: string }> };
      calls.push([machineId, ...events.map((event) => event.command)]);
      return Response.json({ accepted: events.length });
    }) as typeof fetch;
    return calls;
  }
  const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const start = (config: Partial<PulseConfig> = {}) => new Pulse({ apiKey: "test", tool: "my-cli", version: "2.0.0", ...config });
  const refused = () => new Response("down", { status: 502 });
  const known = () => Response.json({ machineId: "m1" });

  it("keeps the events and asks again at the next flush", async () => {
    const calls = answer(refused(), known());
    const pulse = start({ flushInterval: 20 });
    await pulse.track("a");
    await pulse.track("b");
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls).toEqual(["identify", "identify", ["m1", "a", "b"]]);
    await pulse.shutdown();
  });

  it("asks once, and sends nothing, when it stays unknown until the end", async () => {
    const calls = answer(refused());
    const pulse = start({ maxBatchSize: 1 });
    await pulse.track("a");
    await pulse.track("b");
    await pulse.shutdown();
    expect(calls).toEqual(["identify"]);
  });

  it("keeps the last 500 events, and does not ask for each of them", async () => {
    const calls = answer(refused(), known());
    const pulse = start({ maxBatchSize: 500 });
    for (let number = 0; number < 300; number++) await pulse.track(`${number}`);
    await sleep(20);
    for (let number = 300; number < 600; number++) await pulse.track(`${number}`);
    expect(calls).toEqual(["identify"]);
    await pulse.shutdown();
    expect(calls).toEqual(["identify", "identify", ["m1", ...Array.from({ length: 500 }, (_, index) => `${index + 100}`)]]);
  });
});

it("does not wait for the rest of an answer that stops in the middle", async () => {
  const server = createServer((_request, response) => { response.writeHead(200, { "Content-Type": "application/json" }); response.write('{"machine'); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const pulse = new Pulse({ apiKey: "test", tool: "my-cli", version: "2.0.0", requestTimeout: 60, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  await pulse.track("a");
  const start = performance.now();
  await pulse.shutdown();
  expect(performance.now() - start).toBeLessThan(1000);
  server.closeAllConnections();
  server.close();
});

describe("FINGERPRINTIQ_DEBUG", () => {
  const refusal = "This key is not switched on for Pulse. Open API Keys in the dashboard, choose Edit and tick Pulse.";
  const refuse = async () => Response.json({ error: refusal }, { status: 403 });
  const accept = async (url: unknown) => Response.json(String(url).endsWith("identify") ? { machineId: "m1" } : { accepted: 3 });

  /** Runs a CLI, and gives everything it printed. */
  async function run(answer: (url: unknown, init?: RequestInit) => Promise<Response>, config: Partial<PulseConfig> = {}) {
    globalThis.fetch = vi.fn(answer) as typeof fetch;
    const printed: unknown[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation((text) => void printed.push([method, text]));
    const pulse = new Pulse({ apiKey: "fiq_live_s3cret", tool: "acme", version: "2.4.0", requestTimeout: 20, ...config });
    for (const command of ["init", "build", "deploy"]) await pulse.track(command);
    await pulse.shutdown();
    return printed;
  }
  afterEach(() => { delete process.env.FINGERPRINTIQ_DEBUG; });

  it("prints nothing without it", async () => {
    const fail = async () => { throw new TypeError("fetch failed"); };
    for (const answer of [accept, refuse, fail]) expect(await run(answer)).toEqual([]);
  });

  it("says that the events have left", async () => {
    process.env.FINGERPRINTIQ_DEBUG = "1";
    expect(await run(accept)).toEqual([["error", "[fingerprintiq] Pulse sent 3 events for acme 2.4.0."]]);
  });

  it("says what went wrong, without the key", async () => {
    process.env.FINGERPRINTIQ_DEBUG = "1";
    const isSilent = (_url: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    const unreachable = async () => { throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") }); };
    for (const [answer, message] of [
      [refuse, `Pulse API error: 403. ${refusal}`],
      [async () => new Response("<html>", { status: 502 }), "Pulse API error: 502. Our API gave no reason."],
      [isSilent, "Pulse got no answer in 20 ms."],
      [unreachable, "Pulse could not reach https://fingerprintiq.com. connect ECONNREFUSED"],
    ] as const) {
      // One line for each time we asked for the machine. Its events are not sent, so they say nothing.
      expect(new Set((await run(answer)).map(String))).toEqual(new Set([`error,[fingerprintiq] ${message}`]));
    }
  });

  it("tells onError, which cannot break the CLI", async () => {
    const onError = vi.fn(() => { throw new Error("mine"); });
    expect(await run(refuse, { onError })).toEqual([]);
    expect(onError.mock.calls[0]).toMatchObject([{ message: `Pulse API error: 403. ${refusal}` }]);
  });
});
