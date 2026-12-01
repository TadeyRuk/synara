// FILE: offloadGit.ts
// Purpose: Snapshot a checkout for another machine and replay what comes back.
// Safety: never moves HEAD, the index or the working tree; only creates new refs.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { runProcess } from "../processRunner.ts";

const SECRET_NAME =
  /^(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore|jks|mobileprovision)|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|credentials(\.json)?|service-account.*\.json)$/i;
const SAFE_SECRET_TEMPLATE = /^\.env\.(example|sample|template)$/i;
const ATTRIBUTION =
  /^(co-authored-by:\s*(claude|codex|cursor|copilot)\b.*|.*generated with \[?(claude code|codex).*)$/i;
export const OFFLOAD_MAX_BUNDLE_BYTES = 200 * 1024 * 1024;

export class OffloadError extends Error {}

export function looksLikeSecret(file: string): boolean {
  const name = path.posix.basename(file);
  return SECRET_NAME.test(name) && !SAFE_SECRET_TEMPLATE.test(name);
}

export function stripAttribution(message: string): string {
  const kept = message.split("\n").filter((line) => !ATTRIBUTION.test(line.trim()));
  return kept.join("\n").trim() || "Offloaded changes";
}

export async function git(
  cwd: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number } = {},
): Promise<string> {
  const result = await runProcess(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
      timeoutMs: options.timeoutMs ?? 300_000,
      maxBufferBytes: 32 * 1024 * 1024,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    },
  );
  return result.stdout;
}

const gitLine = async (...args: Parameters<typeof git>) => (await git(...args)).trim();
const nulList = (value: string) => value.split("\0").filter(Boolean);

const IDENTITY = {
  GIT_AUTHOR_NAME: "Synara Offload",
  GIT_AUTHOR_EMAIL: "offload@localhost",
  GIT_COMMITTER_NAME: "Synara Offload",
  GIT_COMMITTER_EMAIL: "offload@localhost",
};

async function hasRef(cwd: string, ref: string): Promise<boolean> {
  return git(cwd, ["rev-parse", "--verify", "--quiet", ref]).then(
    () => true,
    () => false,
  );
}

