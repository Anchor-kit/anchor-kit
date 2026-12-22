import type { SettlementJobLease, SettlementLeaseAdapter } from '../interfaces.ts';

export interface SettlementWorkerOptions {
  owner: string;
  leaseMs: number;
  pollMs: number;
  drainMs: number;
}

/** Poll one job at a time. An interrupted handler leaves its lease for recovery. */
export class SettlementWorker {
  private stopping = false;
  private abandoned = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  private readonly controller = new AbortController();

  constructor(
    private readonly database: SettlementLeaseAdapter,
    private readonly handle: (lease: SettlementJobLease, signal: AbortSignal) => Promise<void>,
    private readonly options: SettlementWorkerOptions,
  ) {
    if (
      !options.owner.trim() ||
      ![options.leaseMs, options.pollMs, options.drainMs].every(
        (value) => Number.isSafeInteger(value) && value > 0 && value <= 86400000,
      )
    )
      throw new RangeError('Invalid settlement worker options');
  }

  start(): void {
    if (this.stopping) throw new Error('A stopped worker cannot restart');
    if (!this.active && !this.timer) this.schedule(0);
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopping) return;
      this.active = this.poll()
        .catch(() => undefined)
        .finally(() => {
          this.active = undefined;
          if (!this.stopping) this.schedule(this.options.pollMs);
        });
    }, delay);
  }

  private async poll(): Promise<void> {
    const [job] = await this.database.listClaimableSettlementJobs(1);
    if (!job || this.stopping) return;
    const lease = await this.database.claimSettlementJob({
      operationId: job.operationId,
      owner: this.options.owner,
      durationMs: this.options.leaseMs,
    });
    if (!lease || this.stopping) return;
    await this.handle(lease, this.controller.signal);
    if (!this.abandoned) {
      await this.database.finishSettlementJob({
        operationId: job.operationId,
        token: lease.token,
        status: 'completed',
      });
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.active) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.active,
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => {
          this.abandoned = true;
          this.controller.abort();
          resolve();
        }, this.options.drainMs);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
  }
}
