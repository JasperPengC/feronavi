// @vitest-environment node
import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DomainError } from "../src/shared/errors.ts";
import { parseXlsx, readZip } from "../src/server/lib/xlsx.ts";

type ZipFile = { name: string; text: string; method?: number; size?: number; flags?: number; raw?: Buffer; descriptor?: "missing" | "unsigned" };

// 故意不依赖生产 ZIP 实现：可生成真实小型 deflate 和单独伪造中央目录元数据。
function archive(files: ZipFile[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const data = Buffer.from(file.text);
    const method = file.method ?? 8;
    const raw = file.raw ?? (method === 8 ? deflateRawSync(data) : data);
    const size = file.size ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(file.flags ?? 0, 6);
    local.writeUInt16LE(method, 8);
    const hasDescriptor = ((file.flags ?? 0) & 8) !== 0;
    local.writeUInt32LE(hasDescriptor ? 0 : crc32(data), 14);
    local.writeUInt32LE(hasDescriptor ? 0 : raw.length, 18);
    local.writeUInt32LE(hasDescriptor ? 0 : size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, raw);
    const descriptor = Buffer.alloc(hasDescriptor && file.descriptor !== "missing" ? 16 : 0);
    if (descriptor.length) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc32(data), 4);
      descriptor.writeUInt32LE(raw.length, 8);
      descriptor.writeUInt32LE(size, 12);
    }
    const descriptorData = file.descriptor === "unsigned" ? descriptor.subarray(4) : descriptor;
    locals.push(descriptorData);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(file.flags ?? 0, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc32(data), 16);
    header.writeUInt32LE(raw.length, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += local.length + name.length + raw.length + descriptorData.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const workbook = '<workbook><sheets><sheet name="需求" sheetId="1" r:id="rId1"/></sheets></workbook>';
const relationships = '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>';
function xlsx(sheet: string, shared?: string, extra: ZipFile[] = []): Buffer {
  return archive([
    { name: "xl/workbook.xml", text: workbook },
    { name: "xl/_rels/workbook.xml.rels", text: relationships },
    { name: "xl/worksheets/sheet1.xml", text: sheet },
    ...(shared === undefined ? [] : [{ name: "xl/sharedStrings.xml", text: shared }]),
    ...extra,
  ]);
}
const worksheet = (rows: string, dimension = "") => `<worksheet>${dimension}<sheetData>${rows}</sheetData></worksheet>`;
const cell = (ref: string, value = "ok") => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;

it("独立图表页不会妨碍导入同一工作簿的数据表", () => {
  const buf = archive([
    { name: "xl/workbook.xml", text: '<workbook><sheets><sheet name="图表" r:id="chart"/><sheet name="数据" r:id="data"/></sheets></workbook>' },
    { name: "xl/_rels/workbook.xml.rels", text: '<Relationships><Relationship Id="chart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet1.xml"/><Relationship Id="data" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: "xl/chartsheets/sheet1.xml", text: '<chartsheet><drawing r:id="drawing"/></chartsheet>' },
    { name: "xl/worksheets/sheet1.xml", text: worksheet(`<row>${cell("A1", "标题")}</row>`) },
  ]);
  expect(parseXlsx(buf)).toEqual([{ name: "数据", rows: [["标题"]] }]);
});

function multiSheet(sheets: string[]): Buffer {
  return archive([
    { name: "xl/workbook.xml", text: `<workbook><sheets>${sheets.map((_, i) => `<sheet name="Sheet${i + 1}" sheetId="${i + 1}" r:id="r${i + 1}"/>`).join("")}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", text: `<Relationships>${sheets.map((_, i) => `<Relationship Id="r${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>` },
    ...sheets.map((text, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, text })),
  ]);
}

function validation(action: () => unknown, reason: RegExp): void {
  let error: unknown;
  try { action(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(DomainError);
  expect(error).toMatchObject({ code: "VALIDATION", httpStatus: 400 });
  expect((error as Error).message).toMatch(reason);
}

describe("XLSX ZIP 资源与结构边界", () => {
  it("正常小型 deflate 与 stored ZIP 都读取真实文本", () => {
    const files = readZip(archive([{ name: "a", text: "你好" }, { name: "b", text: "stored", method: 0 }]));
    expect(files.get("a")?.toString()).toBe("你好");
    expect(files.get("b")?.toString()).toBe("stored");
  });

  it("解压前拒绝声明超过单条预算的文件", () => {
    validation(() => readZip(archive([{ name: "a", text: "x", size: 65 }]), { maxEntryBytes: 64 }), /限额|预算/);
  });

  it("真实 deflate 输出不能通过伪造小尺寸绕过单条预算", () => {
    validation(() => readZip(archive([{ name: "a", text: "x".repeat(128), size: 1 }]), { maxEntryBytes: 64 }), /限额|预算/);
  });

  it("所有条目的声明尺寸合计受总预算约束", () => {
    validation(() => readZip(archive([{ name: "a", text: "a".repeat(40) }, { name: "b", text: "b".repeat(40) }]), { maxTotalBytes: 64 }), /限额|预算/);
  });

  it("拒绝伪造的解压尺寸，即使实际输出未超过预算", () => {
    validation(() => readZip(archive([{ name: "a", text: "abc", size: 2 }])), /尺寸|大小/);
  });

  it("stored 条目也必须满足声明和实际尺寸一致", () => {
    validation(() => readZip(archive([{ name: "a", text: "abc", method: 0, size: 2 }])), /尺寸|大小/);
  });

  it("中央目录条目数在解压前受预算约束", () => {
    validation(() => readZip(archive([{ name: "a", text: "1" }, { name: "b", text: "2" }]), { maxEntries: 1 }), /限额|预算/);
  });

  it("收紧预算的调用参数不能提高默认 Excel 列上限", () => {
    validation(() => parseXlsx(xlsx(worksheet(`<row r="1">${cell("XFE1")}</row>`)), { maxColumns: 20000 }), /列/);
  });

  it.each([
    ["重复条目", () => archive([{ name: "a", text: "1" }, { name: "a", text: "2" }])],
    ["路径穿越", () => archive([{ name: "../a", text: "1" }])],
    ["加密标记", () => archive([{ name: "a", text: "1", flags: 1 }])],
    ["不支持压缩方法", () => archive([{ name: "a", text: "1", method: 99 }])],
    ["截断 EOCD", () => archive([{ name: "a", text: "1" }]).subarray(0, -1)],
    ["截断本地头", () => { const b = archive([{ name: "a", text: "1" }]); const cd = b.readUInt32LE(b.length - 6); b.writeUInt32LE(cd - 2, cd + 42); return b; }],
    ["损坏中央目录", () => { const b = archive([{ name: "a", text: "1" }]); b.writeUInt32LE(0, b.readUInt32LE(b.length - 6)); return b; }],
    ["中央目录尺寸伪造", () => { const b = archive([{ name: "a", text: "1" }]); b.writeUInt32LE(1, b.length - 10); return b; }],
    ["本地头压缩方法不一致", () => { const b = archive([{ name: "a", text: "1" }]); b.writeUInt16LE(0, 8); return b; }],
    ["中央目录压缩长度越界", () => { const b = archive([{ name: "a", text: "1" }]); b.writeUInt32LE(100000, b.readUInt32LE(b.length - 6) + 20); return b; }],
  ])("%s 返回领域验证错误", (_name, fixture) => {
    validation(() => readZip(fixture()), /ZIP|压缩|条目|路径|目录/);
  });

  it("无法解压的流返回验证错误", () => {
    validation(() => readZip(archive([{ name: "a", text: "1", raw: Buffer.from([255]) }])), /解压|压缩/);
  });

  it("deflate 结束后多余的字节不能冒充压缩数据尺寸", () => {
    const raw = Buffer.concat([deflateRawSync(Buffer.from("abc")), Buffer.from([0])]);
    validation(() => readZip(archive([{ name: "a", text: "abc", raw }])), /压缩|尺寸/);
  });

  it("真实内容与 ZIP CRC 不一致时拒绝", () => {
    validation(() => readZip(archive([{ name: "a", text: "abc", raw: deflateRawSync(Buffer.from("xyz")) }])), /CRC|校验/);
  });

  it("真实输出也受收紧后的总解压预算约束", () => {
    validation(() => readZip(archive([{ name: "a", text: "x".repeat(128), size: 1 }]), { maxTotalBytes: 64 }), /限额|预算/);
  });

  it("带签名与无签名的数据描述符均可读取", () => {
    const files = readZip(archive([{ name: "a", text: "a", flags: 8 }, { name: "b", text: "b", flags: 8, descriptor: "unsigned" }]));
    expect([...files.values()].map((value) => value.toString())).toEqual(["a", "b"]);
  });

  it("数据描述符标记不能掩盖缺失的描述符", () => {
    validation(() => readZip(archive([{ name: "a", text: "a", flags: 8, descriptor: "missing" }])), /ZIP|描述符/);
  });

  it("本地头与中央目录的 CRC 必须一致", () => {
    const zip = archive([{ name: "a", text: "a" }]);
    zip.writeUInt32LE(0, 14);
    validation(() => readZip(zip), /ZIP|CRC|校验/);
  });

  it("无关条目仍计入 XLSX 中央目录预算", () => {
    validation(() => parseXlsx(xlsx(worksheet(""), undefined, [{ name: "media.bin", text: "x", size: 1000 }]), { maxEntryBytes: 500 }), /限额|预算/);
  });
});

describe("XLSX 表格物化边界", () => {
  it("重复工作表关系在空表上也必须拒绝", () => {
    const zip = archive([
      { name: "xl/workbook.xml", text: '<workbook><sheets><sheet name="一" r:id="r1"/><sheet name="二" r:id="r1"/><sheet name="三" r:id="r1"/><sheet name="四" r:id="r1"/></sheets></workbook>' },
      { name: "xl/_rels/workbook.xml.rels", text: '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>' },
      { name: "xl/worksheets/sheet1.xml", text: worksheet("") },
    ]);
    validation(() => parseXlsx(zip, { maxRows: 1, maxCells: 1, maxTextBytes: 1 }), /重复|工作表/);
  });

  it("不同工作表关系指向同一规范化目标也必须拒绝", () => {
    const zip = archive([
      { name: "xl/workbook.xml", text: '<workbook><sheets><sheet name="一" r:id="r1"/><sheet name="二" r:id="r2"/></sheets></workbook>' },
      { name: "xl/_rels/workbook.xml.rels", text: '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/><Relationship Id="r2" Target="/xl/worksheets/sheet1.xml"/></Relationships>' },
      { name: "xl/worksheets/sheet1.xml", text: worksheet("") },
    ]);
    validation(() => parseXlsx(zip), /重复|工作表/);
  });

  it("row 命名空间扩展元素不属于数据行候选", () => {
    const extension = '<row:x xmlns:row="urn:extension" r="100001"></row:x>';
    const sheet = worksheet(`${extension.repeat(32)}<row r="1">${cell("A1")}</row>`);
    expect(parseXlsx(xlsx(sheet), { maxRows: 1 })[0]!.rows).toEqual([["ok"]]);
  });

  it("c 命名空间扩展元素不属于单元格候选", () => {
    const extension = '<c:x xmlns:c="urn:extension" r="ZZZZ1"></c:x>';
    const sheet = worksheet(`<row r="1">${extension.repeat(32)}${cell("A1")}</row>`);
    expect(parseXlsx(xlsx(sheet), { maxCells: 1 })[0]!.rows).toEqual([["ok"]]);
  });

  it("si 命名空间扩展元素不改变共享字符串索引", () => {
    const shared = '<sst xmlns:si="urn:extension"><si:x><t>shadow</t></si:x><si><t>ok</t></si></sst>';
    const sheet = worksheet('<row r="1"><c r="A1" t="s"><v>0</v></c></row>');
    expect(parseXlsx(xlsx(sheet, shared), { maxSharedStrings: 1 })[0]!.rows).toEqual([["ok"]]);
  });

  it("dimension 和缓存值的命名空间扩展元素不属于同名数据标签", () => {
    const sheet = worksheet('<row r="1"><c r="A1"><v:x xmlns:v="urn:extension">shadow</v:x><v>ok</v></c></row>', '<dimension:x xmlns:dimension="urn:extension"/>');
    expect(parseXlsx(xlsx(sheet))[0]!.rows).toEqual([["ok"]]);
  });

  it("稀疏列仍保持对齐，XFD 是合法最后一列", () => {
    const [sheet] = parseXlsx(xlsx(worksheet(`<row r="1">${cell("A1", "甲")}${cell("C1", "丙")}${cell("XFD1", "尾")}</row>`)));
    expect(sheet!.rows[0]!.slice(0, 3)).toEqual(["甲", "", "丙"]);
    expect(sheet!.rows[0]!).toHaveLength(16384);
    expect(sheet!.rows[0]![16383]).toBe("尾");
  });

  it.each(["XFE1", "ZZZZ1", "A0", "A100001", "A99999999999999999", "a1", "garbage"])("非法单元格引用 %s 返回验证错误", (ref) => {
    validation(() => parseXlsx(xlsx(worksheet(`<row r="1">${cell(ref)}</row>`))), /行|列|引用/);
  });

  it("声明 dimension 超过行列上限也拒绝", () => {
    validation(() => parseXlsx(xlsx(worksheet("", '<dimension ref="A1:ZZZZ1"/>'))), /行|列|引用/);
  });

  it("单元格行引用必须与所属 row 一致", () => {
    validation(() => parseXlsx(xlsx(worksheet(`<row r="1">${cell("A2")}</row>`))), /行|引用/);
  });

  it("超限的行声明和自闭合行不能绕过行预算", () => {
    validation(() => parseXlsx(xlsx(worksheet('<row r="1"/><row r="2"/><row r="3"/>')), { maxRows: 2 }), /行|预算|限额/);
  });

  it("稀疏列补空计入累计物化单元格预算", () => {
    validation(() => parseXlsx(xlsx(worksheet(`<row r="1">${cell("D1")}</row>`)), { maxCells: 3 }), /单元格|预算|限额/);
  });

  it("单元格预算跨行累计", () => {
    validation(() => parseXlsx(xlsx(worksheet(`<row r="1">${cell("B1")}</row><row r="2">${cell("B2")}</row>`)), { maxCells: 3 }), /单元格|预算|限额/);
  });

  it.each([
    [{ maxRows: 1 }, /行|预算|限额/],
    [{ maxCells: 3 }, /单元格|预算|限额/],
    [{ maxTextBytes: 7 }, /文本|预算|限额/],
  ])("全部工作表共享同一份物化预算 %o", (limits, reason) => {
    const sheet = worksheet(`<row r="1">${cell("B1", "abcd")}</row>`);
    validation(() => parseXlsx(multiSheet([sheet, sheet]), limits), reason);
  });

  it("恰好达到行、列、单元格和文本预算仍能读取", () => {
    const sheet = worksheet(`<row r="1">${cell("B1", "abcd")}</row>`);
    expect(parseXlsx(xlsx(sheet), { maxRows: 1, maxColumns: 2, maxCells: 2, maxTextBytes: 4 })[0]!.rows).toEqual([["", "abcd"]]);
  });

  it("注释中的伪单元格不会占用或绕过真实表格预算", () => {
    const sheet = worksheet(`<!--<row r="100001">${cell("ZZZZ100001")}</row>--><row r="1">${cell("A1")}</row>`);
    expect(parseXlsx(xlsx(sheet), { maxRows: 1, maxCells: 1 })[0]!.rows).toEqual([["ok"]]);
  });

  it("无引用的单元格也不能绕过列预算", () => {
    validation(() => parseXlsx(xlsx(worksheet('<row><c><v>1</v></c><c><v>2</v></c></row>')), { maxColumns: 1 }), /列/);
  });

  it("共享字符串条目计数受预算约束", () => {
    validation(() => parseXlsx(xlsx(worksheet(""), '<sst><si><t>甲</t></si><si><t>乙</t></si></sst>'), { maxSharedStrings: 1 }), /共享字符串|预算|限额/);
  });

  it("共享字符串实际 UTF-8 文本受预算约束", () => {
    validation(() => parseXlsx(xlsx(worksheet(""), '<sst><si><t>中文</t></si></sst>'), { maxTextBytes: 5 }), /文本|预算|限额/);
  });

  it("重复共享字符串引用产生的输出也计入文本预算", () => {
    validation(() => parseXlsx(xlsx(worksheet('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>0</v></c></row>'), '<sst><si><t>abcd</t></si></sst>'), { maxTextBytes: 7 }), /文本|预算|限额/);
  });

  it("不存在的共享字符串索引不能静默变空", () => {
    validation(() => parseXlsx(xlsx(worksheet('<row r="1"><c r="A1" t="s"><v>1</v></c></row>'), '<sst><si><t>ok</t></si></sst>')), /共享字符串/);
  });

  it("空内联富文本片段不会吞掉后续文本的 XML 结构", () => {
    const sheet = worksheet('<row r="1"><c r="A1" t="inlineStr"><is><r><t/></r><r><t>ok</t></r></is></c></row>');
    expect(parseXlsx(xlsx(sheet))[0]!.rows).toEqual([["ok"]]);
  });

  it("4000 个空共享富文本片段按顺序读取且结果保持正确", () => {
    const shared = `<sst><si>${"<r><t/></r>".repeat(4000)}<r><t>ok</t></r></si></sst>`;
    const sheet = worksheet('<row r="1"><c r="A1" t="s"><v>0</v></c></row>');
    const value = parseXlsx(xlsx(sheet, shared))[0]!.rows[0]![0]!;
    expect(value.length).toBe(2);
    expect(value).toBe("ok");
  });

  it("t 命名空间扩展元素不属于富文本片段", () => {
    const shared = '<sst xmlns:t="urn:extension"><si><t:x>shadow</t:x><t>ok</t></si></sst>';
    const sheet = worksheet('<row r="1"><c r="A1" t="s"><v>0</v></c></row>');
    expect(parseXlsx(xlsx(sheet, shared))[0]!.rows).toEqual([["ok"]]);
  });

  it("富文本标签中引号内的大于号和关闭标签空白按 XML 结构读取", () => {
    const shared = '<sst><si><t marker=">">ok</t ><t/></si ></sst>';
    const sheet = worksheet('<row r="1"><c r="A1" t="s"><v>0</v></c></row>');
    expect(parseXlsx(xlsx(sheet, shared))[0]!.rows).toEqual([["ok"]]);
  });

  it("自闭合行属性中的大于号不吞掉后续行", () => {
    const sheet = worksheet(`<row r="1" marker=">"/><row r="2">${cell("A2")}</row>`);
    expect(parseXlsx(xlsx(sheet))[0]!.rows).toEqual([[], ["ok"]]);
  });

  it("行与单元格关闭标签允许 XML 空白", () => {
    const row = '<row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c ></row >';
    expect(parseXlsx(xlsx(worksheet(row)))[0]!.rows).toEqual([["ok"]]);
  });

  it.each([
    '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></row></sheetData></worksheet>',
    '<!DOCTYPE worksheet [<!ENTITY x "secret">]><worksheet><sheetData/></worksheet>',
    '<worksheet><sheetData><row r="1"><c r=bad><v>1</v></c></row></sheetData></worksheet>',
    '<worksheet><sheetData><row r="1"><c r="A1" r="B1"><v>1</v></c></row></sheetData></worksheet>',
    '<worksheet><sheetData><row r="1"><c r="A1"><v>&unknown;</v></c></row></sheetData></worksheet>',
    '<worksheet><row r="1"><c r="A1"><v>1</v></c></row></worksheet>',
    '<worksheet><sheetData><row r="1"><row r="2"/></row></sheetData></worksheet>',
  ])("非法 XML 结构明确返回验证错误", (xml) => {
    validation(() => parseXlsx(xlsx(xml)), /XML|结构/);
  });

  it("XML 深层嵌套在小夹具上直接拒绝", () => {
    validation(() => parseXlsx(xlsx(`<worksheet>${"<x>".repeat(65)}${"</x>".repeat(65)}</worksheet>`)), /XML|嵌套/);
  });

  it("显式闭合的 dimension 也检查列上限", () => {
    validation(() => parseXlsx(xlsx(worksheet("", '<dimension ref="A1:ZZZZ1"></dimension>'))), /行|列|引用/);
  });

  it("空单元格和自闭合行保留表格结构", () => {
    expect(parseXlsx(xlsx(worksheet('<row r="1"><c r="A1"/><c r="C1"><v>3</v></c></row><row r="2"/>')))[0]!.rows).toEqual([["", "", "3"], []]);
  });

  it("独立 openpyxl 生成的多表、中文、数字与稀疏数据兼容", () => {
    // openpyxl 3.1.5 生成的原始 ZIP；固化后测试无需 Python 或本机路径。
    const fixture = Buffer.from([
      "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",
      "AAAKAAoAhAIAAI4SAAAAAA==",
    ].join(""), "base64");
    expect(parseXlsx(fixture)).toEqual([
      { name: "需求", rows: [["标题", "数字"], ['含逗号, 与引号"', "5"]] },
      { name: "设计", rows: [["甲", "", "丙"]] },
    ]);
  });
});
