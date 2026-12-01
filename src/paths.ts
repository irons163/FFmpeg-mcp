import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, realpath, rename, rm, stat, statfs } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Config } from "./config.ts";
import { isErrno, MediaError } from "./errors.ts";

export interface OutputTarget {
  path: string;
  /** Temporary file beside the destination, so that publishing stays on one filesystem. */
  staged: string;
  extension: string;
  overwrite: boolean;
}

type PathConfig = Pick<
  Config,
  "roots" | "readOnlyRoots" | "maxInputBytes" | "maxOutputBytes" | "minFreeBytes" | "allowOverwrite"
>;

export const STAGED_PREFIX = ".ffmpeg-mcp-";

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Confines every caller-supplied path to the configured directories. */
export class PathPolicy {
  readonly #config: PathConfig;

  constructor(config: PathConfig) {
    this.#config = config;
  }

  #absolute(path: string): string {
    if (path.length === 0 || path.length > 4096 || /[\0\r\n]/.test(path)) {
      throw new MediaError("INVALID_ARGUMENT", "The path is empty, too long or contains control characters");
    }
    // FFmpeg's image2 (de)muxer would expand this into a sequence of other files.
    if (/%\d*d/.test(path)) {
      throw new MediaError("INVALID_ARGUMENT", "Paths must not contain image sequence patterns such as %03d");
    }
    return resolve(this.#config.roots[0]!, path);
  }

  async #canonical(path: string, requested: string): Promise<string> {
    const roots = [...this.#config.roots, ...this.#config.readOnlyRoots];
    const denied = new MediaError("ACCESS_DENIED", `Path is outside the allowed directories: ${requested}`);
    let real: string;
    try {
      real = await realpath(path);
    } catch (error) {
      // Only admit that a path is missing when it would have been allowed.
      if (!roots.some((root) => within(root, path))) throw denied;
      if (isErrno(error, "ENOENT", "ENOTDIR")) throw new MediaError("NOT_FOUND", `Path not found: ${requested}`);
      throw new MediaError("ACCESS_DENIED", `Path is not accessible: ${requested}`);
    }
    if (!roots.some((root) => within(root, real))) throw denied;
    return real;
  }

  async input(requested: string, maxBytes = this.#config.maxInputBytes): Promise<string> {
    const real = await this.#canonical(this.#absolute(requested), requested);
    // A symlink's target can have a different name from the one checked above.
    this.#absolute(real);
    const info = await stat(real);
    if (!info.isFile()) throw new MediaError("INVALID_ARGUMENT", `Not a regular file: ${requested}`);
    if (info.size === 0) throw new MediaError("INVALID_ARGUMENT", `File is empty: ${requested}`);
    if (info.size > maxBytes) {
      throw new MediaError("LIMIT_EXCEEDED", `File exceeds the ${maxBytes} byte limit: ${requested}`);
    }
    return real;
  }

  async directory(requested: string): Promise<string> {
    const real = await this.#canonical(this.#absolute(requested), requested);
    if (!(await stat(real)).isDirectory()) {
      throw new MediaError("INVALID_ARGUMENT", `Not a directory: ${requested}`);
    }
    return real;
  }

  async output(
    requested: string,
    extensions: readonly string[],
    overwrite: boolean,
    inputs: readonly string[],
  ): Promise<OutputTarget> {
    const absolute = this.#absolute(requested);
    const extension = extname(absolute).slice(1).toLowerCase();
    if (!extensions.includes(extension)) {
      throw new MediaError("INVALID_ARGUMENT", `The output extension must be one of: ${extensions.join(", ")}`);
    }
    const name = basename(absolute);
    if (name.startsWith(".")) {
      throw new MediaError("INVALID_ARGUMENT", "The output filename must not start with a dot");
    }
    if (overwrite && !this.#config.allowOverwrite) {
      throw new MediaError("ACCESS_DENIED", "Overwriting is disabled on this server. Choose a new output_path");
    }

    const parent = await this.#canonical(dirname(absolute), dirname(requested));
    if (!(await stat(parent)).isDirectory()) {
      throw new MediaError("INVALID_ARGUMENT", `Not a directory: ${dirname(requested)}`);
    }
    const writable = this.#config.roots.some((root) => within(root, parent));
    const readOnly = this.#config.readOnlyRoots.some((root) => within(root, parent));
    if (!writable || readOnly) {
      throw new MediaError("ACCESS_DENIED", `Output directory is read-only: ${dirname(requested)}`);
    }

    const path = join(parent, name);
    const existing = await lstat(path).catch((error: unknown) => {
      if (isErrno(error, "ENOENT")) return undefined;
      throw new MediaError("ACCESS_DENIED", `Output path is not accessible: ${requested}`);
    });
    if (existing) {
      if (!existing.isFile()) {
        throw new MediaError("INVALID_ARGUMENT", `Output exists and is not a regular file: ${requested}`);
      }
      for (const input of inputs) {
        const source = await stat(input);
        if (source.dev === existing.dev && source.ino === existing.ino) {
          throw new MediaError("INVALID_ARGUMENT", "output_path must not be one of the input files");
        }
      }
      if (!overwrite) throw new MediaError("ALREADY_EXISTS", `Output already exists: ${requested}`);
    }

    await this.assertFreeSpace(parent);
    return { path, staged: join(parent, `${STAGED_PREFIX}${randomUUID()}.${extension}`), extension, overwrite };
  }

  async assertFreeSpace(directory: string): Promise<void> {
    const disk = await statfs(directory);
    if (disk.bavail * disk.bsize < this.#config.minFreeBytes) {
      throw new MediaError("LIMIT_EXCEEDED", "The output disk is below the server's minimum free space");
    }
  }

  /** Fails when a file being written breaks the size or free-space limit. */
  async assertWithinLimits(path: string): Promise<void> {
    const info = await stat(path).catch(() => undefined);
    if (!info) return;
    if (info.size > this.#config.maxOutputBytes) {
      throw new MediaError("LIMIT_EXCEEDED", `Output exceeds the ${this.#config.maxOutputBytes} byte limit`);
    }
    await this.assertFreeSpace(dirname(path));
  }

  /** Makes a finished staged file visible, without ever replacing a file unless asked to. */
  async publish(target: OutputTarget): Promise<void> {
    if ((await realpath(dirname(target.path))) !== dirname(target.path)) {
      throw new MediaError("ACCESS_DENIED", "The output directory changed while the job was running");
    }
    if (target.overwrite) {
      await rename(target.staged, target.path);
      return;
    }
    try {
      await link(target.staged, target.path);
    } catch (error) {
      if (isErrno(error, "EEXIST")) {
        throw new MediaError("ALREADY_EXISTS", `Output was created by someone else: ${target.path}`);
      }
      if (!isErrno(error, "ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EMLINK", "EINVAL")) throw error;
      // exFAT and some network filesystems have no hard links.
      await this.#publishByCopy(target);
    }
    await rm(target.staged, { force: true });
  }

  async #publishByCopy(target: OutputTarget): Promise<void> {
    try {
      await copyFile(target.staged, target.path, constants.COPYFILE_EXCL);
    } catch (error) {
      if (isErrno(error, "EEXIST")) {
        throw new MediaError("ALREADY_EXISTS", `Output was created by someone else: ${target.path}`);
      }
      throw error;
    }
  }
}