/** A commit of the files on disk, built through a throwaway index. */
async function commitWorkingTree(root: string, parent: string | null, skipSecrets: boolean) {
  const dir = await mkdtemp(path.join(tmpdir(), "synara-offload-"));
  const env = { ...IDENTITY, GIT_INDEX_FILE: path.join(dir, "index") };
  try {
    await git(root, parent ? ["read-tree", parent] : ["read-tree", "--empty"], { env });
    await git(root, ["add", "-u"], { env });
    const untracked = nulList(
      await git(root, ["ls-files", "-z", "--others", "--exclude-standard"], { env }),
    );
    const skipped = skipSecrets ? untracked.filter(looksLikeSecret) : [];
    const add = untracked.filter((file) => !skipped.includes(file));
    if (add.length)
      await git(
        root,
        ["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"],
        { env, stdin: add.join("\0") },
      );
    const entries = await git(root, ["ls-files", "-s", "-z"], { env });
    const tree = await gitLine(root, ["write-tree"], { env });
    return { tree, skipped, hasSubmodules: /(^|\0)160000 /.test(entries) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function repoRoot(cwd: string): Promise<string> {
  return gitLine(cwd, ["rev-parse", "--show-toplevel"]).catch(() => {
    throw new OffloadError("This project is not a Git repository.");
  });
}

/**
 * Sends one parentless commit, so history (and anything once committed to it) stays here.
 * `base` carries the same tree on top of HEAD and anchors the work when it returns.
 */
export async function createSnapshot(cwd: string, id: string, bundlePath: string) {
  const root = await repoRoot(cwd);
  const head = (await hasRef(root, "HEAD^{commit}"))
    ? await gitLine(root, ["rev-parse", "HEAD"])
    : null;
  const { tree, skipped, hasSubmodules } = await commitWorkingTree(root, head, true);
  if (hasSubmodules)
    throw new OffloadError("Offload does not support repositories with submodules yet.");
  const lfs = await git(root, [
    "grep",
    "-l",
    "filter=lfs",
    tree,
    "--",
    "*.gitattributes",
    ".gitattributes",
  ]).catch(() => "");
  if (lfs.trim()) throw new OffloadError("Offload does not support Git LFS repositories yet.");
  const env = IDENTITY;
  const base =
    head && (await gitLine(root, ["rev-parse", `${head}^{tree}`])) === tree
      ? head
      : await gitLine(
          root,
          [
            "commit-tree",
            tree,
            ...(head ? ["-p", head] : []),
            "-m",
            "Work in progress before offload",
          ],
          { env },
        );
  const snapshot = await gitLine(root, ["commit-tree", tree, "-m", "Offloaded snapshot"], { env });
  const prefix = `refs/synara-offload/${id}`;
  await git(root, ["update-ref", `${prefix}/base`, base, ""]);
  await git(root, ["update-ref", `${prefix}/snapshot`, snapshot, ""]);
  await git(root, ["bundle", "create", bundlePath, `${prefix}/snapshot`]);
  return { root, skipped };
}

export async function dropSnapshot(root: string, id: string): Promise<void> {
  for (const name of ["base", "snapshot"])
    await git(root, ["update-ref", "-d", `refs/synara-offload/${id}/${name}`]).catch(() => "");
}

/** Receiving side: a fresh repository in a folder that did not exist before. */
export async function unpackSnapshot(bundlePath: string, dir: string, id: string): Promise<void> {
  await git(path.dirname(dir), ["init", "-q", "-b", `offload/${id}`, dir]);
  await git(dir, [
    "-c",
    "transfer.fsckObjects=true",
    "fetch",
    "-q",
    "--no-tags",
    bundlePath,
    `refs/synara-offload/${id}/snapshot:refs/synara-offload/snapshot`,
  ]);
  await git(dir, ["config", "user.name", IDENTITY.GIT_AUTHOR_NAME]);
  await git(dir, ["config", "user.email", IDENTITY.GIT_AUTHOR_EMAIL]);
  await git(dir, ["reset", "-q", "--hard", "refs/synara-offload/snapshot"]);
}

/** Receiving side: bundle the agent's commits plus anything it left uncommitted. */
export async function exportResult(dir: string, bundlePath: string): Promise<void> {
  const head = await gitLine(dir, ["rev-parse", "HEAD"]);
  const { tree } = await commitWorkingTree(dir, head, true);
  const result =
    (await gitLine(dir, ["rev-parse", `${head}^{tree}`])) === tree
      ? head
      : await gitLine(
          dir,
          ["commit-tree", tree, "-p", head, "-m", "Uncommitted offloaded changes"],
          {
            env: IDENTITY,
          },
        );
  await git(dir, ["update-ref", "refs/synara-offload/result", result]);
  await git(dir, ["bundle", "create", bundlePath, "refs/synara-offload/result"]);
}

/** Replays returned trees on the saved base into a new branch. */
export async function importResult(root: string, id: string, bundlePath: string) {
  const prefix = `refs/synara-offload/${id}`;
  const snapshot = await gitLine(root, ["rev-parse", "--verify", `${prefix}/snapshot`]);
  const base = await gitLine(root, ["rev-parse", "--verify", `${prefix}/base`]);
  await git(root, [
    "-c",
    "transfer.fsckObjects=true",
    "-c",
    "fetch.recurseSubmodules=false",
    "fetch",
    "-q",
    "--no-tags",
    "--no-write-fetch-head",
    "--force",
    bundlePath,
    `refs/synara-offload/result:${prefix}/result`,
  ]);
  const ancestry = await git(root, [
    "merge-base",
    "--is-ancestor",
    snapshot,
    `${prefix}/result`,
  ]).then(
    () => true,
    () => false,
  );
  if (!ancestry) throw new OffloadError("The returned work does not build on what was sent.");
  const commits = (
    await gitLine(root, [
      "rev-list",
      "--reverse",
      "--first-parent",
      `${snapshot}..${prefix}/result`,
    ])
  )
    .split("\n")
    .filter(Boolean);
  let tip = base;
  for (const commit of commits) {
    const [tree, name, email, date] = (
      await gitLine(root, ["show", "-s", "--format=%T%x00%an%x00%ae%x00%aI", commit])
    ).split("\0");
    const message = await git(root, ["show", "-s", "--format=%B", commit]);
    tip = await gitLine(root, ["commit-tree", tree!, "-p", tip], {
      stdin: `${stripAttribution(message)}\n`,
      env: {
        ...IDENTITY,
        GIT_AUTHOR_NAME: name || IDENTITY.GIT_AUTHOR_NAME,
        GIT_AUTHOR_EMAIL: email || IDENTITY.GIT_AUTHOR_EMAIL,
        GIT_AUTHOR_DATE: date!,
      },
    });
  }
  // Every import gets its own branch; an existing branch is never moved.
  let branch = `offload/${id}`;
  for (let n = 2; await hasRef(root, `refs/heads/${branch}`); n += 1) branch = `offload/${id}-${n}`;
  await git(root, ["update-ref", `refs/heads/${branch}`, tip, ""]);
  return { branch, commits: commits.length };
}
