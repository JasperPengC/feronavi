/**
 * 极简 .xlsx 读取器（第十四期，Excel 导入）
 *
 * **不引依赖**：`.xlsx` 就是 ZIP + XML，用 `node:zlib` 的 `inflateRawSync` 解压中央目录里的条目，
 * 再用最小 XML 提取读 `workbook.xml` / `sharedStrings.xml` / `sheetN.xml` 即可。
 * 这与本项目一贯原则一致：**拒绝为单一功能引入未审计依赖**（`xlsx` 在 npm 上停留在已知含 CVE 的旧线）。
 *
 * 覆盖范围（刻意保守，且**不支持就明确报错**，不静默给错数据）：
 *   ✅ 共享字符串（t="s"）、内联字符串（t="inlineStr"）、数字 / 布尔、公式的**缓存值**（`<v>`）
 *   ✅ 多工作表、稀疏单元格（按 r 属性定位）
 *   ❌ 日期序列号不做时区/格式推断（按原始数字给出，由导入映射决定怎么解释）
 *   ❌ 不读样式、批注、图片；加密工作簿直接拒绝
 */
import { crc32, inflateRawSync } from "node:zlib";
import { DomainError } from "../../shared/errors.ts";

export interface XlsxLimits {
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxEntries: number;
  maxRows: number;
  maxColumns: number;
  maxCells: number;
  maxSharedStrings: number;
  maxTextBytes: number;
}

// ZIP 字节预算与表格物化预算分别计数；调用方只能收紧这些上限。
const DEFAULT_LIMITS: XlsxLimits = {
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxEntries: 2048,
  maxRows: 100000,
  maxColumns: 16384,
  maxCells: 2000000,
  maxSharedStrings: 1000000,
  maxTextBytes: 32 * 1024 * 1024,
};

function validation(message: string): never {
  throw new DomainError("VALIDATION", message);
}

function resolveLimits(options: Partial<XlsxLimits>): XlsxLimits {
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof XlsxLimits)[]) {
    const value = options[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) validation("xlsx 资源限额必须为正整数");
    limits[key] = Math.min(value, DEFAULT_LIMITS[key]);
  }
  return limits;
}

interface Entry { name: string; method: number; size: number; crc: number; raw: Buffer }

