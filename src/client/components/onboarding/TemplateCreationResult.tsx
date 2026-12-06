import { Link } from "@tanstack/react-router";
import { Button } from "../ui/Button.tsx";
import { Panel } from "../ui/Panel.tsx";
import { t, useLocale } from "../../i18n/index.ts";
import "../../styles/onboarding.css";

export interface TemplateCreation {
  project: { id: string };
  applied: { milestones: number; iterations: number; workItems: number };
  failures: { kind: string; name: string; error: string }[];
}

export function TemplateCreationResult({ result, onClose }: {
  result: TemplateCreation; onClose: () => void;
}) {
  useLocale();
  const partial = result.failures.length > 0;
  return <Panel className="template-creation-result"
    title={<h2>{t(partial ? "projects.templatePartial" : "projects.templateComplete")}</h2>}
    actions={<Button size="sm" variant="ghost" onClick={onClose}>{t("common.close")}</Button>}>
    <p role="status">{t("projects.templateApplied", {
      m: String(result.applied.milestones), i: String(result.applied.iterations), w: String(result.applied.workItems),
    })}</p>
    {partial && <>
      <p className="muted">{t("projects.templatePartialHelp")}</p>
      <ul className="template-result-list">{result.failures.map((failure, index) =>
        <li key={index}><strong>{failure.name}</strong><span>{failure.error}</span></li>,
      )}</ul>
    </>}
    <Link to="/projects/$projectId" params={{ projectId: result.project.id }}>
      {t("projects.openCreatedProject")}
    </Link>
  </Panel>;
}
