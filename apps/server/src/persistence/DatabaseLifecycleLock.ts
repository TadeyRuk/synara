import { constants as fsConstants } from "node:fs";
import { hostname } from "node:os";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

import { Effect } from "effect";

import { supportsPosixPermissions, syncDirectoryEntry } from "@synara/shared/filesystemPlatform";
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../privatePathPermissions.ts";

const OWNER_FILE_NAME = "owner.json";

type DatabaseLifecycleLockOwner = {
  readonly pid: number;
  readonly token: string;
  readonly createdAt: string;
  /** Optional process identity (Linux), so a stale owner is told apart from a reused pid. */
  readonly hostname?: string;
  readonly bootId?: string;
  readonly pidNamespace?: string;
  readonly startTicks?: number;
};

export type OwnerProcessState = "live" | "dead" | "unknown";

/** What this machine can tell about one owner's process; injected in tests. */
export interface ProcessProbe {
  readonly hostname: string;
  readonly bootId: string | undefined;
  readonly pidNamespace: string | undefined;
  readonly signal: (pid: number) => OwnerProcessState;
  /** Start time of the owner's pid as read just before judging, if readable. */
  readonly startTicks: (pid: number) => number | undefined;
}

const readTrimmed = async (file: string): Promise<string | undefined> =>
  (await fs.readFile(file, "utf8").catch(() => "")).trim() || undefined;

/** Start time in clock ticks since boot: field 22 of /proc/<pid>/stat, global across namespaces. */
export function parseStartTicks(stat: string | undefined): number | undefined {
  const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(fields?.[19]);
  return stat && Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : undefined;
}

const linuxStartTicks = async (pid: number | "self") =>
  parseStartTicks(await readTrimmed(`/proc/${pid}/stat`));

const linuxPidNamespace = () => fs.readlink("/proc/self/ns/pid").catch(() => undefined);

function signalState(pid: number): OwnerProcessState {
  try {
    process.kill(pid, 0);
    return "live";
  } catch (cause) {
    return errnoCode(cause) === "ESRCH" ? "dead" : "unknown";
  }
}

/** Reads this machine's identity and, for `ownerPid`, that process's start time. */
async function systemProbe(ownerPid?: number): Promise<ProcessProbe> {
  if (process.platform !== "linux")
    return {
      hostname: hostname(),
      bootId: undefined,
      pidNamespace: undefined,
      signal: signalState,
      startTicks: () => undefined,
    };
  const [bootId, pidNamespace, ownerTicks] = await Promise.all([
    readTrimmed("/proc/sys/kernel/random/boot_id"),
    linuxPidNamespace(),
    ownerPid === undefined ? undefined : linuxStartTicks(ownerPid),
  ]);
  return {
    hostname: hostname(),
    bootId,
    pidNamespace,
    signal: signalState,
    startTicks: (pid) => (pid === ownerPid ? ownerTicks : undefined),
  };
}

/**
 * Whether a lock owner is still running. Only provable cases count as dead: a different boot of
 * this same host, or a pid in our own namespace now held by a process that started at another
 * time. An owner in another pid namespace or on another host cannot be seen from here, so it
 * keeps the plain signal check (callers treat anything but "dead" as locked).
 */
export function judgeOwnerProcess(
  owner: DatabaseLifecycleLockOwner,
  probe: ProcessProbe,
): OwnerProcessState {
  const sameHost = owner.hostname !== undefined && owner.hostname === probe.hostname;
  if (sameHost && owner.bootId && probe.bootId && owner.bootId !== probe.bootId) return "dead";
  const state = probe.signal(owner.pid);
  if (state !== "live" || owner.startTicks === undefined || !owner.pidNamespace) return state;
  if (!sameHost || owner.pidNamespace !== probe.pidNamespace) return state;
  if (probe.bootId && owner.bootId !== probe.bootId) return state;
  const ticks = probe.startTicks(owner.pid);
  return ticks !== undefined && ticks !== owner.startTicks ? "dead" : state;
}

async function newOwner(): Promise<DatabaseLifecycleLockOwner> {
  const probe = await systemProbe();
  const startTicks = process.platform === "linux" ? await linuxStartTicks("self") : undefined;
  return {
    pid: process.pid,
    token: randomUUID(),
    createdAt: new Date().toISOString(),
    hostname: probe.hostname,
    ...(probe.bootId ? { bootId: probe.bootId } : {}),
    ...(probe.pidNamespace ? { pidNamespace: probe.pidNamespace } : {}),
    ...(startTicks !== undefined ? { startTicks } : {}),
  };
}

