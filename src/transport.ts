import type { MachineFingerprint, PulseEvent, PulseConfig } from "./types.js";

interface EventPayload {
  machineId: string | null;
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
  private machineId: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;
  private flushPromise: Promise<void> | null = null;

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

  private async postJson(pathname: string, body: unknown): Promise<Response> {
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
      if (!response.ok) {
        const answer = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(`Pulse API error: ${response.status}. ${answer?.error ?? "Our API gave no reason."}`);
      }
      return response;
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

  async identify(fingerprint: MachineFingerprint): Promise<void> {
    try {
      const res = await this.postJson("/v1/pulse/identify", fingerprint);
      const data = (await res.json()) as { machineId?: string };
      this.machineId = data.machineId ?? null;
    } catch (error) {
      this.report(error);
    }
  }

  enqueue(event: PulseEvent): void {
    this.buffer.push(event);
    if (this.buffer.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.flushing) {
      await this.flushPromise;
      return;
    }

    if (this.buffer.length === 0) return;

    this.flushing = true;
    const batch = this.buffer.splice(0, this.maxBatchSize);

    this.flushPromise = (async () => {
      const payload: EventPayload = {
        machineId: this.machineId,
        tool: this.tool,
        toolVersion: this.version,
        events: batch,
      };

      await this.postJson("/v1/pulse/event", payload);
      debug(`Pulse sent ${batch.length} ${batch.length === 1 ? "event" : "events"} for ${this.tool} ${this.version}.`);
    })()
      // The events are dropped: keeping them would fill the memory.
      .catch((error) => this.report(error))
      .finally(() => {
        this.flushing = false;
        this.flushPromise = null;
      });

    await this.flushPromise;
  }

  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flushPromise;
    while (this.buffer.length > 0) {
      await this.flush();
    }
  }
}
