import { afterEach, expect, it, vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promoteDirectory } from "../packages/starlight/src/directories.js";

const { onBeforeRemoveEmptyLock } = vi.hoisted(() => ({
  onBeforeRemoveEmptyLock: vi.fn<(directory: string) => Promise<void>>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // Removing the shared lock recursively can race with a new owner.
    rm: (...args: Parameters<typeof actual.rm>) => {
      if (String(args[0]).endsWith("generated.lock") && args[1]?.recursive)
        throw Object.assign(
          new Error("Cannot remove the shared lock recursively"),
          {
            code: "ENOTEMPTY",
          },
        );
      return actual.rm(...args);
    },
    rmdir: async (...args: Parameters<typeof actual.rmdir>) => {
      await onBeforeRemoveEmptyLock(String(args[0]));
      return actual.rmdir(...args);
    },
  };
});

const roots: string[] = [];
const marker = "owner-12345678-1234-1234-1234-123456789abc.json";
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "doc-base-promotion-"));
  roots.push(root);
  const target = path.join(root, "generated");
  const lock = target + ".lock";
  async function staging(name: string) {
    const directory = path.join(root, name);
    await mkdir(directory);
    await writeFile(path.join(directory, "content.txt"), name);
    return directory;
  }
  return { root, target, lock, staging };
}

afterEach(async () => {
  vi.restoreAllMocks();
  onBeforeRemoveEmptyLock.mockReset();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it("leaves a new owner's marker alone when releasing the shared lock", async () => {
  const { target, lock, staging } = await fixture();
  onBeforeRemoveEmptyLock.mockImplementationOnce(async (directory) => {
    expect(directory).toBe(lock);
    expect(await readdir(lock)).toEqual([]);
    await writeFile(
      path.join(lock, marker),
      JSON.stringify({ pid: process.pid }),
    );
  });
  await promoteDirectory(await staging("replacement"), target);
  expect(await readFile(path.join(target, "content.txt"), "utf8")).toBe(
    "replacement",
  );
  expect(await readdir(lock)).toEqual([marker]);
});

it("cleans up a stale owner and serializes concurrent promotions", async () => {
  const { root, target, lock, staging } = await fixture();
  const deadPid = 2147483647;
  await mkdir(lock);
  await writeFile(path.join(lock, marker), JSON.stringify({ pid: deadPid }));
  const originalKill = process.kill;
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === deadPid) {
      expect(signal).toBe(0);
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    }
    return originalKill(pid, signal);
  });
  const first = await staging("first");
  const second = await staging("second");
  await Promise.all([
    promoteDirectory(first, target),
    promoteDirectory(second, target),
  ]);
  expect(["first", "second"]).toContain(
    await readFile(path.join(target, "content.txt"), "utf8"),
  );
  expect(await readdir(root)).toEqual(["generated"]);
});
