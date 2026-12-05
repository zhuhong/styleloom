import { loadSettings } from "../config";
import type { AgentEvent } from "../types";
import { getProject, listProjects, mutateProject } from "../store/projects";
import type { Project } from "../types";
import { generateShot, resumeShot } from "./shot";

export type RenderJobStatus = "running" | "done" | "failed" | "pending";

export type RenderJob = {
  id: string;
  projectId: string;
  kind: "render";
  shotId: string;
  status: RenderJobStatus;
  percent: number;
  label: string;
  startedAt: string;
  updatedAt: string;
  /** 离开 running 的时刻，用于冻结面板上的「耗时」；running 时不填。 */
  finishedAt?: string;
  videoId?: string;
  video?: string;
  error?: string;
};

/** 内存注册表：服务重启后丢失，靠 project.json 里的 shot 状态恢复（见 reconcileStaleJobs）。 */
const jobs = new Map<string, RenderJob>();
/** 每个项目一个订阅者集合，用于把进度推给右侧面板。 */
const subscribers = new Map<string, Set<(job: RenderJob) => void>>();
/** 项目级 Agent 事件（渲染完成唤醒等），复用 jobs SSE 推到前端对话。 */
const agentSubscribers = new Map<string, Set<(event: AgentEvent) => void>>();
/** 渲染终态钩子：由 server 注入，避免 jobs ↔ agent 循环依赖。 */
let renderTerminalHook: ((job: RenderJob) => void) | undefined;

/** 终态任务只做短暂展示（让用户能点「播放」），不长期占用内存。 */
const TERMINAL_STATUSES = new Set<RenderJobStatus>(["done", "failed"]);

/** 环境变量空字符串时 Number("") === 0，会把终态任务瞬间清光；这里必须当「未设置」处理。 */
function envPositiveInt(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw == null || !String(raw).trim()) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 终态任务保留时长：超过就清掉，数据已在 project.json 里。 */
export const TERMINAL_TTL_MS = envPositiveInt("RENDER_JOB_TTL_MS", 60 * 60 * 1000);
/** 每个项目最多保留的终态任务数，防止连跑多条时无限堆积。 */
export const TERMINAL_MAX_PER_PROJECT = envPositiveInt("RENDER_JOB_MAX_TERMINAL", 5);

/**
 * 清理终态任务，返回被清掉的 id。
 *
 * running / pending 永远不会被清：前者正在跑，后者代表已计费、待恢复的任务，
 * 清掉会让用户找不到可接回的平台任务。
 *
 * 抽成纯函数（显式传入 store 与当前时间）纯粹为了可测，不靠改环境变量或真出片。
 */
export function pruneTerminalJobs(
  store: Map<string, RenderJob>,
  nowMs: number,
  options: { ttlMs: number; maxPerProject: number },
): string[] {
  const removed: string[] = [];
  // 1) 按年龄清：跨项目生效，冷门项目的终态任务也不会常驻
  for (const [id, job] of store) {
    if (!TERMINAL_STATUSES.has(job.status)) continue;
    const at = Date.parse(job.updatedAt);
    if (!Number.isFinite(at) || nowMs - at > options.ttlMs) {
      store.delete(id);
      removed.push(id);
    }
  }
  // 2) 按项目保留最近 N 条
  const byProject = new Map<string, RenderJob[]>();
  for (const job of store.values()) {
    if (!TERMINAL_STATUSES.has(job.status)) continue;
    const list = byProject.get(job.projectId) ?? [];
    list.push(job);
    byProject.set(job.projectId, list);
  }
  for (const list of byProject.values()) {
    if (list.length <= options.maxPerProject) continue;
    // updatedAt 新的排前面，超出上限的丢掉
    list.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    for (const job of list.slice(options.maxPerProject)) {
      store.delete(job.id);
      removed.push(job.id);
    }
  }
  return removed;
}

function pruneJobs() {
  return pruneTerminalJobs(jobs, Date.now(), {
    ttlMs: TERMINAL_TTL_MS,
    maxPerProject: TERMINAL_MAX_PER_PROJECT,
  });
}
/**
 * 正在跑的 generateShot 持有的镜头快照读取器。
 * 对话旧快照可能把盘上 videoId 抹掉，重启前可用 flushLiveVideoIds 把内存里的任务 ID 写回盘。
 */
const liveShotReaders = new Map<string, () => string | undefined>();

function liveKey(projectId: string, shotId: string) {
  return `${projectId}::${shotId}`;
}

function now() {
  return new Date().toISOString();
}

function broadcast(job: RenderJob) {
  for (const send of subscribers.get(job.projectId) ?? []) {
    try {
      send(job);
    } catch {
      // 订阅者已断开，下次写会自然清理
    }
  }
}

