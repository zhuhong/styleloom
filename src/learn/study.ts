import { stat } from "node:fs/promises";
import type { Project, SliceManifest, StyleBible } from "../types";
import type { Settings } from "../config";
import { nowIso } from "../util/fs";
import { getManifest, getMeasure, saveProjectMergingRender } from "../store/projects";
import { detectCuts } from "../util/ffmpeg";
import { saveStylePack } from "../store/library";
import { sliceVideo } from "./slice";
import { measureReference } from "./measure";
import { annotateShots } from "./annotate";
import { distillStyleBible } from "./distill";
import { extractSkillsFromStudy, type SkillExtractionResult } from "./skills";

function saveProject(project: Project) {
  return saveProjectMergingRender(project, { writeLearning: true });
}

export type StudyOptions = {
  project: Project;
  settings: Settings;
  sourcePath: string;
  focus?: string;
  maxShots?: number;
  force?: boolean;
  signal: AbortSignal;
  onProgress: (percent: number, label: string) => void;
};

export type StudyResult = {
  manifest: SliceManifest;
  bible: StyleBible;
  skills: SkillExtractionResult;
  warning?: string;
  skillWarning?: string;
  annotationFailures?: { shotId: string; error: string }[];
  resumed?: boolean;
};

/** 完整学习链路：本地切片 → 客观测量 → VLM 逐镜标注 → 风格圣经 → 可复用风格包。 */
export async function studyReferenceVideo(options: StudyOptions): Promise<StudyResult> {
  const { project, settings, sourcePath, signal, onProgress } = options;
  const file = await stat(sourcePath).catch(() => undefined);
  if (!file?.isFile()) throw new Error(`参考视频不存在：${sourcePath}`);

  // 上一次同源学习失败或有待补标镜头时才续跑；换片/force 都重新切片。
  // sliceVideo 会重建 shots 目录，不能在续跑时调用，否则已落盘的标注会被清掉。
  const mayResume = project.learning.status === "failed" || Boolean(project.learning.annotationFailures?.length);
  const previous = options.force || !mayResume ? undefined : await getManifest(project);
  const reusable = previous?.source === sourcePath && previous.shots.length ? previous : undefined;
  const previousMeasure = reusable ? await getMeasure(project) : undefined;

  project.learning = {
    status: reusable ? "annotating" : "slicing",
    source: sourcePath,
    focus: options.focus,
    annotationFailures: reusable ? reusable.shots.filter(shot => !shot.annotation).map(shot => shot.id) : undefined,
    updatedAt: nowIso(),
  };
  await saveProject(project);

  try {
    let manifest: SliceManifest;
    let cuts: { time: number; score: number }[];
    if (reusable) {
      manifest = reusable;
      // 有旧测量就复用原始 cuts，不重复 detectCuts；旧测量不存在才补检测一次。
      cuts = previousMeasure?.overall.cuts ?? await detectCuts(sourcePath, settings.learning.sceneThreshold, signal);
      onProgress(38, `复用上次的 ${manifest.shots.length} 个切片，只补未完成步骤`);
    } else {
      const sliced = await sliceVideo({
        project,
        sourcePath,
        settings,
        maxShots: options.maxShots,
        signal,
        onProgress: (percent, label) => onProgress(Math.round(percent * 0.38), label),
      });
      manifest = sliced.manifest;
      cuts = sliced.cuts;
    }
    project.learning = {
      status: "annotating",
      source: sourcePath,
      focus: options.focus,
      shotCount: manifest.shots.length,
      sourceDuration: manifest.duration,
      sourceWidth: manifest.width,
      sourceHeight: manifest.height,
      updatedAt: nowIso(),
    };
    await saveProject(project);

    let measureWarning: string | undefined;
    if (reusable && previousMeasure) {
      onProgress(42, "复用已有客观测量");
    } else {
      try {
        await measureReference({
          project,
          manifest,
          cuts,
          sourcePath,
          signal,
          onProgress: (percent, label) => onProgress(38 + Math.round(percent * 0.04), label),
        });
      } catch (error) {
        if (signal.aborted) throw error;
        measureWarning = `客观测量失败，学习继续：${error instanceof Error ? error.message : String(error)}`;
      }
    }

    const annotation = await annotateShots({
      project,
      manifest,
      settings,
      force: options.force,
      focus: options.focus,
      signal,
      onProgress: (percent, label) => onProgress(42 + Math.round(percent * 0.40), label),
    });
    if (!manifest.shots.some(shot => shot.annotation)) {
      throw new Error("所有镜头都标注失败，请检查视觉模型后同源重试；已完成切片会保留");
    }
    const annotationWarning = annotation.failures.length
      ? `${annotation.failures.length} 个镜头标注失败（${annotation.failures.map(item => item.shotId).join("、")}），已用其余镜头继续；同源重试可补标`
      : undefined;
    project.learning.status = "distilling";
    project.learning.updatedAt = nowIso();
    await saveProject(project);

    const { bible, warning } = await distillStyleBible({
      project,
      manifest,
      settings,
      focus: options.focus,
      signal,
      onProgress: (percent, label) => onProgress(82 + Math.round(percent * 0.11), label),
    });
    project.styleBible = bible;
    project.learning.status = "distilling";
    project.learning.updatedAt = nowIso();
    await saveStylePack(
      project,
      manifest.shots.map(shot => ({ id: shot.id, duration: shot.duration, keyframe: shot.keyframe, clip: shot.clip })),
    );

    let skills: SkillExtractionResult = { created: [], merged: [], total: 0 };
    let skillWarning: string | undefined;
    try {
      skills = await extractSkillsFromStudy({
        project,
        manifest,
        bible,
        signal,
        onProgress: (percent, label) => onProgress(93 + Math.round(percent * 0.07), label),
      });
      skillWarning = skills.warning;
    } catch (error) {
      if (signal.aborted) throw error;
      skillWarning = `技能抽取失败，风格圣经已保留：${error instanceof Error ? error.message : String(error)}`;
    }
    project.learning.skills = { created: skills.created.length, merged: skills.merged.length };
    project.learning.annotationFailures = annotation.failures.map(item => item.shotId);
    project.learning.status = "done";
    project.learning.error = undefined;
    project.learning.warning = [measureWarning, annotationWarning, warning, skillWarning].filter(Boolean).join("；") || undefined;
    project.learning.updatedAt = nowIso();
    if (project.stage === "brief" || project.stage === "study") project.stage = "study";
    await saveProject(project);
    onProgress(100, annotation.failures.length ? `学习完成，${annotation.failures.length} 个镜头待补标` : "学习完成");
    return {
      manifest,
      bible,
      skills,
      warning: project.learning.warning,
      skillWarning,
      annotationFailures: annotation.failures,
      resumed: Boolean(reusable),
    };
  } catch (error) {
    project.learning.status = "failed";
    project.learning.error = error instanceof Error ? error.message : String(error);
    project.learning.updatedAt = nowIso();
    await saveProject(project);
    throw error;
  }
}
