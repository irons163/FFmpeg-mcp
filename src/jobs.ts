import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { MediaError } from "./errors.ts";
import type { MediaInfo } from "./ffmpeg.ts";
import type { Logger } from "./logger.ts";

export const JOB_STATUSES = ["queued", "running", "completed", "failed", "cancelled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export interface JobResult {
  output?: MediaInfo;
  data?: Record<string, unknown>;
}

export interface JobContext {
  signal: AbortSignal;
  /** Private scratch directory, removed when the job ends. */
  workDir: string;
  /** Reports overall progress from 0 to 1. Never moves backwards. */
  progress: (fraction: number) => void;
}

export interface JobSpec {
  tool: string;
  /** Destination path. Two unfinished jobs may not share one. */
  output?: string | undefined;
  run: (context: JobContext) => Promise<JobResult>;
}

export interface JobView {
  job_id: string;
  tool: string;
  status: JobStatus;
  progress_percent: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  output: MediaInfo | null;
  data: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
}

interface Job {
  view: JobView;
  spec: JobSpec;
  controller: AbortController;
  listeners: Set<() => void>;
}

type JobConfig = Pick<Config, "maxConcurrentJobs" | "maxQueuedJobs" | "jobTimeoutMs" | "jobRetentionMs">;

const MAX_FINISHED_JOBS = 500;

function finished(job: Job): boolean {
  return job.view.finished_at !== null;
}

export class JobManager {
  readonly #config: JobConfig;
  readonly #logger: Logger;
  readonly #jobs = new Map<string, Job>();
  readonly #queue: Job[] = [];
  readonly #active = new Set<Promise<void>>();
  readonly #sweeper: NodeJS.Timeout;
  #closing = false;

  constructor(config: JobConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger;
    this.#sweeper = setInterval(() => this.#sweep(), 60_000).unref();
  }

  get accepting(): boolean {
    return !this.#closing;
  }

  submit(spec: JobSpec): JobView {
    if (this.#closing) throw new MediaError("SHUTTING_DOWN", "The server is shutting down");
    this.#sweep();
    const slotFree = this.#active.size < this.#config.maxConcurrentJobs;
    if (!slotFree && this.#queue.length >= this.#config.maxQueuedJobs) {
      throw new MediaError("QUEUE_FULL", "The job queue is full. Wait for a job to finish and try again");
    }
    // Lower case, because the default macOS and Windows filesystems ignore case.
    const key = spec.output?.toLowerCase();
    for (const job of this.#jobs.values()) {
      if (key !== undefined && !finished(job) && job.spec.output?.toLowerCase() === key) {
        throw new MediaError("ALREADY_EXISTS", `Job ${job.view.job_id} is already writing to this output`);
      }
    }

    const job: Job = {
      view: {
        job_id: randomUUID(),
        tool: spec.tool,
        status: "queued",
        progress_percent: 0,
        created_at: new Date().toISOString(),
        started_at: null,
        finished_at: null,
        output: null,
        data: null,
        error: null,
      },
      spec,
      controller: new AbortController(),
      listeners: new Set(),
    };
    this.#jobs.set(job.view.job_id, job);
    this.#queue.push(job);
    this.#pump();
    return { ...job.view };
  }

  #find(id: string): Job {
    const job = this.#jobs.get(id);
    if (!job) {
      throw new MediaError("NOT_FOUND", `Unknown job: ${id}. It may have expired, or the server was restarted`);
    }
    return job;
  }

  get(id: string): JobView {
    return { ...this.#find(id).view };
  }

  list(status?: JobStatus, limit = 20): JobView[] {
    return [...this.#jobs.values()]
      .reverse()
      .filter((job) => !status || job.view.status === status)
      .slice(0, limit)
      .map((job) => ({ ...job.view }));
  }

  cancel(id: string): void {
    const job = this.#find(id);
    if (finished(job)) return;
    job.controller.abort(new MediaError("CANCELLED", "The job was cancelled"));
    const position = this.#queue.indexOf(job);
    if (position >= 0) {
      this.#queue.splice(position, 1);
      this.#finish(job, "cancelled", { code: "CANCELLED", message: "The job was cancelled" });
    }
  }

  /** Resolves when the job ends, the wait runs out, or the caller goes away. */
  async wait(
    id: string,
    ms: number,
    signal: AbortSignal,
    onProgress?: (view: JobView) => void,
  ): Promise<JobView> {
    const job = this.#find(id);
    if (ms > 0 && !finished(job) && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          job.listeners.delete(update);
          resolve();
        };
        const update = (): void => {
          if (finished(job)) done();
          else onProgress?.({ ...job.view });
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
        job.listeners.add(update);
      });
    }
    return { ...job.view };
  }

