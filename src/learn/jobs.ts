import { basename } from "node:path";
import { loadSettings } from "../config";
import { getProject, listProjects, mutateProject } from "../store/projects";
import { studyReferenceVideo } from "./study";

export type StudyJobStatus = "running" | "done" | "failed";

export type StudyJob = {
  id: string;
  projectId: string;
  kind: "study";
  status: StudyJobStatus;
  percent: number;
  label: string;
  startedAt: string;
  updatedAt: string;
  /** 离开 running 的时刻，用于冻结面板上的「耗时」；running 时不填。 */
  finishedAt?: string;
  /** 用于同源续跑与重复提交判断；不是项目内素材路径。 */
  sourcePath: string;
  sourceName: string;
  shotCount?: number;
  warning?: string;
  error?: string;
};

export type StartStudyJobOptions = {
  projectId: string;
  sourcePath: string;
  focus?: string;
  maxShots?: number;
  force?: boolean;
};

const jobs = new Map<string, StudyJob>();
const subscribers = new Map<string, Set<(job: StudyJob) => void>>();
let terminalHook: ((job: StudyJob) => void) | undefined;

const TERMINAL_TTL_MS = 60 * 60 * 1000;
const TERMINAL_MAX_PER_PROJECT = 5;

function now() {
  return new Date().toISOString();
}

function pruneJobs() {
  const nowMs = Date.now();
  for (const [id, job] of jobs) {
    if (job.status === "running") continue;
    const at = Date.parse(job.updatedAt);
    if (!Number.isFinite(at) || nowMs - at > TERMINAL_TTL_MS) jobs.delete(id);
  }
  const perProject = new Map<string, StudyJob[]>();
  for (const job of jobs.values()) {
    if (job.status === "running") continue;
    const list = perProject.get(job.projectId) ?? [];
    list.push(job);
    perProject.set(job.projectId, list);
  }
  for (const list of perProject.values()) {
    list.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    for (const job of list.slice(TERMINAL_MAX_PER_PROJECT)) jobs.delete(job.id);
  }
}

function broadcast(job: StudyJob) {
  for (const send of subscribers.get(job.projectId) ?? []) {
    try {
      send(job);
    } catch {
      // 断开的订阅由 jobs SSE 自己的 cancel 清理。
    }
  }
}

function patch(job: StudyJob, changes: Partial<StudyJob>) {
  const previous = job.status;
  const updatedAt = now();
  Object.assign(job, changes, { updatedAt });
  if (job.status === "running") job.finishedAt = undefined;
  else if (previous === "running") job.finishedAt = updatedAt;
  job.finishedAt ??= updatedAt;
  broadcast(job);
  if (previous === "running" && job.status !== "running") {
    try {
      terminalHook?.(job);
    } catch {
      // 通知失败不覆盖学习结果，project.json 已有最终状态。
    }
  }
  return job;
}

export function setStudyTerminalHook(hook: ((job: StudyJob) => void) | undefined) {
  terminalHook = hook;
}

export function subscribeStudyJobs(projectId: string, send: (job: StudyJob) => void) {
  const set = subscribers.get(projectId) ?? new Set();
  set.add(send);
  subscribers.set(projectId, set);
  return () => {
    set.delete(send);
    if (!set.size) subscribers.delete(projectId);
  };
}

export function listStudyJobs(projectId: string): StudyJob[] {
  pruneJobs();
  return [...jobs.values()]
    .filter(job => job.projectId === projectId)
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

export function activeStudyJob(projectId: string) {
  return listStudyJobs(projectId).find(job => job.status === "running");
}

export function clearStudyJobsForProject(projectId: string) {
  for (const [id, job] of jobs) {
    if (job.projectId === projectId) jobs.delete(id);
  }
  subscribers.delete(projectId);
}

export function startStudyJob(options: StartStudyJobOptions): StudyJob {
  const existing = activeStudyJob(options.projectId);
  if (existing) {
    if (existing.sourcePath !== options.sourcePath) {
      throw new Error(`该项目正在学习另一份参考片（${existing.sourceName}），请等完成后再发起新学习`);
    }
    return existing;
  }
  const job: StudyJob = {
    id: `study_${crypto.randomUUID().slice(0, 8)}`,
    projectId: options.projectId,
    kind: "study",
    status: "running",
    percent: 0,
    label: "准备学习",
    startedAt: now(),
    updatedAt: now(),
    sourcePath: options.sourcePath,
    sourceName: basename(options.sourcePath),
  };
  jobs.set(job.id, job);
  broadcast(job);
  void run(job, options);
  return job;
}

async function run(job: StudyJob, options: StartStudyJobOptions) {
  // 与聊天 HTTP 生命周期解耦：刷新或关闭页面不会 abort 学习。
  const abort = new AbortController();
  try {
    const [settings, project] = await Promise.all([
      loadSettings(),
      getProject(options.projectId),
    ]);
    const result = await studyReferenceVideo({
      project,
      settings,
      sourcePath: options.sourcePath,
      focus: options.focus,
      maxShots: options.maxShots,
      force: options.force,
      signal: abort.signal,
      onProgress: (percent, label) => patch(job, { percent, label }),
    });
    patch(job, {
      status: "done",
      percent: 100,
      label: result.annotationFailures?.length ? `学习完成，${result.annotationFailures.length} 个镜头待补标` : "学习完成",
      shotCount: result.manifest.shots.length,
      warning: result.warning,
    });
  } catch (error) {
    patch(job, {
      status: "failed",
      label: "学习失败",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * 服务重启无法恢复进程内 VLM 请求；保留已完成切片和逐镜标注，标成可同源续跑。
 * 回填一条失败任务，避免重启后面板空白、用户以为任务凭空消失。
 */
export async function reconcileStaleStudyJobs() {
  const repaired: string[] = [];
  for (const summary of await listProjects()) {
    await mutateProject(summary.id, project => {
      if (!["slicing", "annotating", "distilling"].includes(project.learning.status)) return false;
      project.learning.status = "failed";
      project.learning.error = "服务重启中断了学习；已完成切片与标注仍保留，同源重试会续跑。";
      project.learning.updatedAt = now();
      const job: StudyJob = {
        id: `study_${crypto.randomUUID().slice(0, 8)}`,
        projectId: project.id,
        kind: "study",
        status: "failed",
        percent: 0,
        label: "服务重启，学习中断",
        startedAt: project.learning.updatedAt,
        updatedAt: project.learning.updatedAt,
        finishedAt: project.learning.updatedAt,
        sourcePath: project.learning.source ?? "",
        sourceName: basename(project.learning.source ?? "参考片"),
        shotCount: project.learning.shotCount,
        error: project.learning.error,
      };
      jobs.set(job.id, job);
      repaired.push(project.id);
    });
  }
  return repaired;
}
