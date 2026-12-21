import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const SCRIPT = path.resolve(__dirname, "../../scripts/update-freshbos.sh");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function makeFixtures(setup: { localFile?: [string, string]; upstreamFile: [string, string] }) {
  const root = mkdtempSync(path.join(tmpdir(), "freshbos-updater-"));
  tempDirs.push(root);
  const upstream = path.join(root, "upstream");
  const local = path.join(root, "local");
  mkdirSync(upstream);
  mkdirSync(local);

  git(upstream, "init", "-b", "main");
  git(upstream, "config", "user.name", "Test User");
  git(upstream, "config", "user.email", "test@example.com");
  writeFileSync(path.join(upstream, "README.md"), "base\n");
  git(upstream, "add", ".");
  git(upstream, "commit", "-m", "base");
  const base = git(upstream, "rev-parse", "HEAD");

  writeFileSync(path.join(upstream, setup.upstreamFile[0]), setup.upstreamFile[1]);
  git(upstream, "add", ".");
  git(upstream, "commit", "-m", "upstream change");
  const target = git(upstream, "rev-parse", "HEAD");

  git(local, "init", "-b", "main");
  git(local, "config", "user.name", "Test User");
  git(local, "config", "user.email", "test@example.com");
  mkdirSync(path.join(local, ".github"), { recursive: true });
  writeFileSync(path.join(local, "README.md"), "base\n");
  writeFileSync(path.join(local, ".github/freshbos-upstream"), `${base}\n`);
  git(local, "add", ".");
  git(local, "commit", "-m", "initial copy");

  if (setup.localFile) {
    writeFileSync(path.join(local, setup.localFile[0]), setup.localFile[1]);
  }

  return { local, upstream, base, target };
}

function runUpdater(local: string, upstream: string) {
  return spawnSync("bash", [SCRIPT], {
    cwd: local,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      FRESHBOS_UPSTREAM_URL: upstream,
      FRESHBOS_UPSTREAM_BRANCH: "main",
    },
  });
}

describe("scripts/update-freshbos.sh", () => {
  it("applies the changes and records the new version in one commit", () => {
    const { local, upstream, target } = makeFixtures({
      upstreamFile: ["new-upstream.txt", "from upstream\n"],
    });

    const res = runUpdater(local, upstream);

    expect(res.status).toBe(0);
    expect(readFileSync(path.join(local, "new-upstream.txt"), "utf-8")).toBe("from upstream\n");
    expect(git(local, "show", "HEAD:.github/freshbos-upstream")).toBe(target);
    expect(git(local, "status", "--porcelain")).toBe("");
  });

  it("exits 1 without advancing the marker when git apply fails with no unmerged files", () => {
    const { local, upstream, base } = makeFixtures({
      upstreamFile: ["new-upstream.txt", "from upstream\n"],
      localFile: ["new-upstream.txt", "untracked local\n"],
    });

    const res = runUpdater(local, upstream);

    expect(res.status).toBe(1);
    expect(readFileSync(path.join(local, ".github/freshbos-upstream"), "utf-8").trim()).toBe(base);
    expect(git(local, "diff", "--cached", "--name-only")).toBe("");
    expect(res.stderr).not.toContain("conflicts with your changes");
  });

  it("exits 2 with the marker staged and lists conflicting files on a real conflict", () => {
    const { local, upstream, target } = makeFixtures({
      upstreamFile: ["README.md", "upstream line\n"],
      localFile: ["README.md", "local line\n"],
    });
    git(local, "add", "README.md");
    git(local, "commit", "-m", "local edit");

    const res = runUpdater(local, upstream);

    expect(res.status).toBe(2);
    expect(readFileSync(path.join(local, ".github/freshbos-upstream"), "utf-8").trim()).toBe(
      target,
    );
    expect(git(local, "diff", "--name-only", "--diff-filter=U")).toBe("README.md");
    expect(res.stderr).toContain("README.md");
  });

  it("exits 1 without advancing the marker when git diff fails", () => {
    const { local, upstream } = makeFixtures({
      upstreamFile: ["new-upstream.txt", "from upstream\n"],
    });
    // A recorded version this copy doesn't have.
    const missing = "1234567890abcdef1234567890abcdef12345678";
    writeFileSync(path.join(local, ".github/freshbos-upstream"), `${missing}\n`);
    git(local, "commit", "-am", "record a missing version");

    const res = runUpdater(local, upstream);

    expect(res.status).toBe(1);
    expect(readFileSync(path.join(local, ".github/freshbos-upstream"), "utf-8").trim()).toBe(
      missing,
    );
    expect(git(local, "status", "--porcelain")).toBe("");
    expect(res.stderr).toContain("Could not compute Freshbos changes.");
  });

  // A fork or clone shares history with upstream, so the script merges.
  function forkAt(upstream: string, base: string) {
    const fork = path.join(path.dirname(upstream), "fork");
    git(path.dirname(upstream), "clone", "--quiet", upstream, fork);
    git(fork, "reset", "--quiet", "--hard", base);
    git(fork, "config", "user.name", "Test User");
    git(fork, "config", "user.email", "test@example.com");
    return fork;
  }

  it("creates a merge commit titled with the short SHA on a fast-forward update", () => {
    const { upstream, base, target } = makeFixtures({
      upstreamFile: ["new-upstream.txt", "from upstream\n"],
    });
    const fork = forkAt(upstream, base);
    const short = git(upstream, "rev-parse", "--short", target);

    const res = runUpdater(fork, upstream);

    expect(res.status).toBe(0);
    expect(git(fork, "log", "-1", "--format=%s")).toBe(`Update Freshbos to ${short}`);
    expect(git(fork, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(git(fork, "rev-parse", "HEAD^2")).toBe(target);
  });

  it("exits 1 when the merge fails with no unmerged files", () => {
    const { upstream, base } = makeFixtures({
      upstreamFile: ["new-upstream.txt", "from upstream\n"],
    });
    const fork = forkAt(upstream, base);
    writeFileSync(path.join(fork, "new-upstream.txt"), "untracked local\n");

    const res = runUpdater(fork, upstream);

    expect(res.status).toBe(1);
    expect(git(fork, "rev-parse", "HEAD")).toBe(base);
    expect(res.stderr).toContain("Could not merge Freshbos");
    expect(res.stderr).not.toContain("conflicts with your changes");
  });

  it("exits 2 and lists conflicting files when the merge conflicts", () => {
    const { upstream, base } = makeFixtures({
      upstreamFile: ["README.md", "upstream line\n"],
    });
    const fork = forkAt(upstream, base);
    writeFileSync(path.join(fork, "README.md"), "local line\n");
    git(fork, "commit", "-am", "local edit");

    const res = runUpdater(fork, upstream);

    expect(res.status).toBe(2);
    expect(git(fork, "diff", "--name-only", "--diff-filter=U")).toBe("README.md");
    expect(res.stderr).toContain("conflicts with your changes in:\nREADME.md");
  });
});
