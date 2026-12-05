export type ChatAttachment = {
  path: string;
  label?: string;
  kind?: "image" | "video";
  mimeType?: string;
  size?: number;
};

export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  attachments?: ChatAttachment[];
};

export type ProjectSummary = {
  id: string;
  title: string;
  stage: string;
  shotCount: number;
  learning: string;
  createdAt?: string;
  updatedAt?: string;
};

export type StylePackSummary = {
  id: string;
  title: string;
  summary: string;
  characters: string[];
  shotCount: number;
};

export type SkillRating = "good" | "mixed" | "bad";

export type ShotSkillFeedback = {
  rating: SkillRating;
  at: string;
  count: number;
};

export type SkillSummary = {
  id: string;
  name: string;
  kind: string;
  /** 作用面：video=H3 分镜提示词，still=定妆照/场景照。 */
  appliesTo?: string[];
  status: string;
  confidence: number;
  summaryZh: string;
  instruction?: string;
  promptFragment?: string;
  applicableWhen?: string[];
  avoidWhen?: string[];
  tags?: string[];
  images?: string[];
  evidenceCount: number;
  uniqueProjects?: number;
  used: number;
  good: number;
  mixed: number;
  bad: number;
  needsFeedback?: boolean;
  source?: "local" | "public";
  lastOutcome?: {
    rating: SkillRating;
    projectId: string;
    shotId?: string;
    at: string;
  };
  updatedAt?: string;
};

export type LearningState = {
  status: string;
  warning?: string;
  error?: string;
  shotCount?: number;
  sourceDuration?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  annotationFailures?: string[];
};

export type Brief = {
  idea?: string;
  genre?: string;
  aspectRatio?: string;
  durationSeconds?: number;
  mustKeep?: string[];
  avoid?: string[];
};

export type BibleEntity = {
  id: string;
  name: string;
  descriptionZh: string;
  stillImages?: string[];
};

export type CameraMove = {
  name: string;
  descriptionZh?: string;
  promptFragment?: string;
};

export type StyleBible = {
  summary: string;
  characters?: BibleEntity[];
  locations?: BibleEntity[];
  cameraGrammar?: CameraMove[];
  rhythm?: { averageShotSeconds?: number | string };
  style?: { stylePrefix?: string };
};

export type MeasureManifest = {
  version: 1;
  createdAt: string;
  grid: { cols: number; rows: number };
  overall: {
    palette: string[];
    luma: number;
    contrast: number;
    cuts: { time: number; score: number }[];
    cutsSource: "scene" | "interval";
    durationStats: { min: number; median: number; max: number; mean: number };
    silence: { start: number; end: number }[];
    loudness?: { integrated: number; range: number };
  };
  shots: { shotId: string; palette: string[]; luma: number; contrast: number }[];
};

export type AssetRecord = {
  kind: string;
  path: string;
  label: string;
  meta?: Record<string, unknown>;
};

export type ShotVerification = {
  at: string;
  summary: string;
  differences: { aspect: string; detail: string; severity: "minor" | "major" }[];
  framePaths: string[];
};

export type PlanShot = {
  id: string;
  title: string;
  action?: string;
  durationSeconds: number;
  status: string;
  video?: string;
  prompt?: string;
  promptMode?: string;
  error?: string;
  skillIds?: string[];
  skillFeedback?: ShotSkillFeedback;
  verification?: ShotVerification;
};

export type Project = {
  id: string;
  title: string;
  stage: string;
  updatedAt: string;
  brief?: Brief;
  learning?: LearningState;
  styleBible?: StyleBible | null;
  plan?: PlanShot[];
  assets?: AssetRecord[];
};

export type ReferenceShot = {
  id: string;
  start: number;
  end: number;
  duration: number;
  keyframe: string;
  clip?: string;
  shotSize?: string;
  movement?: string;
  description?: string;
};

export type RenderJob = {
  id: string;
  kind?: "render" | "study";
  shotId?: string;
  status: string;
  percent?: number;
  label?: string;
  startedAt?: string;
  /** 离开 running 的时刻；终态用它冻结耗时。 */
  finishedAt?: string;
  sourceName?: string;
  shotCount?: number;
  warning?: string;
  videoId?: string;
  video?: string;
  error?: string;
};

export type PendingUpload = {
  /** 文件上传有 File；从其它应用拖来的链接上传时没有。 */
  file?: File;
  /** 链接上传时的原始地址，用于错误提示与调试。 */
  sourceUrl?: string;
  kind: "image" | "video";
  previewUrl: string;
  status: "uploading" | "done" | "error";
  error?: string;
  asset?: AssetRecord;
  mimeType?: string;
  size?: number;
};

export type ToolCardState = {
  id: string;
  name: string;
  args: unknown;
  status: "running" | "done" | "failed";
  percent: number;
  label: string;
  panel: boolean;
  startedAt: number;
  elapsedMs?: number;
  preview?: string;
};

export type ConfirmationAction = "generate_shot" | "generate_still" | "edit_image";

export type ConfirmationChatItem = {
  kind: "confirm";
  id: string;
  action: ConfirmationAction;
  args: Record<string, unknown>;
  title: string;
  /** 仅视频重提使用；提示会新建任务并二次计费。 */
  force?: boolean;
  status: "pending" | "submitted" | "declined";
};

export type ChatItem =
  | {
      kind: "bubble";
      id: string;
      role: "user" | "assistant";
      content: string;
      isError?: boolean;
      /** 流式生成中：先纯文本，结束后再 Markdown。 */
      streaming?: boolean;
      attachments?: ChatAttachment[];
    }
  | {
      kind: "tool";
      id: string;
      card: ToolCardState;
    }
  | ConfirmationChatItem;

export type MediaRequest = {
  src: string;
  type?: string;
  title?: string;
  openUrl?: string;
};

export type InspectorTab = "overview" | "shots" | "jobs" | "assets" | "skills";

export type AppSettings = Record<string, unknown> & {
  llm?: {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    visionModel?: string;
  };
  video?: {
    provider?: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    referenceModel?: string;
    local?: {
      baseUrl?: string;
      token?: string;
      shortEdge?: number | string;
    };
  };
  image?: {
    api?: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    size?: string;
    local?: Record<string, unknown>;
  };
  xhs?: Record<string, unknown>;
};
