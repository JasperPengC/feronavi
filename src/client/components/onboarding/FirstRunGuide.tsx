import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { apiGet, ApiError } from "../../lib/api.ts";
import { useCan } from "../../lib/actor.ts";
import { projectStartState, type GuideMode, type GuideState } from "../../lib/onboarding-tasks.ts";
import { t, useLocale } from "../../i18n/index.ts";
import { Panel } from "../ui/Panel.tsx";
import { Button } from "../ui/Button.tsx";
import { Select } from "../Select.tsx";
import "../../styles/onboarding.css";

interface Props {
  accountId: string;
  projects: { id: string; key: string; name: string; workItemCount?: number }[];
  total?: number;
  loaded: boolean;
  failed: boolean;
  canCreate: boolean;
  onCreate?: () => void;
  renderHeader: (reopen: ReactNode) => ReactNode;
}
function preference(accountId: string, name: string) { return `feronavi.onboarding.${accountId}.${name}`; }
function readPreference(key: string) { try { return localStorage.getItem(key); } catch { return null; } }
function savePreference(key: string, value: string) { try { localStorage.setItem(key, value); } catch { /* 偏好不可用仍可操作 */ } }

export function FirstRunGuide(props: Props) {
  return <AccountGuide key={props.accountId} {...props} />;
}

function AccountGuide({ accountId, projects, total, loaded, failed, canCreate, onCreate, renderHeader }: Props) {
  useLocale();
  const [hidden, setHidden] = useState(() => readPreference(preference(accountId, "hidden")) === "1");
  const toggleRef = useRef<HTMLButtonElement>(null);
  const focusAfterToggle = useRef(false);
  useLayoutEffect(() => {
    if (focusAfterToggle.current) toggleRef.current?.focus();
    focusAfterToggle.current = false;
  }, [hidden]);
  const [mode, setMode] = useState<GuideMode>(() => readPreference(preference(accountId, "mode")) === "team" ? "team" : "personal");
  const [selectedId, setSelectedId] = useState("");
  const selected = !failed && loaded ? projects.find(project => project.id === selectedId) : undefined;
  const canManageMembers = useCan("project:manage_member");
  const members = useQuery({
    queryKey: ["project-members", selected?.id, "onboarding", accountId],
    queryFn: () => apiGet<{ members: { id: string }[] }>(`/api/v1/projects/${selected!.id}/members`),
    enabled: mode === "team" && !!selected,
    retry: false,
  });
  const complete = total !== undefined && projects.length >= total;
  const projectState = projectStartState({ readable: projects.length > 0 || canCreate, loaded, failed,
    workItemCount: projects.length > 0 || complete ? projects.length : undefined });
  const observedItems = projects.reduce((sum, project) => sum + (project.workItemCount ?? 0), 0);
  const itemCount = observedItems > 0 ? observedItems : complete && projects.every(project => project.workItemCount !== undefined)
    ? observedItems : undefined;
  const itemState = projectStartState({ readable: true, loaded, failed, workItemCount: itemCount });
  const memberState = projectStartState({
    readable: !(members.error instanceof ApiError && members.error.status === 403),
    loaded: !!selected && members.isSuccess, failed: members.isError,
    workItemCount: members.data ? Math.max(0, members.data.members.length - 1) : undefined,
  });
  function setVisible(visible: boolean) {
    focusAfterToggle.current = true;
    setHidden(!visible); savePreference(preference(accountId, "hidden"), visible ? "0" : "1");
  }
  const stateLabel = (state: GuideState) => <span className="guide-state" data-state={state}>{t(`onboarding.${state}`)}</span>;
  const header = renderHeader(hidden ? <Button ref={toggleRef} variant="ghost" aria-label={t("onboarding.reopen")}
    onClick={() => setVisible(true)}>{t("onboarding.title")}</Button> : null);
  if (hidden) return header;
  return <>{header}<Panel className="first-run-guide" role="region" aria-label={t("onboarding.title")}
    title={t("onboarding.title")} actions={<Button ref={toggleRef} variant="ghost" onClick={() => setVisible(false)}>{t("onboarding.hide")}</Button>}>
    <div className="first-run-mode ui-segmented" role="group" aria-label={t("onboarding.mode")}>
      {(["personal", "team"] as const).map(value => <button type="button" key={value}
        className="ui-segmented-item" aria-pressed={mode === value} onClick={() => {
          setMode(value); savePreference(preference(accountId, "mode"), value);
        }}>{t(`onboarding.${value}`)}</button>)}
    </div>
    <p className="muted">{t(mode === "personal" ? "onboarding.personalHint" : "onboarding.teamHint")}</p>
    <ol className="first-run-tasks">
      <li><div><strong>{t("onboarding.project")}</strong>{stateLabel(projectState)}</div>
        <p>{t("onboarding.projectHint")}</p>
        {canCreate && (onCreate ? <Button variant="secondary" onClick={onCreate}>{t("onboarding.createProject")}</Button>
          : <Link to="/projects">{t("onboarding.openProjects")}</Link>)}
      </li>
      <li><div><strong>{t("onboarding.item")}</strong>{stateLabel(itemState)}</div>
        <p>{t("onboarding.itemHint")}</p>
        {selected && <Link to="/projects/$projectId/issues" params={{ projectId: selected.id }}>{t("onboarding.openItems")}</Link>}
      </li>
      {mode === "team" && <li><div><strong>{t("onboarding.members")}</strong>{stateLabel(memberState)}</div>
        <p>{t(canManageMembers ? "onboarding.membersHint" : "onboarding.membersPermission")}</p>
        {selected && <Link to="/projects/$projectId" params={{ projectId: selected.id }}>{t("onboarding.openMembers")}</Link>}
      </li>}
    </ol>
    {!!projects.length && loaded && !failed && <div className="first-run-project">
      <Select ariaLabel={t("onboarding.selectProject")} label={t("onboarding.selectProject")} value={selected?.id ?? ""} onChange={setSelectedId}
        options={[{ value: "", label: t("onboarding.selectProjectHint") }, ...projects.map(project => ({ value: project.id, label: `${project.key} · ${project.name}` }))]} />
      {selected && <Link to="/projects/$projectId/import" params={{ projectId: selected.id }}>{t("onboarding.import")}</Link>}
      {selected && <Link to="/assistant" search={{project:selected.id}}>{t("nav.assistant")}</Link>}
    </div>}
    <p className="muted first-run-optional">{t("onboarding.optional")}</p>
  </Panel></>;
}
