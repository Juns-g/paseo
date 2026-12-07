import { randomUUID } from "node:crypto";
import type { SideQuestionAnswer, SideQuestionSnapshot } from "@getpaseo/protocol/messages";

interface Job {
  agentId: string;
  owner: object;
  state: SideQuestionSnapshot;
  abort: AbortController;
  timer: NodeJS.Timeout;
}

export class SideQuestions {
  private readonly jobs = new Map<string, Job>();

  hasActive(agentId: string): boolean {
    return [...this.jobs.values()].some(
      (job) => job.agentId === agentId && job.state.state === "running",
    );
  }

  start(
    agentId: string,
    owner: object,
    ask: (signal: AbortSignal) => Promise<SideQuestionAnswer | null>,
  ): string {
    const active = [...this.jobs.values()].filter((job) => job.state.state === "running");
    if (active.length >= 32 || active.some((job) => job.agentId === agentId))
      throw new Error("Side question busy");
    const id = randomUUID();
    const abort = new AbortController();
    const operation = ask(abort.signal);
    const job: Job = {
      agentId,
      owner,
      abort,
      state: { state: "running", startedAt: Date.now() },
      timer: setTimeout(() => this.finish(id, { state: "timed_out" }), 300_000).unref(),
    };
    this.jobs.set(id, job);
    void operation.then(
      (result) =>
        this.finish(
          id,
          result
            ? { state: "succeeded", result }
            : { state: "failed", error: { code: "no_answer", message: "No answer available" } },
        ),
      (err: unknown) =>
        this.finish(
          id,
          err instanceof Error &&
            (err.name === "TimeoutError" || err.message === "sample timed out")
            ? { state: "timed_out" }
            : {
                state: "failed",
                error: {
                  code:
                    err instanceof Error && err.message === "Codex source turn changed"
                      ? "source_changed"
                      : "provider_error",
                  message: err instanceof Error ? err.message : "Side question failed",
                },
              },
        ),
    );
    return id;
  }

  read(agentId: string, owner: object, id: string, cancel = false): SideQuestionSnapshot {
    const job = this.jobs.get(id);
    if (!job || job.owner !== owner || job.agentId !== agentId)
      throw new Error("Unknown side question");
    if (cancel) this.finish(id, { state: "cancelled" });
    return job.state;
  }

  release(target: object | string): void {
    for (const [id, job] of this.jobs) {
      if (job.owner === target || job.agentId === target) this.remove(id, job);
    }
  }

  private finish(id: string, state: SideQuestionSnapshot): void {
    const job = this.jobs.get(id);
    if (!job || job.state.state !== "running") return;
    clearTimeout(job.timer);
    job.state = state;
    if (state.state === "cancelled" || state.state === "timed_out") job.abort.abort();
    job.timer = setTimeout(() => this.remove(id, job), 300_000).unref();
    this.jobs.delete(id);
    this.jobs.set(id, job);
    const terminal = [...this.jobs].filter(([, item]) => item.state.state !== "running");
    if (terminal.length > 128) this.remove(...terminal[0]);
  }

  private remove(id: string, job: Job): void {
    this.jobs.delete(id);
    clearTimeout(job.timer);
    if (job.state.state === "running") job.abort.abort();
  }
}
