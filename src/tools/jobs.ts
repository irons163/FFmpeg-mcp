import * as z from "zod/v4";
import { JOB_STATUSES } from "../jobs.ts";
import {
  guard, jobResult, jobSchema, READ_ONLY, type Register, structured, waitForJob, waitSeconds,
} from "./shared.ts";

const jobId = z.uuid().describe("job_id returned by another tool");

export const registerJobTools: Register = (server, services) => {
  const { jobs } = services;

  server.registerTool(
    "job_status",
    {
      title: "Get job status",
      description:
        "Get a job's status, progress and result. Waits for the job to finish, up to wait_seconds, " +
        "so you don't need to call it in a tight loop.",
      inputSchema: z.strictObject({ job_id: jobId, wait_seconds: waitSeconds }),
      outputSchema: jobSchema,
      annotations: READ_ONLY,
    },
    guard(services, "job_status", async ({ job_id, wait_seconds }, context) =>
      jobResult(await waitForJob(services, context, job_id, wait_seconds)),
    ),
  );

  server.registerTool(
    "list_jobs",
    {
      title: "List jobs",
      description: "List recent jobs, newest first. Jobs are forgotten after a while and when the server restarts.",
      inputSchema: z.strictObject({
        status: z.enum(JOB_STATUSES).optional(),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      outputSchema: z.object({ jobs: z.array(jobSchema) }),
      annotations: READ_ONLY,
    },
    guard(services, "list_jobs", async ({ status, limit }) => structured({ jobs: jobs.list(status, limit) })),
  );

  server.registerTool(
    "cancel_job",
    {
      title: "Cancel a job",
      description: "Stop a queued or running job and delete its unfinished output. Finished jobs are not affected.",
      inputSchema: z.strictObject({ job_id: jobId }),
      outputSchema: jobSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guard(services, "cancel_job", async ({ job_id }, context) => {
      jobs.cancel(job_id);
      // Long enough for a stubborn process to be killed.
      return structured(await jobs.wait(job_id, 10_000, context.mcpReq.signal));
    }),
  );
};
