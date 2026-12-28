import type { MachineFingerprint, PulseEvent, PulseConfig } from "./types.js";

/** How many events wait while the machine is not known. Our API reads no more in one request. */
const MAX_WAITING = 500;

interface EventPayload {
  machineId: string;
  tool: string;
  toolVersion: string;
  events: PulseEvent[];
}

/** For the people who build the CLI. Its users did not choose us, so they see nothing. */
function debug(message: string): void {
  const { FINGERPRINTIQ_DEBUG: value } = process.env;
  if (value === "1" || value === "true") console.error(`[fingerprintiq] ${message}`);
}

export class PulseTransport {
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly tool: string;
  private readonly version: string;
  private readonly maxBatchSize: number;
  private readonly requestTimeout: number;
  private readonly onError: PulseConfig["onError"];

  private buffer: PulseEvent[] = [];
  private fingerprint: MachineFingerprint | null = null;
  private machineId: string | null = null;
  private identifying: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushPromise: Promise<boolean> | null = null;

  constructor(config: PulseConfig) {
    this.endpoint = config.endpoint ?? "https://fingerprintiq.com";
    this.apiKey = config.apiKey;
    this.tool = config.tool;
    this.version = config.version;
    this.maxBatchSize = config.maxBatchSize ?? 25;
    this.requestTimeout = config.requestTimeout ?? 1000;
    this.onError = config.onError;

    const flushInterval = config.flushInterval ?? 30_000;
    this.timer = setInterval(() => {
      void this.flush();
    }, flushInterval);

    // Analytics delivery should not keep CLI processes alive.
    this.timer.unref();
  }

  /** Our answer. The time limit covers its body too, or shutdown() could wait for ever. */
  private async postJson<T>(pathname: string, body: unknown): Promise<T | null> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.requestTimeout);

    try {
      const response = await fetch(`${this.endpoint}${pathname}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": this.apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const answer = await response.json().catch(() => null) as (T & { error?: string }) | null;
      controller.signal.throwIfAborted();
      if (!response.ok) throw new Error(`Pulse API error: ${response.status}. ${answer?.error ?? "Our API gave no reason."}`);
      return answer;
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`Pulse got no answer in ${this.requestTimeout} ms.`);
      // fetch() keeps the reason in `cause`.
      if (error instanceof TypeError) throw new Error(`Pulse could not reach ${this.endpoint}. ${(error.cause as Error | undefined)?.message ?? error.message}`, { cause: error });
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /** Analytics must never break the CLI, and neither may this. */
  private report(error: unknown): void {
    debug(error instanceof Error ? error.message : String(error));
    try {
      this.onError?.(error);
    } catch {
      // The error of an error handler has nowhere to go.
    }
  }

  /** Asks once at a time: who calls while we ask, waits for the same answer. */
  identify(fingerprint: MachineFingerprint): Promise<void> {
    this.fingerprint = fingerprint;
    this.identifying ??= (async () => {
      const answer = await this.postJson<{ machineId?: string }>("/v1/pulse/identify", fingerprint);
      this.machineId = answer?.machineId ?? null;
    })()
      .catch((error) => this.report(error))
      .finally(() => {
        this.identifying = null;
        this.flushWhenFull();
      });
    return this.identifying;
  }

  enqueue(event: PulseEvent): void {
    this.buffer.push(event);
    if (this.buffer.length > MAX_WAITING) this.buffer.shift();
    this.flushWhenFull();
  }

  /** Without a machine ID a full batch waits, or each event would ask for one again. */
  private flushWhenFull(): void {
    if (this.machineId && this.buffer.length >= this.maxBatchSize) void this.flush();
  }

  /** Sends one batch. False when that failed. */
  async flush(): Promise<boolean> {
    if (this.flushPromise) return this.flushPromise;
    if (this.buffer.length === 0) return true;

    this.flushPromise = (async () => {
      if (!this.machineId && this.fingerprint) await this.identify(this.fingerprint);
      // Our API refuses events of a machine it does not know. They wait for the next flush.
      if (!this.machineId) return false;

      const batch = this.buffer.splice(0, this.maxBatchSize);
      const payload: EventPayload = {
        machineId: this.machineId,
        tool: this.tool,
        toolVersion: this.version,
        events: batch,
      };

      await this.postJson("/v1/pulse/event", payload);
      debug(`Pulse sent ${batch.length} ${batch.length === 1 ? "event" : "events"} for ${this.tool} ${this.version}.`);
      return true;
    })()
      .catch((error) => {
        // The events are dropped: our API may have saved them, and would count them twice.
        this.report(error);
        return false;
      })
      .finally(() => {
        this.flushPromise = null;
      });

    return this.flushPromise;
  }

  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flushPromise;
    // Stops at the first failure: nobody should wait while we do not answer.
    while (this.buffer.length > 0 && (await this.flush())) { /* the next batch */ }
  }
}
