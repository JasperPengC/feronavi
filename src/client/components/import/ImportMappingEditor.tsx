import { useState } from "react";
import { normalizeImportMapping, observedImportValues, ownImportValue, type ImportMapping, type ImportWorkItemType } from "../../../shared/import-mapping.ts";
import { t, useLocale } from "../../i18n/index.ts";
import { Select } from "../Select.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import { Button } from "../ui/Button.tsx";

/** 常量只存键，选项文案随语言即时切换。 */
export const IMPORT_TARGETS: [string, string][] = [
  ["", "im.skip"], ["title", "im.fTitle"], ["description", "im.fDesc"], ["type", "im.fType"],
  ["priority", "im.fPriority"], ["severity", "im.fSeverity"], ["assignee", "im.fAssignee"],
  ["start_date", "im.fStart"], ["due_date", "im.fDue"], ["estimate_points", "im.fPoints"],
];
const ENUM_OPTIONS: Record<string, [string, string][]> = {
  type: [["REQUIREMENT", "type.REQUIREMENT"], ["TASK", "type.TASK"], ["DEFECT", "type.DEFECT"], ["SUBTASK", "type.SUBTASK"]],
  priority: [["LOWEST", "prio.LOWEST"], ["LOW", "prio.LOW"], ["MEDIUM", "prio.MEDIUM"], ["HIGH", "prio.HIGH"], ["URGENT", "prio.URGENT"]],
  severity: [["S1", "S1"], ["S2", "S2"], ["S3", "S3"], ["S4", "S4"]],
};

interface Props {
  mapping: ImportMapping;
  header: string[];
  rows: Record<string, string>[];
  members: { id: string; name: string; username?: string }[];
  membersState: "ready" | "loading" | "error";
  disabled: boolean;
  onChange: (mapping: ImportMapping) => void;
}
export function ImportMappingEditor({ mapping, header, rows, members, membersState, disabled, onChange }: Props) {
  useLocale();
  const [manualValues, setManualValues] = useState<Record<string, string[]>>({});
  const [rawDrafts, setRawDrafts] = useState<Record<string, string>>({});
  function change(patch: Partial<ImportMapping>) { onChange(normalizeImportMapping({ ...mapping, ...patch })); }
  function setValue(field: string, raw: string, value: string) {
    if (field === "assignee") change({ userMap: { ...mapping.userMap, [raw]: value } });
    else change({ valueMaps: { ...mapping.valueMaps, [field]: { ...mapping.valueMaps[field], [raw]: value } } });
  }
  return <>
    <div className="import-mapping-grid">
      <div className="import-mapping-head" aria-hidden="true"><span>{t("im.mapSource")}</span><span>{t("im.mapTarget")}</span></div>
      {header.map(column => <div className="import-mapping-row" key={column}>
        <span className="import-source-column">{column}</span>
        <Select ariaLabel={t("im.mapTo", { column })} value={ownImportValue(mapping.fieldMap, column) ?? ""} disabled={disabled}
          onChange={target => change({ fieldMap: { ...mapping.fieldMap, [column]: target } })}
          options={IMPORT_TARGETS.map(([value, key]) => ({ value, label: t(key) }))} />
      </div>)}
    </div>
    <div className="import-mapping-options">
      <Select label={t("im.externalId")} ariaLabel={t("imp.externalIdColumn")} value={mapping.externalIdColumn ?? ""} disabled={disabled}
        onChange={value => change({ externalIdColumn: value || null })}
        options={[{ value: "", label: t("im.noExternalId") }, ...header.map(value => ({ value, label: value }))]} />
      <Select label={t("im.defaultType")} ariaLabel={t("im.defaultType")} value={mapping.defaultType} disabled={disabled}
        onChange={value => change({ defaultType: value as ImportWorkItemType })}
        options={ENUM_OPTIONS.type!.map(([value, key]) => ({ value, label: t(key) }))} />
    </div>
    {["type", "priority", "severity", "assignee"].filter(field => Object.values(mapping.fieldMap).includes(field)).map(field => {
      const column = Object.entries(mapping.fieldMap).find(([, value]) => value === field)![0];
      const observed = observedImportValues(rows, column);
      const stored = field === "assignee" ? mapping.userMap : mapping.valueMaps[field] ?? {};
      const values = [...new Set([...observed.values, ...Object.keys(stored), ...(manualValues[field] ?? [])])];
      const label = t(IMPORT_TARGETS.find(([value]) => value === field)![1]);
      const options = field === "assignee"
        ? [{ value: "", label: t("im.unmappedMember") }, ...members.map(member => ({ value: member.id, label: member.username ? `${member.name} · @${member.username}` : member.name }))]
        : [{ value: "", label: t("im.keepRaw") }, ...ENUM_OPTIONS[field]!.map(([value, key]) => ({ value, label: field === "severity" ? key : t(key) }))];
      return <section className="import-value-section" key={field} aria-label={t("im.valueMapping", { field: label })}>
        <h3>{t("im.valueMapping", { field: label })}</h3>
        {field === "assignee" && <p className="import-description">{t(membersState === "error" ? "im.membersFailed" : membersState === "loading" ? "im.membersLoading" : "im.membersExplicit")}</p>}
        {observed.truncated && <p className="import-validation-message">{t("im.valuesTruncated")}</p>}
        {values.map(raw => {
          const selected = ownImportValue(stored, raw);
          return <div className="import-mapping-row" key={raw}>
          <span className="import-source-column">{raw}</span>
          <Select value={selected ?? ""} ariaLabel={t("im.rawMapping", { field: label, raw })}
            disabled={disabled || (field === "assignee" && membersState !== "ready")}
            selectedOption={field === "assignee" && selected && !members.some(member => member.id === selected)
              ? { value: selected, label: t("im.memberNeedsCheck", { id: selected }) } : undefined}
            onChange={value => setValue(field, raw, value)} options={options} />
        </div>;
        })}
        <div className="import-add-raw">
          <TextInput label={t("im.addRawLabel", { field: label })} value={rawDrafts[field] ?? ""} disabled={disabled}
            onChange={event => setRawDrafts({ ...rawDrafts, [field]: event.target.value })} />
          <Button disabled={disabled || !(rawDrafts[field] ?? "").trim()} onClick={() => {
            const raw = rawDrafts[field]!;
            setManualValues({ ...manualValues, [field]: [...(manualValues[field] ?? []), raw] });
            setRawDrafts({ ...rawDrafts, [field]: "" });
          }}>{t("im.addRaw")}</Button>
        </div>
      </section>;
    })}
  </>;
}
