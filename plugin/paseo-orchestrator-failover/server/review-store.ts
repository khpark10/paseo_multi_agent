import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export type Plan = {
  task: string;
  request: string;
  requirements: string[];
  kind: "report" | "merge";
  target: string;
};

type Review = { revision: string; passed: boolean; evidence: string; reviewer: string };
type Progress = { ready: boolean; note: string; worker: string };
type Task = {
  plan: Plan;
  workspace: string;
  target: string;
  baseline: string | null;
  progress: Record<string, Progress>;
  reviews: Record<string, Review>;
  publishing?: string;
  released?: string;
};

function digest(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["--no-replace-objects", "-C", cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  }).trim();
}

function atomicWrite(file: string, bytes: Buffer | string) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), ".paseo-" + randomUUID() + ".tmp");
  try {
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600, flush: true });
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

function checkedPath(root: string, relative: string, allowRoot = false) {
  if (allowRoot && relative === ".") return root;
  let path = root;
  for (const part of relative.split(/[\\/]/)) {
    if (!part || part.startsWith(".") || /[<>:"|?*\x00-\x1f]|[ .]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) {
      throw new Error("워크스페이스 안의 일반 상대 경로를 지정하세요.");
    }
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("심볼릭 링크를 가리키는 대상 경로입니다.");
    }
  }
  return path;
}

function fileBytes(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("일반 파일이 필요합니다: " + file);
  return readFileSync(file);
}

function fileVersion(file: string) {
  const bytes = fileBytes(file);
  return bytes === null ? null : digest(bytes);
}

function gitMain(repo: string) {
  if (git(repo, "symbolic-ref", "--quiet", "HEAD") !== "refs/heads/main" ||
      realpathSync(git(repo, "rev-parse", "--show-toplevel")) !== realpathSync(repo)) {
    throw new Error("main이 체크아웃된 저장소 루트를 지정하세요.");
  }
  return git(repo, "rev-parse", "--verify", "refs/heads/main");
}

function clean(repo: string) {
  return git(repo, "status", "--porcelain=v1", "--untracked-files=all") === "";
}

export function ownerDirectory(owner: string) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return resolve(home, "review-tasks", digest(owner));
}

export function taskNames(owner: string) {
  if (!existsSync(ownerDirectory(owner))) return [];
  return readdirSync(ownerDirectory(owner)).filter(name =>
    name.startsWith("task-") && existsSync(join(ownerDirectory(owner), name, "state.json"))
  ).map(name => name.slice(5));
}

// A daemon has one plugin instance. Operations below are synchronous so two tool calls
// cannot interleave their read / validate / write sections. Each saved state is atomic.
export class ReviewTask {
  readonly dir: string;
  readonly work: string;
  private readonly file: string;

