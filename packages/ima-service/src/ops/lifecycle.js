'use strict';

// Stop taking questions, let accepted work finish, report what is left. Nothing here
// cancels, deletes or fails a task: whatever is not finished stays on disk as it is.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class ServiceLifecycle {
  constructor({ pollMs = 100, setupRequired = false } = {}) {
    this.pollMs = pollMs;
    // Installed, but no knowledge base yet: pages work, nothing may be asked.
    this.setupRequired = setupRequired;
    this.draining = false;
    this.closing = false;
    this.direct = 0;
    this.tasks = null;
    this.tasksConfigured = false;
    this.maintenance = () => 0;
  }

  begin() { this.draining = true; if (this.tasks) this.tasks.draining = true; }
  // An abandoned upgrade can go back to work without a restart. Shutdown cannot be undone.
  resume() {
    if (this.closing) return false;
    this.draining = false;
    if (this.tasks) this.tasks.draining = false;
    return true;
  }

  // Direct questions are not persisted, so the process must outlive them.
  track() {
    this.direct += 1;
    let open = true;
    return () => { if (open) { open = false; this.direct -= 1; } };
  }

  storageReady() { return !this.tasksConfigured || Boolean(this.tasks?.available); }
  remaining() {
    const durable = this.tasks?.remaining() || { active: 0, queued: 0 };
    return { active: durable.active + this.direct, queued: durable.queued, maintenance: this.maintenance() };
  }

  // Without queued work this is the bounded wait used for SIGTERM: queued tasks have never
  // been sent, are already on disk and continue after the next start.
  async settle({ timeoutMs = Infinity, queued = true } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = this.remaining();
      // Once nothing can be saved, a task stays "running" on disk; only actual work is waited for.
      const active = queued || this.storageReady() ? left.active : this.direct + (this.tasks?.executing.size || 0);
      const done = !active && !left.maintenance && (!queued || !left.queued);
      if (done || Date.now() >= deadline || (queued && !this.storageReady())) return { done, ...left };
      await sleep(this.pollMs);
    }
  }

  async shutdown(steps) {
    this.closing = true;
    this.begin();
    this.tasks?.hold();
    await this.settle({ queued: false });
    const stored = this.storageReady();
    let failed = false;
    for (const step of steps) { try { await step(); } catch { failed = true; } }
    return stored && !failed;
  }
}

module.exports = { ServiceLifecycle };
