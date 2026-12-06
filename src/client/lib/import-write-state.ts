export interface UnverifiedImportWrites { confirm: string[]; rollback: string[] }
const memory = new Map<string, UnverifiedImportWrites>();
const unsaved = new Set<string>();

/** 只记录未核实的批次 ID；离开页面或重开批次不会解除未知写入的锁。 */
export function readUnverifiedImportWrites(key: string): UnverifiedImportWrites {
  if (unsaved.has(key)) return memory.get(key) ?? { confirm: [], rollback: [] };
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null") as Partial<UnverifiedImportWrites> | null;
    if (saved) return {
      confirm: Array.isArray(saved.confirm) ? saved.confirm.filter(id => typeof id === "string") : [],
      rollback: Array.isArray(saved.rollback) ? saved.rollback.filter(id => typeof id === "string") : [],
    };
    return { confirm: [], rollback: [] };
  } catch { /* 存储不可用时仍在当前会话内保留锁。 */ }
  return memory.get(key) ?? { confirm: [], rollback: [] };
}

export function saveUnverifiedImportWrites(key: string, state: UnverifiedImportWrites): void {
  memory.set(key, state);
  try { sessionStorage.setItem(key, JSON.stringify(state)); unsaved.delete(key); }
  catch { unsaved.add(key); }
}