/** 先验证整个目录与预算；包括不需要解压的样式、图片等条目。 */
function zipDirectory(buf: Buffer, limits: XlsxLimits): Map<string, Entry> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) validation("不是有效的 ZIP/xlsx（缺少或截断中央目录结尾）");
  const count = buf.readUInt16LE(eocd + 10);
  if (count > limits.maxEntries) validation("ZIP 条目数超过资源限额");
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0 || buf.readUInt16LE(eocd + 8) !== count || count === 65535) {
    validation("不支持分卷或 ZIP64 目录");
  }
  let off = buf.readUInt32LE(eocd + 16);
  const directoryStart = off;
  const directoryEnd = off + buf.readUInt32LE(eocd + 12);
  if (off > eocd || directoryEnd !== eocd) validation("ZIP 中央目录尺寸或位置损坏");
  const out = new Map<string, Entry>();
  const ranges: [number, number][] = [];
  let totalSize = 0;
  for (let i = 0; i < count; i++) {
    if (off + 46 > directoryEnd || buf.readUInt32LE(off) !== 0x02014b50) validation("ZIP 中央目录条目损坏");
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const compSize = buf.readUInt32LE(off + 20);
    const size = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const next = off + 46 + nameLen + extraLen + commentLen;
    if (next > directoryEnd || nameLen === 0 || buf.readUInt16LE(off + 34) !== 0) validation("ZIP 条目结构损坏");
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf8");
    if (name.includes("\0") || name.includes("\\") || name.startsWith("/") || name.split("/").some((part) => part === ".." || part === ".")) validation("ZIP 条目路径非法");
    if (out.has(name)) validation("ZIP 目录含重复条目");
    if (flags & (1 | 64 | 8192)) validation("不支持加密 ZIP 条目");
    if (method !== 0 && method !== 8) validation(`不支持的 ZIP 压缩方法：${method}`);
    if (size > limits.maxEntryBytes) validation("ZIP 单条解压尺寸超过资源限额");
    totalSize += size;
    if (totalSize > limits.maxTotalBytes) validation("ZIP 总解压尺寸超过资源预算");
    if (localOff + 30 > directoryStart || buf.readUInt32LE(localOff) !== 0x04034b50) validation("ZIP 本地头损坏");
    if (buf.readUInt16LE(localOff + 6) !== flags || buf.readUInt16LE(localOff + 8) !== method) validation("ZIP 本地头与中央目录不一致");
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    if (start > directoryStart || start + compSize > directoryStart || !buf.subarray(localOff + 30, localOff + 30 + lNameLen).equals(buf.subarray(off + 46, off + 46 + nameLen))) validation("ZIP 条目压缩数据或文件名损坏");
    if (!(flags & 8) && (buf.readUInt32LE(localOff + 18) !== compSize || buf.readUInt32LE(localOff + 22) !== size)) validation("ZIP 本地头与中央目录尺寸不一致");
    if (!(flags & 8) && buf.readUInt32LE(localOff + 14) !== crc) validation("ZIP 本地头与中央目录 CRC 不一致");
    if (method === 0 && compSize !== size) validation("ZIP stored 条目实际尺寸不一致");
    const raw = buf.subarray(start, start + compSize);
    let end = start + compSize;
    if (flags & 8) {
      const candidates = end + 4 <= directoryStart && buf.readUInt32LE(end) === 0x08074b50 ? [4, 0] : [0];
      const descriptor = candidates.find((skip) => end + skip + 12 <= directoryStart && buf.readUInt32LE(end + skip) === crc && buf.readUInt32LE(end + skip + 4) === compSize && buf.readUInt32LE(end + skip + 8) === size);
      if (descriptor === undefined) validation("ZIP 数据描述符缺失或损坏");
      for (const [field, expected] of [[14, crc], [18, compSize], [22, size]]) {
        const localValue = buf.readUInt32LE(localOff + field!);
        if (localValue !== 0 && localValue !== expected) validation("ZIP 本地头与数据描述符不一致");
      }
      end += descriptor + 12;
    }
    out.set(name, { name, method, size, crc, raw });
    ranges.push([localOff, end]);
    off = next;
  }
  if (off !== directoryEnd) validation("ZIP 中央目录条目数与尺寸不一致");
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i]![0] < ranges[i - 1]![1]) validation("ZIP 条目数据范围重叠");
  }
  return out;
}

function zipReader(buf: Buffer, limits: XlsxLimits) {
  const entries = zipDirectory(buf, limits);
  const cache = new Map<string, Buffer>();
  let totalSize = 0;
  function get(name: string): Buffer | undefined {
    const previous = cache.get(name);
    if (previous) return previous;
    const entry = entries.get(name);
    if (!entry) return undefined;
    const budget = Math.min(limits.maxEntryBytes, limits.maxTotalBytes - totalSize);
    if (budget < 1 && entry.size > 0) validation("ZIP 总解压输出超过资源预算");
    let data: Buffer;
    try {
      if (entry.method === 8) {
        // Node 的 info 返回实际消耗的压缩字节；类型声明仍只声明 Buffer。
        const inflated = inflateRawSync(entry.raw, { maxOutputLength: Math.max(1, budget), info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        if (inflated.engine.bytesWritten !== entry.raw.length) validation("ZIP 实际压缩数据尺寸不一致");
        data = inflated.buffer;
      } else data = entry.raw;
    }
    catch (error) {
      if (error instanceof DomainError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") validation("ZIP 真实解压输出超过资源限额");
      validation("ZIP 压缩数据损坏，无法解压");
    }
    if (data.length > budget) validation("ZIP 真实解压输出超过资源预算");
    if (data.length !== entry.size) validation("ZIP 声明尺寸与实际解压尺寸不一致");
    if (crc32(data) !== entry.crc) validation("ZIP CRC 校验失败");
    totalSize += data.length;
    cache.set(name, data);
    return data;
  }
  return { entries, get };
}

/** 读取全部 ZIP 条目；xlsx 自身只按需解压工作表及关联 XML。 */
export function readZip(buf: Buffer, options: Partial<XlsxLimits> = {}): Map<string, Buffer> {
  const zip = zipReader(buf, resolveLimits(options));
  const out = new Map<string, Buffer>();
  for (const name of zip.entries.keys()) out.set(name, zip.get(name)!);
  return out;
}

const unesc = (s: string) => s.replace(/&(?:lt|gt|quot|apos|amp|#\d+|#x[\da-fA-F]+);/g, (entity) => {
  const named: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&" };
  if (entity in named) return named[entity]!;
  const n = entity.startsWith("&#x") ? parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1));
  if (!Number.isSafeInteger(n) || n < 1 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) validation("XML 字符实体非法");
  return String.fromCodePoint(n);
});

const attribute = (attrs: string, name: string) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs)?.slice(1).find((part) => part !== undefined);