export function broadcastProjectAgentEvent(projectId: string, event: AgentEvent) {
  for (const send of agentSubscribers.get(projectId) ?? []) {
    try {
      send(event);
    } catch {
      // 订阅者已断开
    }
  }
}

export function setRenderTerminalHook(hook: ((job: RenderJob) => void) | undefined) {
  renderTerminalHook = hook;
}

export function subscribeJobs(projectId: string, send: (job: RenderJob) => void) {
  const set = subscribers.get(projectId) ?? new Set();
  set.add(send);
  subscribers.set(projectId, set);
  return () => {
    set.delete(send);
    if (!set.size) subscribers.delete(projectId);
  };
}

export function subscribeProjectAgentEvents(projectId: string, send: (event: AgentEvent) => void) {
  const set = agentSubscribers.get(projectId) ?? new Set();
  set.add(send);
  agentSubscribers.set(projectId, set);
  return () => {
    set.delete(send);
    if (!set.size) agentSubscribers.delete(projectId);
  };
}

export function listJobs(projectId: string): RenderJob[] {
  // 读的时候顺手清理终态任务：不需要后台定时器，任何一次读取都能收敛。
  pruneJobs();
  return [...jobs.values()]
    .filter(job => job.projectId === projectId)
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

/** 项目删除时清掉内存任务与订阅，避免幽灵进度。 */
export function clearJobsForProject(projectId: string) {
  for (const [id, job] of jobs) {
    if (job.projectId === projectId) jobs.delete(id);
  }
  subscribers.delete(projectId);
  for (const key of liveShotReaders.keys()) {
    if (key.startsWith(`${projectId}::`)) liveShotReaders.delete(key);
  }
}

/**
 * 把仍在内存轮询中的 videoId 写回 project.json。
 * 用于修复「面板显示 queued、盘上却没有 videoId」的竞态，并在重启前保全已计费任务。
 */
export async function flushLiveVideoIds(projectId?: string) {
  const flushed: { projectId: string; shotId: string; videoId: string }[] = [];
  for (const [key, readVideoId] of liveShotReaders) {
    const [jobProjectId, shotId] = key.split("::");
    if (projectId && jobProjectId !== projectId) continue;
    const videoId = readVideoId()?.trim();
    if (!videoId) continue;
    await mutateProject(jobProjectId, project => {
      const shot = project.plan.find(item => item.id === shotId);
      if (!shot) return;
      if (!shot.videoId) {
        shot.videoId = videoId;
        shot.videoCreatedAt ??= now();
      }
      if (shot.status === "planned" || shot.status === "promptReady") {
        shot.status = "generating";
        shot.error = undefined;
      }
      const job = activeJobForShot(jobProjectId, shotId);
      if (job) patch(job, { videoId: shot.videoId });
      flushed.push({ projectId: jobProjectId, shotId, videoId: shot.videoId! });
    });
  }
  return flushed;
}

export function getJob(jobId: string): RenderJob | undefined {
  return jobs.get(jobId);
}

export function activeJobForShot(projectId: string, shotId: string): RenderJob | undefined {
  return listJobs(projectId).find(job => job.shotId === shotId && job.status === "running");
}

function patch(job: RenderJob, changes: Partial<RenderJob>) {
  const previous = job.status;
  const updatedAt = now();
  Object.assign(job, changes, { updatedAt });
  // running 显示「距开始多久」，离开 running 后必须冻结，否则已完成任务会随墙钟一直涨。
  // pending → running（resume）要清掉旧的 finishedAt，重新计时。
  if (job.status === "running") job.finishedAt = undefined;
  else if (previous === "running") job.finishedAt = updatedAt;
  job.finishedAt ??= updatedAt;
  broadcast(job);
  const becameTerminal = previous !== job.status
    && (job.status === "done" || job.status === "failed" || job.status === "pending");
  // pending 只有从 running 退出才算「本地放弃等待」的终态通知；reconcile 回填不重复吵醒。
  if (becameTerminal && previous === "running") {
    try {
      renderTerminalHook?.(job);
    } catch {
      // 唤醒失败不影响任务本身
    }
  }
  return job;
}

export type StartRenderJobOptions = {
  projectId: string;
  shotId: string;
  promptOverride?: string;
  durationSeconds?: number;
  experimentalDuration?: boolean;
  skillIds?: string[];
};

/**
 * 启动一个后台渲染任务并立即返回。
 *
 * 与船旧的同步实现相比，这里不再把 HTTP 请求绑在渲染上：
 * - 对话轮次提交后立刻结束，用户能继续聊；
 * - 进度通过 SSE 推到右侧面板，不占对话气泡；
 * - 服务端自己持有轮询，浏览器关掉也不会中断（这点以前会 abort 掉任务）。
 *
 * ACT: 写盘用 mutateProject（读最新 → 改 → 写），避免覆盖对话轮次刚保存的其它字段；
 * 反过来若对话轮次在任务完成后再整份保存旧快照，仍可能回退渲染结果，故约定
 * 提交任务后 Agent 不再改该镜头的字段。
 */
function register(projectId: string, shotId: string, label: string): RenderJob {
  const job: RenderJob = {
    id: `job_${crypto.randomUUID().slice(0, 8)}`,
    projectId,
    kind: "render",
    shotId,
    status: "running",
    percent: 0,
    label,
    startedAt: now(),
    updatedAt: now(),
  };
  jobs.set(job.id, job);
  broadcast(job);
  return job;
}

export function startRenderJob(options: StartRenderJobOptions): RenderJob {
  const existing = activeJobForShot(options.projectId, options.shotId);
  if (existing) return existing;
  const job = register(options.projectId, options.shotId, "准备中");
  void run(job, options);
  return job;
}

/** 从面板按钮接回 pending 任务：不新建平台任务，因此不重复计费。 */
export function startResumeJob(projectId: string, shotId: string): RenderJob {
  const existing = activeJobForShot(projectId, shotId);
  if (existing) return existing;
  // 同一镜头可能已经有一条 pending 记录。复用它，不要为每次点击新建一条，
  // 否则反复点「恢复等待」会在面板里堆出一串重复的 pending。
  const pending = listJobs(projectId).find(job => job.shotId === shotId && job.status === "pending");
  if (pending) {
    const job = patch(pending, {
      status: "running",
      percent: 0,
      label: "接回已提交任务",
      error: undefined,
      startedAt: now(),
    });
    void runResume(job);
    return job;
  }
  return startResumeJobFresh(projectId, shotId);
}

function startResumeJobFresh(projectId: string, shotId: string): RenderJob {
  const job = register(projectId, shotId, "接回已提交任务");
  void runResume(job);
  return job;
}

/**
 * 把渲染快照里「该镜头 + 新素材 + 阶段」这部分合并进盘上最新状态。
 * 只覆盖这些字段，其余（分镜表、风格圣经、其它镜头）一律以盘上为准，
 * 这样后台渲染和对话轮次并发写不会互相抹掉。
 */
async function mergeShotState(projectId: string, shotId: string, snapshot: Project) {
  const shot = snapshot.plan.find(item => item.id === shotId);
  if (!shot) return;
  await mutateProject(projectId, latest => {
    const target = latest.plan.find(item => item.id === shotId);
    if (target) {
      target.status = shot.status;
      target.video = shot.video;
      target.videoId = shot.videoId;
      target.videoCreatedAt = shot.videoCreatedAt;
      target.error = shot.error;
      target.prompt = shot.prompt;
      target.promptMode = shot.promptMode;
      target.updatedAt = shot.updatedAt;
    }
    for (const asset of snapshot.assets) {
      if (!latest.assets.some(item => item.path === asset.path)) latest.assets.push(asset);
    }
    if (shot.status === "done" && (latest.stage === "plan" || latest.stage === "study")) latest.stage = "generate";
  });
}

async function run(job: RenderJob, options: StartRenderJobOptions) {
  const abort = new AbortController();
  const key = liveKey(options.projectId, options.shotId);
  try {
    const settings = await loadSettings();
    const project = await getProject(options.projectId);
    liveShotReaders.set(key, () => project.plan.find(item => item.id === options.shotId)?.videoId);
    const result = await generateShot({
      project,
      settings,
      shotId: options.shotId,
      promptOverride: options.promptOverride,
      durationSeconds: options.durationSeconds,
      experimentalDuration: options.experimentalDuration,
      skillIds: options.skillIds,
      signal: abort.signal,
      onProgress: (percent, label) => {
        const shot = project.plan.find(item => item.id === options.shotId);
        patch(job, {
          percent,
          label,
          // 提交成功后立刻挂到 job 上，避免只在盘上有 videoId、面板/Agent 两边对不上
          ...(shot?.videoId ? { videoId: shot.videoId } : {}),
        });
      },
      persist: async snapshot => {
        await mergeShotState(job.projectId, options.shotId, snapshot);
        const shot = snapshot.plan.find(item => item.id === options.shotId);
        if (shot?.videoId) patch(job, { videoId: shot.videoId });
      },
    });
    patch(job, { status: "done", percent: 100, label: `${options.shotId} 生成完成`, video: result.video, videoId: result.videoId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 与 generateShot 的判定保持一致：已提交但本地放弃等待 → pending，可 resume。
    const latest = await getProject(job.projectId).catch(() => undefined);
    const shot = latest?.plan.find(item => item.id === options.shotId);
    const memoryVideoId = liveShotReaders.get(key)?.();
    const videoId = shot?.videoId || memoryVideoId;
    const submitted = Boolean(videoId);
    const abandoned = submitted && /仍未完成|超时|取消|aborted/i.test(message);
    if (videoId && !shot?.videoId) {
      await mutateProject(job.projectId, project => {
        const target = project.plan.find(item => item.id === options.shotId);
        if (!target) return;
        target.videoId = videoId;
        target.videoCreatedAt ??= now();
        target.status = abandoned ? "pending" : target.status;
      }).catch(() => undefined);
    }
    patch(job, {
      status: abandoned ? "pending" : "failed",
      label: abandoned ? "已提交，等待恢复" : "生成失败",
      error: message,
      videoId,
    });
  } finally {
    liveShotReaders.delete(key);
  }
}

async function runResume(job: RenderJob) {
  const abort = new AbortController();
  try {
    const settings = await loadSettings();
    const project = await getProject(job.projectId);
    const result = await resumeShot({
      project,
      settings,
      shotId: job.shotId,
      signal: abort.signal,
      onProgress: (percent, label) => patch(job, { percent, label }),
      persist: snapshot => mergeShotState(job.projectId, job.shotId, snapshot),
    });
    patch(job, {
      status: "done",
      percent: 100,
      label: `${job.shotId} 恢复完成`,
      video: result.video,
      videoId: result.videoId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const latest = await getProject(job.projectId).catch(() => undefined);
    const shot = latest?.plan.find(item => item.id === job.shotId);
    patch(job, {
      status: "failed",
      label: "恢复失败",
      error: message,
      videoId: shot?.videoId,
    });
  }
}

/**
 * 服务重启后，内存里的任务全丢，但 project.json 里可能留着渲染中的痕迹。
 * 判定依据是「有 videoId 且未 done」而不是只看 status：
 * generateShot 会先把 status 写成 generating 落盘，拿到平台任务 ID 后再写一次
 * videoId，这两次写盘之间存在窗口，重启时可能落在 status=promptReady 但
 * videoId 已存在的状态（真实踩到过）。只要拿到了 videoId 就说明已经计费，
 * 一律标 pending 让用户走 resume，不能当成没生成。
 *
 * 修正后一定要回填一条队列记录：pending 回填成「待恢复」，failed（重启时还没拿到
 * videoId）回填成「已中断」。否则重启后面板是全空的，用户看到的现象就是「任务丢了」。
 */
export async function reconcileStaleJobs() {
  const repaired: string[] = [];
  for (const summary of await listProjects()) {
    /** 本次修正过的镜头，用来回填队列，避免和下面按盘上状态回填的那一轮重复建行。 */
    const touched = new Set<string>();
    await mutateProject(summary.id, project => {
      let changed = false;
      for (const shot of project.plan) {
        if (shot.status === "done" || shot.status === "failed" || shot.status === "pending") continue;
        const unfinished = shot.status === "generating";
        if (!unfinished && !shot.videoId) continue;
        if (shot.videoId) {
          shot.status = "pending";
          shot.error = `服务重启时该镜头仍在渲染（video_id=${shot.videoId}），任务可能已在平台完成，可用 resume_shot 接回。`;
        } else {
          shot.status = "failed";
          shot.error = "服务重启时该镜头刚开始渲染，尚未拿到平台任务 ID，需要重新生成。";
        }
        shot.updatedAt = new Date().toISOString();
        changed = true;
        touched.add(shot.id);
        repaired.push(`${summary.id}/${shot.id}`);
      }
      return changed;
    });

    const project = await getProject(summary.id);
    for (const shot of project.plan) {
      // 只回填「未完成」的：pending 可恢复；failed 是重启打断的，留一行让用户知道发生过什么。
      const resumable = shot.status === "pending" && Boolean(shot.videoId);
      const interrupted = shot.status === "failed" && touched.has(shot.id);
      if (!resumable && !interrupted) continue;
      if (activeJobForShot(summary.id, shot.id)) continue;
      if ([...jobs.values()].some(job => job.projectId === summary.id && job.shotId === shot.id && job.status === shot.status)) continue;
      const job: RenderJob = {
        id: `job_${crypto.randomUUID().slice(0, 8)}`,
        projectId: summary.id,
        kind: "render",
        shotId: shot.id,
        status: resumable ? "pending" : "failed",
        percent: 0,
        label: resumable ? "已提交，等待恢复" : "服务重启，渲染中断",
        startedAt: shot.videoCreatedAt || shot.updatedAt || now(),
        updatedAt: shot.updatedAt || now(),
        finishedAt: shot.updatedAt || now(),
        videoId: shot.videoId,
        error: shot.error,
      };
      jobs.set(job.id, job);
    }
  }
  return repaired;
}

export type { AgentEvent };