export type DatabaseLifecycleLock = {
  readonly dbPath: string;
  readonly lockPath: string;
  readonly owner: DatabaseLifecycleLockOwner;
};

export class DatabaseLifecycleLockedError extends Error {
  readonly _tag = "DatabaseLifecycleLockedError";

  constructor(
    readonly dbPath: string,
    readonly lockPath: string,
    detail: string,
  ) {
    super(`Database lifecycle is locked for ${dbPath}: ${detail} (${lockPath})`);
    this.name = "DatabaseLifecycleLockedError";
  }
}

function errnoCode(cause: unknown): string | undefined {
  return (cause as NodeJS.ErrnoException | undefined)?.code;
}

async function canonicalDatabasePath(dbPath: string): Promise<string> {
  const directoryPath = path.dirname(dbPath);
  await fs.mkdir(directoryPath, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const directoryStat = await fs.lstat(directoryPath);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error(`Database parent path is not a real directory: ${directoryPath}`);
  }
  if (supportsPosixPermissions() && (directoryStat.mode & 0o022) !== 0) {
    throw new Error(`Database parent directory is group/other writable: ${directoryPath}`);
  }
  return path.join(await fs.realpath(directoryPath), path.basename(dbPath));
}

async function readOwner(lockPath: string): Promise<DatabaseLifecycleLockOwner> {
  const lockStat = await fs.lstat(lockPath);
  if (!lockStat.isDirectory() || lockStat.isSymbolicLink()) {
    throw new Error("lock path is not a real directory");
  }
  const ownerPath = path.join(lockPath, OWNER_FILE_NAME);
  const ownerPathStat = await fs.lstat(ownerPath);
  if (!ownerPathStat.isFile() || ownerPathStat.isSymbolicLink()) {
    throw new Error("lock owner is not a real regular file");
  }
  const flags =
    process.platform === "win32"
      ? fsConstants.O_RDONLY
      : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
  const handle = await fs.open(ownerPath, flags);
  let text: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("lock owner is not a regular file");
    if (
      process.platform !== "win32" &&
      (stat.dev !== ownerPathStat.dev || stat.ino !== ownerPathStat.ino)
    ) {
      throw new Error("lock owner identity changed while it was opened");
    }
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  const owner = JSON.parse(text) as Partial<DatabaseLifecycleLockOwner>;
  if (
    !Number.isSafeInteger(owner.pid) ||
    owner.pid! <= 0 ||
    typeof owner.token !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(owner.token) ||
    typeof owner.createdAt !== "string" ||
    (owner.hostname !== undefined && typeof owner.hostname !== "string") ||
    (owner.bootId !== undefined && typeof owner.bootId !== "string") ||
    (owner.pidNamespace !== undefined && typeof owner.pidNamespace !== "string") ||
    (owner.startTicks !== undefined &&
      (!Number.isSafeInteger(owner.startTicks) || owner.startTicks < 0))
  ) {
    throw new Error("lock owner metadata is invalid");
  }
  return owner as DatabaseLifecycleLockOwner;
}

const ownerProcessState = async (owner: DatabaseLifecycleLockOwner) =>
  judgeOwnerProcess(owner, await systemProbe(owner.pid));