  /** Cancels everything and waits until all child processes and temporary files are gone. */
  async shutdown(): Promise<void> {
    this.#closing = true;
    clearInterval(this.#sweeper);
    for (const job of this.#jobs.values()) this.cancel(job.view.job_id);
    await Promise.all(this.#active);
  }

  #pump(): void {
    while (!this.#closing && this.#active.size < this.#config.maxConcurrentJobs) {
      const job = this.#queue.shift();
      if (!job) return;
      const task = this.#execute(job).finally(() => {
        this.#active.delete(task);
        this.#pump();
      });
      this.#active.add(task);
    }
  }

  async #execute(job: Job): Promise<void> {
    const { view, spec, controller } = job;
    view.status = "running";
    view.started_at = new Date().toISOString();
    this.#logger.info("job started", { job_id: view.job_id, tool: view.tool });

    const timer = setTimeout(() => {
      const seconds = this.#config.jobTimeoutMs / 1000;
      controller.abort(new MediaError("TIMEOUT", `The job exceeded the ${seconds} second limit`));
    }, this.#config.jobTimeoutMs);
    let workDir: string | undefined;
    let outcome: () => void;
    try {
      workDir = await mkdtemp(join(tmpdir(), "ffmpeg-mcp-"));
      // The job may have been cancelled while the directory was being created.
      controller.signal.throwIfAborted();
      const result = await spec.run({
        signal: controller.signal,
        workDir,
        progress: (fraction) => {
          const percent = Math.min(99, Math.floor(fraction * 100));
          if (percent <= view.progress_percent) return;
          view.progress_percent = percent;
          for (const listener of [...job.listeners]) listener();
        },
      });
      outcome = () => {
        view.output = result.output ?? null;
        view.data = result.data ?? null;
        view.progress_percent = 100;
        this.#finish(job, "completed");
      };
    } catch (error) {
      outcome = () => this.#fail(job, error);
    } finally {
      clearTimeout(timer);
      if (workDir) {
        await rm(workDir, { recursive: true, force: true }).catch((error: unknown) =>
          this.#logger.warn("could not remove work directory", { job_id: view.job_id, error: String(error) }),
        );
      }
    }
    outcome();
  }

  #fail(job: Job, error: unknown): void {
    if (error instanceof MediaError) {
      const status = error.code === "CANCELLED" ? "cancelled" : "failed";
      this.#finish(job, status, { code: error.code, message: error.message });
      return;
    }
    const detail = error instanceof Error ? error.stack : String(error);
    this.#logger.error("unexpected job error", { job_id: job.view.job_id, error: detail });
    this.#finish(job, "failed", {
      code: "INTERNAL",
      message: "Unexpected server error. Details are in the server log",
    });
  }

  #finish(job: Job, status: JobStatus, error: JobView["error"] = null): void {
    job.view.status = status;
    job.view.error = error;
    job.view.finished_at = new Date().toISOString();
    this.#logger.info("job finished", {
      job_id: job.view.job_id,
      tool: job.view.tool,
      status,
      ...(error && { code: error.code }),
      duration_ms: Date.now() - Date.parse(job.view.started_at ?? job.view.created_at),
    });
    for (const listener of [...job.listeners]) listener();
  }

  #sweep(): void {
    const done = [...this.#jobs.values()].filter(finished);
    const cutoff = Date.now() - this.#config.jobRetentionMs;
    done.forEach((job, index) => {
      const expired = Date.parse(job.view.finished_at!) < cutoff;
      if (expired || index < done.length - MAX_FINISHED_JOBS) this.#jobs.delete(job.view.job_id);
    });
  }
}

/** Bounds short synchronous work such as probing, which does not go through the job queue. */
export class Limiter {
  readonly #limit: number;
  readonly #maxWaiting: number;
  readonly #waiting: Array<() => void> = [];
  #running = 0;

  constructor(limit: number, maxWaiting: number) {
    this.#limit = limit;
    this.#maxWaiting = maxWaiting;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#limit) {
      if (this.#waiting.length >= this.#maxWaiting) {
        throw new MediaError("QUEUE_FULL", "The server is busy. Try again shortly");
      }
      // The finishing task hands its slot over, so #running stays the same.
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    } else {
      this.#running++;
    }
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running--;
    }
  }
}
