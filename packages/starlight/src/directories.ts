import {
  mkdir,
  writeFile,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
} from "node:fs/promises";
import { watch } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

async function waitForDirectoryChange(
  directory: string,
  signal?: AbortSignal,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const watcher = watch(directory, () => finish());
    watcher.once("error", finish);
    const timer = setTimeout(() => finish(), 100);
    const aborted = () => finish(signal?.reason);
    function finish(error?: unknown): void {
      clearTimeout(timer);
      watcher.close();
      signal?.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve();
    }
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) aborted();
  });
}

async function removeEmptyDirectoryLock(lock: string): Promise<void> {
  try {
    await rmdir(lock);
  } catch (error) {
    if (
      !["ENOENT", "EEXIST", "ENOTEMPTY"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
  }
}

async function releaseDirectoryLock(
  lock: string,
  marker: string,
): Promise<void> {
  try {
    await unlink(path.join(lock, marker));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // A contender can acquire an empty directory on POSIX. Do not remove
  // its newly published ownership marker when cleaning up this lock.
  await removeEmptyDirectoryLock(lock);
}

async function reapStaleDirectoryLock(lock: string): Promise<void> {
  try {
    const marker = (await readdir(lock)).find((name) =>
      /^(?:owner|owner-[0-9a-f-]{36})\.json$/.test(name),
    );
    if (!marker) {
      // A process might have exited between unlinking its marker and rmdir.
      // rmdir also leaves a new owner alone if one arrived in the meantime.
      await removeEmptyDirectoryLock(lock);
      return;
    }
    const owner = JSON.parse(
      await readFile(path.join(lock, marker), "utf8"),
    ) as { pid: number };
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        await releaseDirectoryLock(lock, marker);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function promoteDirectory(
  staging: string,
  target: string,
  signal?: AbortSignal,
): Promise<void> {
  const lock = target + ".lock";
  const token = randomUUID();
  const marker = `owner-${token}.json`;
  const candidate = lock + "-" + token;
  await mkdir(candidate, { recursive: true });
  const deadline = Date.now() + 60000;
  let acquired = false;
  try {
    await writeFile(
      path.join(candidate, marker),
      JSON.stringify({ pid: process.pid }),
    );
    while (!acquired) {
      signal?.throwIfAborted();
      try {
        await rename(candidate, lock);
        acquired = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Windows reports EPERM when renaming onto an existing directory.
        if (
          code !== "EEXIST" &&
          code !== "ENOTEMPTY" &&
          !(process.platform === "win32" && code === "EPERM")
        )
          throw error;
        await reapStaleDirectoryLock(lock);
        if (Date.now() > deadline)
          throw new Error(`Timed out acquiring directory lock: ${target}`, {
            cause: error,
          });
        await waitForDirectoryChange(path.dirname(target), signal);
      }
    }
    const backup = target + "-previous-" + randomUUID();
    let previous = false;
    try {
      await rename(target, backup);
      previous = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      await rename(staging, target);
    } catch (error) {
      if (previous) await rename(backup, target);
      throw error;
    }
    if (previous) await rm(backup, { recursive: true, force: true });
  } finally {
    if (acquired) await releaseDirectoryLock(lock, marker);
    else await rm(candidate, { recursive: true, force: true });
  }
}
