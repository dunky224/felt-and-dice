/**
 * Deposit watcher: polls every enabled source and feeds observations to the processor.
 * A failing source or observation is logged and retried next tick; it never blocks the others.
 */
import type { DepositObservation, DepositOutcome, DepositProcessor } from "./deposits.js";

export interface DepositSource {
  name: string;
  scan(): Promise<DepositObservation[]>;
  /** Called after an observation from this source is credited (e.g. to mark an invoice settled). */
  onCredited?(o: DepositObservation): Promise<void>;
}

export interface TickReport {
  outcomes: Partial<Record<DepositOutcome, number>>;
  errors: { source: string; error: string }[];
}

export type Logger = (event: string, data: Record<string, unknown>) => void;

export class DepositWatcher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly processor: DepositProcessor,
    private readonly sources: DepositSource[],
    private readonly log: Logger = (event, data) => console.log(JSON.stringify({ event, ...data })),
  ) {}

  async tick(): Promise<TickReport> {
    const report: TickReport = { outcomes: {}, errors: [] };
    for (const source of this.sources) {
      let observations: DepositObservation[];
      try {
        observations = await source.scan();
      } catch (e) {
        report.errors.push({ source: source.name, error: String(e) });
        this.log("deposit_source_failed", { source: source.name, error: String(e) });
        continue;
      }
      for (const o of observations) {
        try {
          const outcome = await this.processor.process(o);
          report.outcomes[outcome] = (report.outcomes[outcome] ?? 0) + 1;
          if (outcome === "credited" || outcome === "already_credited") await source.onCredited?.(o);
          if (outcome === "credited" || outcome === "reversed" || outcome === "held") {
            this.log(`deposit_${outcome}`, { source: source.name, currency: o.currency, txid: o.txid, vout: o.vout, amount: o.amount.toString(), player: o.playerRef });
          }
        } catch (e) {
          report.errors.push({ source: source.name, error: String(e) });
          this.log("deposit_process_failed", { source: source.name, txid: o.txid, vout: o.vout, error: String(e) });
        }
      }
    }
    return report;
  }

  /** Poll on an interval; ticks never overlap. */
  start(intervalMs: number): void {
    const loop = async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.tick();
      } finally {
        this.running = false;
        if (this.timer !== undefined) this.timer = setTimeout(loop, intervalMs);
      }
    };
    this.timer = setTimeout(loop, 0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