  constructor(owner: string, task: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(task)) throw new Error("잘못된 과제 ID");
    this.dir = join(ownerDirectory(owner), "task-" + task);
    this.file = join(this.dir, "state.json");
    this.work = join(this.dir, "draft");
  }

  private read(): Task {
    return JSON.parse(readFileSync(this.file, "utf8"));
  }

  private save(state: Task) {
    atomicWrite(this.file, JSON.stringify(state, null, 2));
  }

  open(cwd: string, plan: Plan) {
    const workspace = realpathSync(cwd);
    const target = checkedPath(workspace, plan.target, plan.kind === "merge");
    if (existsSync(this.file)) {
      const saved = this.read();
      if (saved.workspace !== workspace || JSON.stringify(saved.plan) !== JSON.stringify(plan)) {
        throw new Error("이 ID에는 이미 다른 원요청 또는 수용 기준이 등록되어 있습니다.");
      }
      if (saved.released) return this.status();
    } else {
      if (!plan.request.trim() || !plan.requirements.length ||
          plan.requirements.some(r => !r.trim()) || new Set(plan.requirements).size !== plan.requirements.length) {
        throw new Error("원요청과 중복 없는 수용 기준이 필요합니다.");
      }
      const baseline = plan.kind === "merge" ? gitMain(target) : fileVersion(target);
      this.save({ workspace, target, baseline, plan, reviews: {}, progress: {} });
    }
    if (!existsSync(this.work)) {
      if (plan.kind === "merge") {
        git(target, "worktree", "add", "--detach", this.work, this.read().baseline!);
      } else {
        mkdirSync(this.work, { recursive: true });
      }
    }
    return this.status();
  }

  private draftFile(s: Task) {
    return join(this.work, basename(s.target));
  }

  private snapshot(s: Task): { revision: string | null; bytes?: Buffer } {
    const target = checkedPath(s.workspace, s.plan.target, s.plan.kind === "merge");
    if (s.plan.kind === "report") {
      const bytes = fileBytes(this.draftFile(s));
      return bytes?.length ? { revision: digest(bytes), bytes } : { revision: null };
    }
    if (!existsSync(join(this.work, ".git")) || !clean(this.work)) return { revision: null };
    const head = git(this.work, "rev-parse", "HEAD");
    const main = gitMain(target);
    if (main === head) return { revision: null };
    if (git(this.work, "merge-base", main, head) !== main) return { revision: null };
    return { revision: main + ".." + head };
  }

  private settle(s: Task) {
    if (!s.publishing) return;
    const target = checkedPath(s.workspace, s.plan.target, s.plan.kind === "merge");
    const applied = s.plan.kind === "report"
      ? fileVersion(target) === s.publishing
      : gitMain(target) === s.publishing.split("..")[1];
    if (applied) {
      s.released = s.publishing;
      delete s.publishing;
      this.save(s);
    }
  }

  status() {
    const s = this.read();
    try {
      this.settle(s);
      return this.describe(s, s.released ?? this.snapshot(s).revision);
    } catch (error) {
      // Keep the handoff readable while the checkout is unavailable.
      return { ...this.describe(s, null), unavailable: String(error) };
    }
  }

  private describe(s: Task, revision: string | null) {
    return {
      task: s.plan.task, request: s.plan.request, kind: s.plan.kind, target: s.target,
      draft: s.plan.kind === "report" ? this.draftFile(s) : this.work,
      workspace: s.workspace, workdir: this.work, revision, released: s.released ?? null,
      requirements: s.plan.requirements.map((text, i) => {
        const id = String(i + 1);
        const review = s.reviews[id];
        return { id, text, progress: s.progress[id] ?? null,
          review: review && review.revision === revision ? review : null };
      }),
    };
  }

  private item(id: string) {
    const s = this.read();
    this.settle(s);
    if (s.released) throw new Error("이미 최종 반영된 과제입니다.");
    if (!/^[1-9]\d*$/.test(id) || Number(id) > s.plan.requirements.length) throw new Error("알 수 없는 요구사항 ID");
    return s;
  }

  checkpoint(id: string, progress: Progress) {
    const s = this.item(id);
    s.progress[id] = progress;
    delete s.reviews[id];
    this.save(s);
    return this.status();
  }

  review(id: string, review: Review) {
    const s = this.item(id);
    if (!review.evidence.trim() || this.snapshot(s).revision !== review.revision) {
      throw new Error("현재 후보 버전과 독립 검수 근거가 필요합니다.");
    }
    s.reviews[id] = review;
    this.save(s);
    return this.describe(s, review.revision);
  }

  release(revision: string) {
    const s = this.read();
    this.settle(s);
    if (s.released === revision) return this.status();
    if (s.released) throw new Error("이미 다른 버전을 최종 반영했습니다.");
    const snap = this.snapshot(s);
    if (snap.revision !== revision || !s.plan.requirements.every((_, i) => {
      const review = s.reviews[String(i + 1)];
      return review?.passed && review.revision === revision && review.evidence.trim();
    })) throw new Error("현재 버전의 모든 요구사항에 검수 통과 기록이 필요합니다.");

    if (s.plan.kind === "report") {
      if (fileVersion(s.target) !== s.baseline) throw new Error("최종 경로의 기존 파일이 변경되었습니다.");
    } else if (!clean(s.target)) {
      throw new Error("main 작업 공간에 미저장 변경이 있습니다.");
    }
    s.publishing = revision;
    this.save(s);
    if (s.plan.kind === "report") {
      atomicWrite(s.target, snap.bytes!);
    } else {
      git(s.target, "merge", "--ff-only", revision.split("..")[1]);
    }
    this.settle(s);
    if (!s.released) throw new Error("최종 반영 결과를 확인하지 못했습니다.");
    return this.status();
  }
}
