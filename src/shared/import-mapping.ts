export type ImportWorkItemType = "REQUIREMENT" | "TASK" | "DEFECT" | "SUBTASK";
export interface ImportMapping {
  fieldMap: Record<string, string>;
  valueMaps: Record<string, Record<string, string>>;
  userMap: Record<string, string>;
  externalIdColumn: string | null;
  defaultType: ImportWorkItemType;
}

/** 文件原值可能恰好是对象原型键；只有显式映射才算人工确认。 */
export function ownImportValue<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** 只保存导入合同，不带执行元数据；每次生成独立快照。 */
export function normalizeImportMapping(input: Partial<ImportMapping>): ImportMapping {
  const nonempty = (record: Record<string, string> = {}) => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== ""));
  return {
    fieldMap: nonempty(input.fieldMap),
    valueMaps: Object.fromEntries(Object.entries(input.valueMaps ?? {}).map(([key, values]) => [key, nonempty(values)])),
    userMap: nonempty(input.userMap),
    externalIdColumn: input.externalIdColumn || null,
    defaultType: input.defaultType ?? "TASK",
  };
}

export function importMappingSignature(input: Partial<ImportMapping>): string {
  function canonical(value: unknown): unknown {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, child]) => [key, canonical(child)]));
    }
    return value;
  }
  return JSON.stringify(canonical(normalizeImportMapping(input)));
}

export function observedImportValues(rows: Record<string, string>[], column: string, limit = 100): { values: string[]; truncated: boolean } {
  const cap = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 100;
  const values = new Set<string>();
  for (const row of rows) {
    const value = ownImportValue(row, column);
    if (value === undefined || value === "" || values.has(value)) continue;
    if (values.size >= cap) return { values: [...values], truncated: true };
    values.add(value);
  }
  return { values: [...values], truncated: false };
}
