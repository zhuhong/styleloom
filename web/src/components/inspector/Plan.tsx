import { useState } from "preact/hooks";
import type { MediaRequest, PlanShot, Project, RenderJob, SkillRating } from "../../lib/types";
import {
  fileUrl,
  formatSeconds,
  shotStatusLabel,
} from "../../lib/utils";
import { t } from "../../lib/i18n";

type PlanProps = {
  project: Project;
  jobs: RenderJob[];
  onOpenMedia: (media: MediaRequest) => void;
  onTabChange: (tab: "jobs") => void;
  onSkillOutcome?: (shotId: string, rating: SkillRating) => void;
  onVerifyShot?: (shotId: string) => void;
  skillFeedbackBusy?: string | null;
  verifyBusy?: string | null;
  skillFeedbackNotes?: Record<string, { rating: SkillRating; count?: number }>;
};

export function Plan({
  project,
  jobs,
  onOpenMedia,
  onTabChange,
  onSkillOutcome,
  onVerifyShot,
  skillFeedbackBusy,
  verifyBusy,
  skillFeedbackNotes,
}: PlanProps) {
  const [editingShotIds, setEditingShotIds] = useState<Record<string, true>>({});
  const plan = project.plan || [];
  const jobByShot = new Map<string, RenderJob>();
  for (const job of jobs) {
    if (job.shotId && job.kind !== "study" && (job.status === "running" || job.status === "pending")) jobByShot.set(job.shotId, job);
  }

  if (!plan.length) {
    return (
      <section class="inspectorSection">
        <div class="sectionHead">
          <h3>{t("plan.title")}</h3>
          <span class="count">0</span>
        </div>
        <p class="emptyHint">{t("plan.empty")}</p>
      </section>
    );
  }

  return (
    <section class="inspectorSection">
      <div class="sectionHead">
        <h3>{t("plan.title")}</h3>
      </div>
      <p class="sectionHint">{t("plan.hint")}</p>
      {plan.map((shot: PlanShot) => {
        const videoUrl = shot.video ? fileUrl(project.id, shot.video) : "";
        const preview = shot.video
          ? (project.assets || []).find((asset) => asset.kind === "frame"
            && asset.meta?.shotId === shot.id
            && (asset.label.includes("预览") || asset.path.includes("preview")))
          : undefined;
        const posterUrl = preview ? fileUrl(project.id, preview.path) : "";
        const liveJob = jobByShot.get(shot.id);
        const livePercent = liveJob ? Math.max(0, Math.min(100, Math.round(liveJob.percent || 0))) : 0;
        const skillCount = shot.skillIds?.length ?? 0;
        const canRate = Boolean(onSkillOutcome && shot.status === "done" && skillCount > 0);
        const busy = skillFeedbackBusy === shot.id;
        const saved = skillFeedbackNotes?.[shot.id];

        return (
          <div key={shot.id} class="planRow">
            <div class="planBody">
              <div class="planMiniMedia">
                {shot.video ? (
                  <button
                    class="videoPoster mini"
                    type="button"
                    aria-label={t("plan.previewAria", { id: shot.id })}
                    onClick={() => onOpenMedia({
                      src: videoUrl,
                      type: "video",
                      title: `${shot.id} ${shot.title}`,
                      openUrl: videoUrl,
                    })}
                  >
                    {/* 列表只挂静态封面，避免多分镜同时 preload video metadata。 */}
                    {posterUrl ? (
                      <img src={posterUrl} alt="" loading="lazy" />
                    ) : (
                      <span class="planPosterFallback" aria-hidden="true" />
                    )}
                    <span class="playBadge"><span>▶</span></span>
                  </button>
                ) : (
                  <div class="planPlaceholder mini">
                    {shot.status === "generating" ? t("plan.generating") : t("plan.notGenerated")}
                  </div>
                )}
              </div>
              <div class="planInfo">
                <div class="planHead">
                  <b>{shot.id}</b>
                  <span class="muted">{formatSeconds(shot.durationSeconds)}</span>
                  {shot.durationSeconds < 4 ? (
                    <span class="shortBadge" title={t("plan.shortBadgeTitle")}>{t("plan.shortBadge")}</span>
                  ) : null}
                  <span class={`state ${shot.status}`}>{shotStatusLabel(shot.status)}</span>
                </div>
                <p class="planAction"><b>{shot.title}</b></p>
                {liveJob ? (
                  <div class="planLive">
                    <div class="progress">
                      <i style={{ width: `${livePercent}%` }} />
                    </div>
                    <span class="planLiveLabel">
                      {livePercent}% · {liveJob.label || ""}
                    </span>
                    <button class="textButton" type="button" onClick={() => onTabChange("jobs")}>
                      {t("plan.viewJobs")}
                    </button>
                  </div>
                ) : null}
                {skillCount ? (
                  <p class="planSkills">{t("plan.skillsBound", { count: skillCount })}</p>
                ) : null}
                {canRate ? (
                  saved && !editingShotIds[shot.id] ? (
                    <div class="skillFeedbackRow collapsed">
                      <span class="skillFeedbackSaved">
                        {t("plan.skillFeedbackSaved", {
                          rating: t(`skills.rate.${saved.rating}`),
                          count: saved.count ?? skillCount,
                        })}
                      </span>
                      <button
                        class="textButton"
                        type="button"
                        disabled={busy}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setEditingShotIds(current => ({ ...current, [shot.id]: true }));
                        }}
                      >
                        {t("plan.skillFeedbackChange")}
                      </button>
                    </div>
                  ) : (
                    <div class="skillFeedbackRow">
                      <span class="skillFeedbackLabel">{t("plan.skillFeedback")}</span>
                      {(["good", "mixed", "bad"] as SkillRating[]).map((rating) => (
                        <button
                          key={rating}
                          class={`skillRateBtn ${rating}${saved?.rating === rating ? " active" : ""}`}
                          type="button"
                          disabled={busy}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            setEditingShotIds(current => {
                              const next = { ...current };
                              delete next[shot.id];
                              return next;
                            });
                            onSkillOutcome?.(shot.id, rating);
                          }}
                        >
                          {t(`skills.rate.${rating}`)}
                        </button>
                      ))}
                    </div>
                  )
                ) : null}
                {shot.status === "done" && shot.video && onVerifyShot ? (
                  <div class="skillFeedbackRow">
                    <button
                      class="textButton"
                      type="button"
                      disabled={verifyBusy === shot.id}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        onVerifyShot(shot.id);
                      }}
                    >
                      {verifyBusy === shot.id ? t("plan.verifying") : t("plan.verify")}
                    </button>
                  </div>
                ) : null}
                {shot.verification ? (
                  <details class="fold planDetails">
                    <summary>
                      {t("plan.verifySummary", { summary: shot.verification.summary })}
                    </summary>
                    {shot.verification.differences.length ? (
                      <ul class="verifyList">
                        {shot.verification.differences.map((diff, index) => (
                          <li key={`${diff.aspect}-${index}`}>
                            <span class={`verifySeverity ${diff.severity}`}>
                              {diff.severity === "major" ? t("plan.verifyMajor") : t("plan.verifyMinor")}
                            </span>
                            {" "}
                            <b>{diff.aspect}</b>
                            {" · "}
                            {diff.detail}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p class="muted">{t("plan.verifyEmpty")}</p>
                    )}
                  </details>
                ) : null}
                {shot.action ? (
                  <details class="fold planDetails">
                    <summary>{t("plan.action")}</summary>
                    <p>{shot.action}</p>
                  </details>
                ) : null}
                {shot.error ? <p class="inlineWarning error">{shot.error}</p> : null}
                {shot.prompt ? (
                  <details>
                    <summary>{t("plan.prompt", { mode: shot.promptMode || "" })}</summary>
                    <pre>{shot.prompt}</pre>
                  </details>
                ) : null}
              </div>
            </div>
          </div>
        );
      })}
    </section>
  );
}