async function writeOwner(lockPath: string, owner: DatabaseLifecycleLockOwner): Promise<void> {
  if (process.platform !== "win32") await fs.chmod(lockPath, PRIVATE_DIRECTORY_MODE);
  const ownerPath = path.join(lockPath, OWNER_FILE_NAME);
  const handle = await fs.open(ownerPath, "wx", PRIVATE_FILE_MODE);
  try {
    if (process.platform !== "win32") await handle.chmod(PRIVATE_FILE_MODE);
    await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectoryEntry(lockPath);
}

async function prepareOwnedDirectory(
  lockPath: string,
  owner: DatabaseLifecycleLockOwner,
): Promise<string> {
  const stagingPath = `${lockPath}.acquiring.${owner.pid}.${owner.token}`;
  await fs.mkdir(stagingPath, { mode: PRIVATE_DIRECTORY_MODE });
  try {
    await writeOwner(stagingPath, owner);
    await syncDirectoryEntry(path.dirname(lockPath));
    return stagingPath;
  } catch (cause) {
    await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (cause) {
    if (errnoCode(cause) === "ENOENT") return false;
    throw cause;
  }
}

async function removeEmptyLockDirectory(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(targetPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const entries = await fs.readdir(targetPath, { withFileTypes: true });
    if (entries.length === 1 && entries[0]?.name === ".DS_Store" && entries[0].isFile()) {
      // Finder metadata is not ownership. A directory containing only this
      // file must recover just like an empty abandoned lock directory.
      await fs.unlink(path.join(targetPath, ".DS_Store"));
    } else if (entries.length !== 0) {
      return false;
    }
    // Never recursively remove an unowned path. Owners publish a complete,
    // nonempty directory atomically, so rmdir refuses if another contender
    // has already published its owner.json. It also refuses directory links.
    await fs.rmdir(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isDirectoryRenameContention(cause: unknown): boolean {
  const code = errnoCode(cause);
  return code === "EEXIST" || code === "ENOTEMPTY";
}

async function tryPublishOwnedDirectory(
  targetPath: string,
  owner: DatabaseLifecycleLockOwner,
): Promise<boolean> {
  const stagingPath = await prepareOwnedDirectory(targetPath, owner);
  let published = false;
  try {
    await fs.rename(stagingPath, targetPath);
    published = true;
  } catch (cause) {
    // A competing owner can release after rename rejects, before lstat observes it.
    if (!isDirectoryRenameContention(cause) && !(await pathExists(targetPath))) throw cause;
    if (await removeEmptyLockDirectory(targetPath)) {
      try {
        await fs.rename(stagingPath, targetPath);
        published = true;
      } catch (retryCause) {
        if (!isDirectoryRenameContention(retryCause) && !(await pathExists(targetPath))) {
          throw retryCause;
        }
      }
    }
  } finally {
    if (!published) {
      await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  if (!published) return false;
  try {
    await syncDirectoryEntry(path.dirname(targetPath));
    return true;
  } catch (cause) {
    await fs.rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

type ReaperGuard = {
  readonly path: string;
  readonly owner: DatabaseLifecycleLockOwner;
  readonly retiredPaths: ReadonlyArray<string>;
};

async function acquireReaperGuard(dbPath: string, lockPath: string): Promise<ReaperGuard> {
  const reaperPath = `${lockPath}.reaper`;
  const retiredPaths: string[] = [];

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const owner = await newOwner();
    if (await tryPublishOwnedDirectory(reaperPath, owner)) {
      return { path: reaperPath, owner, retiredPaths };
    }

    let existingOwner: DatabaseLifecycleLockOwner;
    try {
      existingOwner = await readOwner(reaperPath);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new DatabaseLifecycleLockedError(
        dbPath,
        lockPath,
        `stale-lock recovery owner is unknown: ${detail}`,
      );
    }
    const state = await ownerProcessState(existingOwner);
    if (state !== "dead") {
      throw new DatabaseLifecycleLockedError(
        dbPath,
        lockPath,
        `stale-lock recovery owner pid ${existingOwner.pid} is ${state}`,
      );
    }
    if (attempt > 0) {
      throw new DatabaseLifecycleLockedError(
        dbPath,
        lockPath,
        "dead stale-lock recovery owner could not be replaced safely",
      );
    }

    const retiredPath = `${reaperPath}.retired.${existingOwner.token}`;
    try {
      const currentOwner = await readOwner(reaperPath);
      if (
        currentOwner.token !== existingOwner.token ||
        (await ownerProcessState(currentOwner)) !== "dead"
      ) {
        throw new DatabaseLifecycleLockedError(
          dbPath,
          lockPath,
          "stale-lock recovery ownership changed during takeover",
        );
      }
      await fs.rename(reaperPath, retiredPath);
      await syncDirectoryEntry(path.dirname(reaperPath));
      retiredPaths.push(retiredPath);
    } catch (cause) {
      if (cause instanceof DatabaseLifecycleLockedError) throw cause;
      throw new DatabaseLifecycleLockedError(
        dbPath,
        lockPath,
        "dead stale-lock recovery owner could not be retired safely",
      );
    }
  }

  throw new DatabaseLifecycleLockedError(dbPath, lockPath, "stale-lock recovery failed");
}

async function releaseReaperGuard(dbPath: string, lockPath: string, guard: ReaperGuard) {
  const owner = await readOwner(guard.path);
  if (owner.token !== guard.owner.token || owner.pid !== guard.owner.pid) {
    throw new DatabaseLifecycleLockedError(
      dbPath,
      lockPath,
      "refusing to release stale-lock recovery owned by another process or token",
    );
  }
  const releasedPath = `${guard.path}.released.${guard.owner.token}.${randomUUID()}`;
  await fs.rename(guard.path, releasedPath);
  await syncDirectoryEntry(path.dirname(guard.path));
  await fs.rm(releasedPath, { recursive: true, force: true });
  for (const retiredPath of guard.retiredPaths) {
    await fs.rm(retiredPath, { recursive: true, force: true });
  }
  await syncDirectoryEntry(path.dirname(guard.path));
}

async function reapDeadOwner(
  dbPath: string,
  lockPath: string,
  observedOwner: DatabaseLifecycleLockOwner,
): Promise<void> {
  const guard = await acquireReaperGuard(dbPath, lockPath);

  try {
    let currentOwner: DatabaseLifecycleLockOwner;
    try {
      currentOwner = await readOwner(lockPath);
    } catch (cause) {
      // Another reaper may have retired this exact stale lock immediately
      // before we acquired the guard. Restart acquisition against current state.
      if (errnoCode(cause) === "ENOENT") return;
      throw cause;
    }
    if (
      currentOwner.token !== observedOwner.token ||
      (await ownerProcessState(currentOwner)) !== "dead"
    ) {
      throw new DatabaseLifecycleLockedError(
        dbPath,
        lockPath,
        "lock ownership changed while stale recovery was starting",
      );
    }
    const stalePath = `${lockPath}.stale.${observedOwner.token}.${randomUUID()}`;
    await fs.rename(lockPath, stalePath);
    await syncDirectoryEntry(path.dirname(lockPath));
    await fs.rm(stalePath, { recursive: true, force: true });
    await syncDirectoryEntry(path.dirname(lockPath));
  } finally {
    await releaseReaperGuard(dbPath, lockPath, guard);
  }
}

async function acquire(dbPath: string): Promise<DatabaseLifecycleLock> {
  const canonicalDbPath = await canonicalDatabasePath(dbPath);
  const lockPath = `${canonicalDbPath}.lifecycle-lock`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const owner = await newOwner();
    const published = await tryPublishOwnedDirectory(lockPath, owner);

    if (!published) {
      let existingOwner: DatabaseLifecycleLockOwner;
      try {
        existingOwner = await readOwner(lockPath);
      } catch (ownerCause) {
        const detail = ownerCause instanceof Error ? ownerCause.message : String(ownerCause);
        throw new DatabaseLifecycleLockedError(
          canonicalDbPath,
          lockPath,
          `owner is live or unknown: ${detail}`,
        );
      }
      const state = await ownerProcessState(existingOwner);
      if (state !== "dead") {
        throw new DatabaseLifecycleLockedError(
          canonicalDbPath,
          lockPath,
          `owner pid ${existingOwner.pid} is ${state}`,
        );
      }
      if (attempt > 0) {
        throw new DatabaseLifecycleLockedError(
          canonicalDbPath,
          lockPath,
          "dead owner could not be recovered safely",
        );
      }
      await reapDeadOwner(canonicalDbPath, lockPath, existingOwner);
      continue;
    }

    return { dbPath: canonicalDbPath, lockPath, owner };
  }
  throw new DatabaseLifecycleLockedError(canonicalDbPath, lockPath, "acquisition failed");
}

async function release(lock: DatabaseLifecycleLock): Promise<void> {
  let owner: DatabaseLifecycleLockOwner;
  try {
    owner = await readOwner(lock.lockPath);
  } catch (cause) {
    if (errnoCode(cause) === "ENOENT") return;
    throw cause;
  }
  if (owner.token !== lock.owner.token || owner.pid !== lock.owner.pid) {
    throw new DatabaseLifecycleLockedError(
      lock.dbPath,
      lock.lockPath,
      "refusing to release a lock owned by another process or token",
    );
  }
  const releasedPath = `${lock.lockPath}.released.${lock.owner.token}.${randomUUID()}`;
  await fs.rename(lock.lockPath, releasedPath);
  await syncDirectoryEntry(path.dirname(lock.lockPath));
  await fs.rm(releasedPath, { recursive: true, force: true });
  await syncDirectoryEntry(path.dirname(lock.lockPath));
}

const attemptPromise = <A>(action: () => Promise<A>) =>
  Effect.tryPromise({ try: action, catch: (cause) => cause });

export const acquireDatabaseLifecycleLock = (dbPath: string) =>
  attemptPromise(() => acquire(dbPath));

export const releaseDatabaseLifecycleLock = (lock: DatabaseLifecycleLock) =>
  attemptPromise(() => release(lock));

export const withDatabaseLifecycleLock = <A, E, R>(dbPath: string, use: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    acquireDatabaseLifecycleLock(dbPath),
    () => use,
    releaseDatabaseLifecycleLock,
  );
