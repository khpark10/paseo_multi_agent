import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ReviewTask } from "../../plugin/paseo-orchestrator-failover/server/review-store.ts";

const moduleUrl = new URL("../../plugin/paseo-orchestrator-failover/server/review-store.ts", import.meta.url);
function fixture(t, kind = "report", existingReport = false) {
  const root = mkdtempSync(join(tmpdir(), "paseo-review-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const oldHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = join(root, "state");
  t.after(() => {
    if (oldHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = oldHome;
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  function git(cwd, ...args) {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
  }
  const target = join(workspace, "report.md");
  if (existingReport) writeFileSync(target, "previous publication");
  if (kind === "merge") {
    git(workspace, "init", "-b", "main");
    git(workspace, "config", "user.name", "Test");
    git(workspace, "config", "user.email", "test@example.invalid");
    git(workspace, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Initial");
  }
  const task = new ReviewTask("owner", "example");
  const plan = { task: "example", request: "Cover inventory and totals.", requirements: ["inventory", "totals"],
    kind, target: kind === "report" ? "report.md" : "." };
  const state = task.open(workspace, plan);
  return { root, workspace, task, plan, state, target, git };
}

function approve(task, id, revision, passed = true) {
  return task.review(id, { reviewer: "orchestrator", passed, revision, evidence: "Compared item " + id + " to the fixture." });
}

// A real subprocess disappears without running the rest of its task.
function interrupted(code, args, exitCode) {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code, moduleUrl.href, ...args], {
    encoding: "utf8", windowsHide: true,
  });
  assert.equal(run.status, exitCode, run.stderr);
}

test("A가 초안 작성 중 종료되면 B가 초안과 남은 항목을 받고 부분 검수로는 게시할 수 없다", t => {
  const { task, state, target } = fixture(t);
  interrupted(`
    const { ReviewTask } = await import(process.argv[1]);
    const { writeFileSync } = await import("node:fs");
    const a = new ReviewTask("owner", "example");
    writeFileSync(a.status().draft, "inventory");
    a.checkpoint("1", { ready: true, note: "inventory written; totals pending", worker: "A" });
    process.exit(73);
  `, [], 73);
  assert.equal(existsSync(target), false);
  const b = new ReviewTask("owner", "example");
  const resumed = b.status();
  assert.equal(resumed.request, "Cover inventory and totals.");
  assert.equal(readFileSync(resumed.draft, "utf8"), "inventory");
  assert.equal(resumed.requirements[0].progress.worker, "A");
  assert.equal(resumed.requirements[1].progress, null);
  approve(task, "1", resumed.revision);
  assert.throws(() => task.release(resumed.revision), /모든 요구사항/);
  writeFileSync(state.draft, "inventory and totals");
  const complete = b.status().revision;
  assert.ok(b.status().requirements.every(r => r.review === null));
  assert.throws(() => approve(b, "2", resumed.revision), /현재 후보/);
  approve(b, "1", complete);
  approve(b, "2", complete, false);
  assert.throws(() => b.release(complete), /모든 요구사항/);
  assert.equal(existsSync(target), false);
  approve(b, "2", complete);
  b.checkpoint("2", { ready: false, note: "Double-check the last row", worker: "B" });
  assert.throws(() => b.release(complete), /모든 요구사항/);
  approve(b, "2", complete);
  assert.equal(b.release(complete).released, complete);
  assert.equal(readFileSync(target, "utf8"), "inventory and totals");
  assert.equal(b.release(complete).released, complete);
});

test("검수자 종료 후 같은 버전의 검수만 재개하고, 게시 직후 종료되어도 재시도로 복구한다", t => {
  const { task, state, target } = fixture(t, "report", true);
  writeFileSync(state.draft, "complete report");
  const version = task.status().revision;
  interrupted(`
    const { ReviewTask } = await import(process.argv[1]);
    new ReviewTask("owner", "example").review("1", { reviewer: "first", revision: process.argv[2],
      passed: true, evidence: "counted inventory" });
    process.exit(74);
  `, [version], 74);
  assert.equal(task.status().requirements[0].review.reviewer, "first");
  assert.throws(() => task.release(version), /모든 요구사항/);
  assert.equal(readFileSync(target, "utf8"), "previous publication");
  approve(task, "2", version);
  interrupted(`
    const fs = (await import("node:fs")).default;
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (dest === process.argv[3]) process.exit(75);
    };
    (await import("node:module")).syncBuiltinESMExports();
    const { ReviewTask } = await import(process.argv[1]);
    new ReviewTask("owner", "example").release(process.argv[2]);
  `, [version, target], 75);
  assert.equal(readFileSync(target, "utf8"), "complete report");
  assert.equal(task.release(version).released, version);
});

test("기존 게시물의 외부 수정, 요구사항 축소, 빈 초안은 거부한다", t => {
  const { task, state, workspace, plan, target } = fixture(t, "report", true);
  assert.throws(() => task.open(workspace, { ...plan, requirements: ["inventory"] }), /다른 원요청/);
  assert.throws(() => new ReviewTask("owner", "bad").open(workspace, { ...plan, target: "../report.md" }), /상대 경로/);
  writeFileSync(state.draft, "");
  assert.equal(task.status().revision, null);
  writeFileSync(state.draft, "valid");
  const version = task.status().revision;
  approve(task, "1", version);
  approve(task, "2", version);
  writeFileSync(target, "human edit");
  assert.throws(() => task.release(version), /기존 파일/);
  assert.equal(readFileSync(target, "utf8"), "human edit");
});

test("코드 작업 트리 중단·수정·검수 반려는 main에 반영되지 않고 검수한 커밋만 병합된다", t => {
  const { task, workspace, state, git } = fixture(t, "merge");
  const candidate = state.workdir;
  const before = git(workspace, "rev-parse", "main");
  interrupted(`
    const { writeFileSync } = await import("node:fs");
    writeFileSync(process.argv[2], "draft");
    process.exit(76);
  `, [join(candidate, "result.txt")], 76);
  assert.equal(task.status().revision, null);
  assert.equal(existsSync(join(workspace, "result.txt")), false);
  const commit = message => {
    git(candidate, "add", "result.txt");
    git(candidate, "-c", "commit.gpgsign=false", "commit", "-m", message);
  };
  commit("A checkpoint");
  const partial = task.status().revision;
  approve(task, "1", partial);
  assert.throws(() => task.release(partial), /모든 요구사항/);
  writeFileSync(join(candidate, "result.txt"), "finished");
  commit("B finishes");
  const version = task.status().revision;
  assert.notEqual(version, partial);
  assert.throws(() => task.release(partial), /모든 요구사항/);
  approve(task, "1", version);
  approve(task, "2", version);
  writeFileSync(join(workspace, "uncommitted"), "outside");
  assert.throws(() => task.release(version), /main 작업/);
  assert.equal(git(workspace, "rev-parse", "HEAD"), before);
  rmSync(join(workspace, "uncommitted"));
  task.release(version);
  assert.equal(git(workspace, "rev-parse", "main"), git(candidate, "rev-parse", "HEAD"));
  assert.equal(readFileSync(join(workspace, "result.txt"), "utf8"), "finished");
  assert.equal(task.release(version).released, version);
});

test("검수 도중 main이 독립적으로 바뀌면 이전 검수로는 병합할 수 없다", t => {
  const { workspace, task, state, git } = fixture(t, "merge");
  git(state.workdir, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "candidate");
  const version = task.status().revision;
  approve(task, "1", version);
  approve(task, "2", version);
  git(workspace, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "concurrent main commit");
  const current = git(workspace, "rev-parse", "HEAD");
  assert.equal(task.status().revision, null);
  assert.throws(() => task.release(version), /모든 요구사항/);
  assert.equal(git(workspace, "rev-parse", "HEAD"), current);
});
