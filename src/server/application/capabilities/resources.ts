/** Resource identities extracted from validated capability results. */
export function collectCapabilityResources(
  name: string,
  value: unknown,
  projectId: string | null,
  seed: import("../../../shared/rag.ts").RagBusinessEvidence["resources"] = [],
): import("../../../shared/rag.ts").RagBusinessEvidence["resources"] {
  type Resource =
    import("../../../shared/rag.ts").RagBusinessEvidence["resources"][number];
  const out: Resource[] = [...seed];
  const add = (kind: Resource["kind"], value: unknown, key = "id") => {
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (projectId && row.projectId !== undefined && row.projectId !== projectId)
      throw Error("工具返回资源范围不一致");
    const id = row[key];
    if (
      typeof id === "string" &&
      !out.some((r) => r.kind === kind && r.id === id)
    )
      out.push({ kind, id });
  };
  if (!value || typeof value !== "object") return out;
  const row = value as Record<string, unknown>;
  const list = (key: string, kind: Resource["kind"], idKey = "id") => {
    if (Array.isArray(row[key]))
      for (const item of row[key]) add(kind, item, idKey);
  };
  if (name === "project.context") {
    const sections: Record<string, string> = {
      workItems: "workitem.list",
      iterations: "plan.listIterations",
      milestones: "plan.listMilestones",
      releases: "plan.listReleases",
      modules: "plan.listModules",
    };
    for (const [key, tool] of Object.entries(sections))
      for (const resource of collectCapabilityResources(
        tool,
        Array.isArray(row[key]) ? { [key]: row[key] } : row[key],
        projectId,
      )) {
        if (!out.some((r) => r.kind === resource.kind && r.id === resource.id))
          out.push(resource);
      }
  }
  if (name === "idea.list") list("items", "idea");
  if (name === "idea.get") {
    add("idea", row);
    if (typeof row.promotedWorkItemId === "string")
      add("workItem", { id: row.promotedWorkItemId });
  }
  if (name === "workitem.relations")
    for (const key of ["blocks", "blockedBy", "others"])
      list(key, "workItem", "relatedWorkItemId");
  if (name === "plan.milestoneDetail") {
    add("milestone", row.milestone);
    list("relatedWorkItems", "workItem");
  }
  if (name === "workitem.list") list("items", "workItem");
  if (name === "workitem.get") add("workItem", row.workItem);
  if (name === "workitem.children") {
    add("workItem", row.parent);
    list("children", "workItem");
  }
  if (name === "workitem.comments") list("comments", "comment");
  if (name === "plan.listMilestones") list("milestones", "milestone");
  if (name === "plan.listIterations") list("iterations", "iteration");
  if (name === "plan.listReleases") list("releases", "release");
  if (name === "plan.listModules") list("modules", "module");
  if (name === "plan.getIteration") add("iteration", row);
  if (name === "plan.getRelease") add("release", row);
  if (name === "plan.getModule") add("module", row);
  if (name === "plan.getMilestone") {
    add("milestone", row.milestone);
    list("workItems", "workItem");
  }
  if (name === "knowledge.search") list("hits", "page", "pageId");
  if (name === "knowledge.ask") list("citations", "page", "pageId");
  if (name === "page.get") add("page", row);
  if (name === "page.list") list("pages", "page");
  if (name === "page.revisions") list("revisions", "page", "pageId");
  return out;
}