function validateXmlText(text: string): void {
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/.test(text) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) validation("XML 文本或实体结构非法");
}

/** 最小 XML 提取前检查标签闭合；DTD/实体声明不属于支持范围。 */
function validateXml(source: string, root: string): string {
  const xml = source;
  const stack: string[] = [];
  const parents: Record<string, string> = root === "worksheet" ? { row: "sheetData", c: "row", sheetData: "worksheet" } : root === "sst" ? { si: "sst" } : root === "workbook" ? { sheets: "workbook", sheet: "sheets" } : { Relationship: "Relationships" };
  let offset = 0;
  let seenRoot = false;
  while (offset < xml.length) {
    const start = xml.indexOf("<", offset);
    if (start === -1) break;
    const text = xml.slice(offset, start);
    if (!stack.length && text.trim()) validation("XML 结构非法或包含不支持的声明");
    validateXmlText(text);
    if (xml.startsWith("<!--", start) || xml.startsWith("<?", start)) {
      const endMarker = xml.startsWith("<!--", start) ? "-->" : "?>";
      const end = xml.indexOf(endMarker, start + 4);
      if (end === -1) validation("XML 注释或声明结构截断");
      offset = end + endMarker.length;
      continue;
    }
    // 顺序扫描，避免未闭合标签令正则从每个 '<' 重试整段输入。
    let end = start + 1;
    let quote = "";
    for (; end < xml.length; end++) {
      const ch = xml[end]!;
      if (ch === "<") validation("XML 标签或属性结构非法");
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (end === xml.length) validation("XML 标签结构截断");
    const tag = xml.slice(start, end + 1);
    const match = /^<\/?([A-Za-z_][\w:.-]*)/.exec(tag);
    if (!match) validation("XML 结构非法或包含不支持的声明");
    const name = match[1]!;
    if (tag.startsWith("</")) {
      if (!/^<\/[A-Za-z_][\w:.-]*\s*>$/.test(tag) || stack.pop() !== name) validation("XML 标签结构不匹配");
    } else {
      if (!stack.length) {
        if (seenRoot || name !== root) validation(`XML 缺少有效的 ${root} 根节点`);
        seenRoot = true;
      }
      const parent = stack.at(-1);
      if (parents[name] && parent !== parents[name]) validation("XML 表格节点结构非法");
      const attrs = tag.slice(name.length + 1, tag.endsWith("/>") ? -2 : -1);
      const seenAttrs = new Set<string>();
      const attrPattern = /\s+([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
      let attrOffset = 0;
      while (attrOffset < attrs.length) {
        attrPattern.lastIndex = attrOffset;
        const attr = attrPattern.exec(attrs);
        if (!attr) {
          if (attrs.slice(attrOffset).trim()) validation("XML 属性结构非法");
          break;
        }
        if (seenAttrs.has(attr[1]!)) validation("XML 属性结构非法或重复");
        seenAttrs.add(attr[1]!);
        validateXmlText(attr[2] ?? attr[3]!);
        attrOffset = attrPattern.lastIndex;
      }
      if (!tag.endsWith("/>")) {
        if (stack.length >= 64) validation("XML 嵌套深度超过资源限额");
        stack.push(name);
      }
    }
    offset = end + 1;
  }
  const remaining = xml.slice(offset);
  validateXmlText(remaining);
  if (!seenRoot || stack.length || remaining.trim()) validation("XML 结构截断或损坏");
  return xml.replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, "");
}

/** 列号：A→1、AA→27（稀疏单元格靠它定位） */
function cellPosition(ref: string, limits: XlsxLimits): { column: number; row: number } {
  const m = /^([A-Z]{1,3})([1-9]\d*)$/.exec(ref);
  if (!m) validation("xlsx 单元格行列引用非法");
  let n = 0;
  for (const ch of m[1]!) n = n * 26 + (ch.charCodeAt(0) - 64);
  if (n > limits.maxColumns) validation("xlsx 列数超过资源限额（最大 XFD）");
  const row = Number(m[2]);
  if (!Number.isSafeInteger(row) || row > limits.maxRows) validation("xlsx 行号超过资源限额");
  return { column: n - 1, row };
}

export interface Sheet { name: string; rows: string[][] }

interface XmlElement { attrs: string; body: string }

/** 输入先经 validateXml；每次只向前扫描完整标签，精确比较名称而不搜索缺失的结束串。 */
function* xmlElements(xml: string, wanted: string): Generator<XmlElement> {
  let offset = 0;
  let active: { attrs: string; bodyStart: number } | undefined;
  while (offset < xml.length) {
    const start = xml.indexOf("<", offset);
    if (start === -1) break;
    let end = start + 1;
    let quote = "";
    for (; end < xml.length; end++) {
      const ch = xml[end]!;
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (end === xml.length) validation("XML 标签结构截断");
    const tag = xml.slice(start, end + 1);
    const match = /^<(\/?)([A-Za-z_][\w:.-]*)/.exec(tag);
    offset = end + 1;
    if (!match || match[2] !== wanted) continue;
    if (match[1] === "/") {
      if (!active) validation("XML 元素关闭结构非法");
      const element = { attrs: active.attrs, body: xml.slice(active.bodyStart, start) };
      active = undefined;
      yield element;
    } else {
      if (active) validation("XML 同名数据元素嵌套结构非法");
      const attrs = tag.slice(wanted.length + 1, tag.endsWith("/>") ? -2 : -1);
      if (tag.endsWith("/>")) yield { attrs, body: "" };
      else active = { attrs, bodyStart: offset };
    }
  }
  if (active) validation("XML 数据元素结构截断");
}

function parseSharedStrings(xml: string | undefined, limits: XlsxLimits): string[] {
  if (!xml) return [];
  xml = validateXml(xml, "sst");
  const out: string[] = [];
  let textBytes = 0;
  // <si>…</si>，其中可能有多个 <t>（富文本分片）→ 拼接
  for (const si of xmlElements(xml, "si")) {
    if (out.length >= limits.maxSharedStrings) validation("xlsx 共享字符串数量超过资源限额");
    const text = textValue(si.body);
    textBytes += Buffer.byteLength(text, "utf8");
    if (textBytes > limits.maxTextBytes) validation("xlsx 共享字符串文本超过资源预算");
    out.push(text);
  }
  return out;
}

function textValue(body: string): string {
  const parts: string[] = [];
  for (const text of xmlElements(body, "t")) {
    if (text.body.includes("<")) validation("XML 文本元素包含不支持的子节点");
    if (text.body) parts.push(unesc(text.body));
  }
  return parts.join("");
}

interface TableBudget { rows: number; cells: number; textBytes: number }

function parseSheet(xml: string, shared: string[], limits: XlsxLimits, budget: TableBudget): string[][] {
  xml = validateXml(xml, "worksheet");
  for (const dimension of xmlElements(xml, "dimension")) {
    const ref = attribute(dimension.attrs, "ref");
    if (!ref) validation("xlsx dimension 行列引用非法");
    const positions = ref.split(":");
    if (positions.length > 2) validation("xlsx dimension 行列引用非法");
    positions.forEach((position) => cellPosition(position, limits));
  }
  const rows: string[][] = [];
  let previousRow = 0;
  for (const rowM of xmlElements(xml, "row")) {
    if (++budget.rows > limits.maxRows) validation("xlsx 总行数超过资源限额");
    const rowRef = attribute(rowM.attrs, "r");
    const row = rowRef === undefined ? previousRow + 1 : Number(rowRef);
    if ((rowRef !== undefined && !/^[1-9]\d*$/.test(rowRef)) || !Number.isSafeInteger(row) || row <= previousRow || row > limits.maxRows) validation("xlsx 行引用非法或超过资源限额");
    previousRow = row;
    const cells: string[] = [];
    const columns = new Set<number>();
    for (const cM of xmlElements(rowM.body, "c")) {
      const attrs = cM.attrs;
      const body = cM.body;
      const ref = attribute(attrs, "r");
      const position = ref === undefined ? { column: cells.length, row } : cellPosition(ref, limits);
      const idx = position.column;
      if (idx >= limits.maxColumns) validation("xlsx 列数超过资源限额");
      if (position.row !== row) validation("xlsx 单元格行引用与所属行不一致");
      if (columns.has(idx)) validation("xlsx 行含重复单元格引用");
      columns.add(idx);
      const growth = Math.max(0, idx + 1 - cells.length);
      if (budget.cells + growth > limits.maxCells) validation("xlsx 物化单元格数量超过资源预算");
      budget.cells += growth;
      const type = attribute(attrs, "t") ?? "n";
      let value = "";
      if (type === "inlineStr") {
        value = textValue(body);
      } else {
        const v = xmlElements(body, "v").next().value?.body;
        if (type === "s") {
          if (v === undefined || !/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) >= shared.length) validation("xlsx 共享字符串索引非法");
          value = shared[Number(v)]!;
        } else if (v !== undefined) value = unesc(v);
        else if (type === "b") value = "false";
      }
      budget.textBytes += Buffer.byteLength(value, "utf8");
      if (budget.textBytes > limits.maxTextBytes) validation("xlsx 单元格输出文本超过资源预算");
      while (cells.length < idx) cells.push("");   // 稀疏单元格补空，保住列对齐
      cells[idx] = value;
    }
    rows.push(cells);
  }
  return rows;
}

/** 读取全部工作表（默认按 workbook.xml 的声明顺序） */
export function parseXlsx(buf: Buffer, options: Partial<XlsxLimits> = {}): Sheet[] {
  const limits = resolveLimits(options);
  const zip = zipReader(buf, limits);
  const workbook = zip.get("xl/workbook.xml")?.toString("utf8");
  if (!workbook) validation("不是有效的 xlsx（缺少 xl/workbook.xml）");
  const wb = validateXml(workbook, "workbook");
  const relationships = zip.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (!relationships) validation("xlsx 缺少工作簿关系 XML");
  const rels = validateXml(relationships, "Relationships");
  const shared = parseSharedStrings(zip.get("xl/sharedStrings.xml")?.toString("utf8"), limits);

  // r:id → 目标路径（工作表文件名不一定是 sheet1.xml）
  const relMap = new Map<string, string>();
  const chartRelationships = new Set<string>();
  for (const m of xmlElements(rels, "Relationship")) {
    const id = attribute(m.attrs, "Id");
    const target = attribute(m.attrs, "Target");
    if (!id || !target || relMap.has(id)) validation("xlsx 工作簿关系结构非法");
    if (attribute(m.attrs, "TargetMode") === "External") continue;
    relMap.set(id, target.replace(/^\/?xl\//, "").replace(/^\//, ""));
    const type = attribute(m.attrs, "Type");
    if (type === "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" || type === "http://purl.oclc.org/ooxml/officeDocument/relationships/chartsheet") chartRelationships.add(id);
  }

  const sheets: Sheet[] = [];
  const sheetRelationships = new Set<string>();
  const sheetTargets = new Set<string>();
  const budget: TableBudget = { rows: 0, cells: 0, textBytes: 0 };
  for (const m of xmlElements(wb, "sheet")) {
    if (sheetRelationships.size >= limits.maxEntries) validation("xlsx 工作表数量超过资源限额");
    const name = unesc(attribute(m.attrs, "name") ?? `Sheet${sheets.length + 1}`);
    const rid = attribute(m.attrs, "r:id");
    const target = rid ? relMap.get(rid) : undefined;
    if (!rid || !target) validation("xlsx 工作表关系或 XML 缺失");
    if (sheetRelationships.has(rid) || sheetTargets.has(target)) validation("xlsx 含重复工作表关系或目标");
    sheetRelationships.add(rid);
    sheetTargets.add(target);
    // 独立图表页没有可导入数据；其 ZIP 元数据和关系仍受同一限额约束。
    if (chartRelationships.has(rid)) {
      if (!zip.entries.has(`xl/${target}`)) validation("xlsx 工作表关系或 XML 缺失");
      continue;
    }
    const xml = target ? zip.get(`xl/${target}`)?.toString("utf8") : undefined;
    if (!xml) validation("xlsx 工作表关系或 XML 缺失");
    sheets.push({ name, rows: parseSheet(xml, shared, limits, budget) });
  }
  if (sheets.length === 0) validation("xlsx 中没有可读的工作表");
  return sheets;
}

/** 供导入管线复用：把某张表转成 CSV 文本（与 CSV 导入同一入口） */
export function sheetToCsv(rows: string[][]): string {
  return rows.map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\n");
}

/** 是否为 xlsx（ZIP 魔数）。用它而不是看文件后缀 —— 后缀是客户端说了算的 */
export function isXlsx(buf: Buffer): boolean {
  return buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}
