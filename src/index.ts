#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { type Config, ConfigError, HELP, isLoopback, parseCommand } from "./config.ts";
import { MediaError } from "./errors.ts";
import { Ffmpeg } from "./ffmpeg.ts";
import { startHttp } from "./http.ts";
import { JobManager, Limiter } from "./jobs.ts";
import { createLogger } from "./logger.ts";
import { PathPolicy } from "./paths.ts";
import { createServer, VERSION } from "./server.ts";
import type { Services } from "./tools/shared.ts";

async function createServices(config: Config): Promise<Services> {
  const logger = createLogger(config.logLevel);
  const paths = new PathPolicy(config);
  const ffmpeg = await Ffmpeg.create(config, paths);
  return {
    config,
    logger,
    paths,
    ffmpeg,
    jobs: new JobManager(config, logger),
    limiter: new Limiter(config.maxConcurrentJobs * 2, 50),
  };
}

async function serve(services: Services): Promise<void> {
  const { config, logger, jobs } = services;
  let closeTransport: () => Promise<void> = async () => {};
  let stopping = false;

  const shutdown = (reason: string, exitCode = 0): void => {
    if (stopping) return;
    stopping = true;
    logger.info("shutting down", { reason });
    // Jobs get 3 seconds to stop before they are killed, so this only fires if something is stuck.
    setTimeout(() => process.exit(1), 10_000).unref();
    void (async () => {
      try {
        await jobs.shutdown();
        await closeTransport();
        process.exit(exitCode);
      } catch (error) {
        logger.error("shutdown failed", { error: String(error) });
        process.exit(1);
      }
    })();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("uncaughtException", (error) => {
    logger.error("uncaught exception", { error: error.stack });
    shutdown("uncaught exception", 1);
  });
  process.on("unhandledRejection", (error) => {
    logger.error("unhandled rejection", { error: error instanceof Error ? error.stack : String(error) });
    shutdown("unhandled rejection", 1);
  });

  if (config.transport === "stdio") {
    process.stdin.once("end", () => shutdown("stdin closed"));
    process.stdin.once("close", () => shutdown("stdin closed"));
    const handle = serveStdio(() => createServer(services), {
      onerror: (error) => logger.warn("stdio transport error", { error: error.message }),
    });
    closeTransport = () => handle.close();
  } else {
    const http = await startHttp(services);
    closeTransport = http.close;
    if (config.http.tokens.length === 0 && isLoopback(config.http.host)) {
      logger.warn("HTTP authentication is off. Any program on this computer can use the server");
    }
  }

  const address =
    config.transport === "http" ? { host: config.http.host, port: config.http.port } : {};
  logger.info("server ready", {
    version: VERSION,
    transport: config.transport,
    ...address,
    ffmpeg: services.ffmpeg.capabilities.ffmpegVersion,
    roots: config.roots,
    read_only_roots: config.readOnlyRoots,
  });
}

async function main(): Promise<void> {
  const command = parseCommand(process.argv.slice(2), process.env);
  if (command.kind === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (command.kind === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const services = await createServices(command.config);
  if (command.kind === "check") {
    const { ffmpegVersion, ffprobeVersion, filters } = services.ffmpeg.capabilities;
    const report = {
      status: "ok",
      ffmpeg: ffmpegVersion,
      ffprobe: ffprobeVersion,
      add_text: filters.has("drawtext"),
      burn_subtitles: filters.has("subtitles"),
      roots: command.config.roots,
      read_only_roots: command.config.readOnlyRoots,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  await serve(services);
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    process.stderr.write(`Configuration error: ${error.message}\nRun with --help for usage.\n`);
  } else if (error instanceof MediaError) {
    process.stderr.write(`Startup failed: ${error.message}\n`);
  } else {
    process.stderr.write(`Startup failed: ${error instanceof Error ? error.stack : String(error)}\n`);
  }
  process.exit(1);
});
