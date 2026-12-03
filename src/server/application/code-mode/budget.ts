import { CODE_LIMITS, CodeModeError } from "./limits.ts";
export class CodeBudget {
  private consumed = 0;
  private delivery = 0;
  private readonly maximum: number;
  constructor(maximum: number = CODE_LIMITS.calls) {
    if (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > CODE_LIMITS.calls) throw new CodeModeError("INVALID_BUDGET");
    this.maximum = maximum;
  }
  get used() { return this.consumed; }
  get remaining() { return this.maximum - this.consumed - this.delivery; }
  /** Replace the hold from current disclosure requirements; attempts still share one total. */
  preserveDelivery(count: number) {
    if (!Number.isSafeInteger(count) || count < 0) throw new CodeModeError("INVALID_BUDGET");
    if (count > this.maximum - this.consumed) throw new CodeModeError("CALL_BUDGET_EXCEEDED");
    this.delivery = count;
  }
  releaseDelivery() { this.delivery = 0; }
  reserve(count = 1) {
    if (!Number.isSafeInteger(count) || count < 1) throw new CodeModeError("INVALID_BUDGET");
    if (count > this.remaining) throw new CodeModeError("CALL_BUDGET_EXCEEDED");
    this.consumed += count;
  }
}
export class CodeCapacity {
  private workers = 0;
  private hosts = 0;
  private readonly workerLimit: number;
  private readonly hostLimit: number;
  constructor(workerLimit = CODE_LIMITS.workers, hostLimit = CODE_LIMITS.hostCalls) {
    this.workerLimit = workerLimit; this.hostLimit = hostLimit;
  }
  private acquire(kind: "workers" | "hosts", limit: number) {
    if (this[kind] >= limit) throw new CodeModeError("CAPACITY_EXCEEDED");
    this[kind]++;
    let released = false;
    return () => { if (!released) { released = true; this[kind]--; } };
  }
  acquireWorker() { return this.acquire("workers", this.workerLimit); }
  acquireHost() { return this.acquire("hosts", this.hostLimit); }
}
export const codeCapacity = new CodeCapacity();
