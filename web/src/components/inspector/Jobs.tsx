import type { MediaRequest, Project, RenderJob } from "../../lib/types";
import {
  fileUrl,
  formatElapsed,
  jobStatusLabel,
} from "../../lib/utils";
import { t } from "../../lib/i18n";

type JobsProps = {
  project: Project;
  jobs: RenderJob[];
  onOpenMedia: (media: MediaRequest) => void;
  onResumeShot: (shotId: string) => void;
};

export function Jobs({ project, jobs, onOpenMedia, onResumeShot }: JobsProps) {
  const active = jobs.filter((job) => job.status === "running").length;
  const countLabel = active
    ? t("jobs.active", { count: active })
    : jobs.length ? t("jobs.count", { count: jobs.length }) : t("jobs.empty");

  const header = (
    <>
      <div class="sectionHead">
        <h3>{t("jobs.title")}</h3>
        <span class="count">{countLabel}</span>
      </div>
      <p class="sectionHint">{t("jobs.hint")}</p>
    </>
  );

  if (!jobs.length) {
    return (
      <section class="inspectorSection">
        {header}
        <p class="emptyHint">{t("jobs.emptyHint")}</p>
      </section>
    );
  }

  return (
    <section class="inspectorSection">
      {header}
      {jobs.map((job) => {
        const percent = Math.max(0, Math.min(100, Math.round(job.percent || 0)));
        const status = job.status;
        const isStudy = job.kind === "study";
        const title = isStudy ? t("jobs.studyTitle", { source: job.sourceName || t("jobs.referenceFallback") }) : job.shotId || job.id;
        const videoUrl = !isStudy && job.video ? fileUrl(project.id, job.video) : "";
        const canResume = !isStudy && status === "pending" && job.videoId && job.shotId;

        return (
          <div key={job.id} class={`jobCard ${status}`}>
            <div class="jobHead">
              <b>{title}</b>
              <span class={`state ${status}`}>{isStudy && status === "running" ? t("jobs.status.studying") : jobStatusLabel(status)}</span>
              <span class="jobElapsed">{formatElapsed(job.startedAt, job.finishedAt)}</span>
            </div>
            <div class="progress">
              <i style={{ width: `${percent}%` }} />
            </div>
            <div class="jobLabel">{percent}% · {job.label || ""}</div>
            {isStudy && job.shotCount ? <div class="jobMeta">{t("jobs.shotCount", { count: job.shotCount })}</div> : null}
            {job.videoId ? <div class="jobMeta">video_id {job.videoId}</div> : null}
            {job.warning ? <p class="inlineWarning">{job.warning}</p> : null}
            {job.error ? <p class="inlineWarning error">{job.error}</p> : null}
            <div class="jobActions">
              {videoUrl ? (
                <button
                  class="textButton"
                  type="button"
                  onClick={() => onOpenMedia({
                    src: videoUrl,
                    type: "video",
                    title,
                    openUrl: videoUrl,
                  })}
                >
                  {t("jobs.play")}
                </button>
              ) : null}
              {canResume ? (
                <button
                  class="textButton"
                  type="button"
                  onClick={() => onResumeShot(job.shotId!)}
                >
                  {t("jobs.resume")}
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
    </section>
  );
}