import { argumentError } from "./errors.mjs";
const globals = [
  "url",
  "endpoint",
  "token",
  "project",
  "json",
  "help",
  "version",
  "timeout",
];
const flags = new Set(["json", "help", "version", "token-stdin"]);
const commands = {
  "auth login": ["token-stdin"],
  "auth status": [],
  "auth logout": [],
  "project list": ["page", "page-size"],
  "project get": [],
  "project members": [],
  "work-item list": [
    "assignee",
    "iteration",
    "release",
    "status",
    "type",
    "query",
    "page",
    "page-size",
  ],
  "work-item get": [],
  "work-item create": [
    "title",
    "type",
    "description",
    "description-file",
    "priority",
    "assignee",
    "iteration",
    "release",
    "parent",
    "start-date",
    "due-date",
    "request-id",
  ],
  "work-item update": [
    "expected-version",
    "title",
    "description",
    "description-file",
    "priority",
    "iteration",
    "release",
    "start-date",
    "due-date",
    "request-id",
  ],
  "docs list": [],
  "docs get": [],
  "docs search": ["limit"],
  "iteration list": [],
  "iteration report": [],
  "release list": [],
  "release check": [],
  "code search": ["names"],
  "code execute": ["file", "input", "input-file", "request-id"],
  "code request": [],
  "code cancel": [],
  "plan show": [],
  "plan commit": ["hash", "version", "request-id"],
};
const onePositional = new Set([
  "project get",
  "project members",
  "work-item get",
  "work-item update",
  "docs get",
  "docs search",
  "iteration report",
  "release check",
  "code search",
  "code request",
  "code cancel",
  "plan show",
  "plan commit",
]);
const projectRequired = new Set([
  "work-item list",
  "work-item create",
  "docs list",
  "docs search",
  "iteration list",
  "iteration report",
  "release list",
  "release check",
]);
export const uuid = (value) =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(
    value,
  );
export function number(value, min, max) {
  if (
    !/^\d+$/u.test(String(value)) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < min ||
    Number(value) > max
  )
    throw argumentError();
  return Number(value);
}
export function parseArgs(argv) {
  const options = {},
    positional = [];
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    if (arg === "-h") arg = "--help";
    if (arg === "-v") arg = "--version";
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    const match = /^--([a-z][a-z-]*)(?:=(.*))?$/u.exec(arg);
    if (!match || Object.hasOwn(options, match[1])) throw argumentError();
    const key = match[1];
    if (
      flags.has(key) &&
      !(
        key === "version" &&
        (match[2] !== undefined ||
          (argv[i + 1] && !argv[i + 1].startsWith("--")))
      )
    ) {
      if (match[2] !== undefined) throw argumentError();
      options[key] = true;
    } else {
      const value = match[2] ?? argv[++i];
      if (value === undefined || value.startsWith("--") || !value.length)
        throw argumentError();
      options[key] = value;
    }
  }
  const command = positional.slice(0, 2).join(" "),
    args = positional.slice(2);
  if (!positional.length && (options.help || options.version)) {
    if (Object.keys(options).some((key) => !globals.includes(key)))
      throw argumentError();
    return { command: "", args, options };
  }
  if (!Object.hasOwn(commands, command)) throw argumentError();
  if (
    Object.keys(options).some(
      (key) => ![...globals, ...commands[command]].includes(key),
    )
  )
    throw argumentError();
  if (args.length !== (onePositional.has(command) ? 1 : 0))
    throw argumentError();
  if (
    (options.url && options.endpoint) ||
    (options.description !== undefined &&
      options["description-file"] !== undefined) ||
    (options.input !== undefined && options["input-file"] !== undefined)
  )
    throw argumentError();
  for (const key of ["project", "iteration", "release", "parent"])
    if (options[key] !== undefined && !uuid(options[key]))
      throw argumentError();
  if (
    options.assignee !== undefined &&
    options.assignee !== "me" &&
    !uuid(options.assignee)
  )
    throw argumentError();
  if (
    onePositional.has(command) &&
    !["docs search", "code search", "code request", "code cancel"].includes(
      command,
    ) &&
    !uuid(args[0])
  )
    throw argumentError();
  if (
    ["code request", "code cancel"].includes(command) &&
    (!args[0] || args[0].length > 128)
  )
    throw argumentError();
  for (const key of ["request-id"])
    if (options[key] && options[key].length > 128) throw argumentError();
  for (const [key, min, max] of [
    ["page", 1, 1000000],
    ["page-size", 1, 100],
    ["expected-version", 1, Number.MAX_SAFE_INTEGER],
    ["version", 1, Number.MAX_SAFE_INTEGER],
    ["limit", 1, 20],
    ["timeout", 1, 600000],
  ])
    if (
      options[key] !== undefined &&
      !(key === "version" && options[key] === true)
    )
      options[key] = number(options[key], min, max);
  if (
    options.type &&
    !["TASK", "REQUIREMENT", "DEFECT", "SUBTASK"].includes(options.type)
  )
    throw argumentError();
  if (
    options.priority &&
    !["LOWEST", "LOW", "MEDIUM", "HIGH", "URGENT"].includes(options.priority)
  )
    throw argumentError();
  for (const key of ["start-date", "due-date"])
    if (
      options[key] &&
      (!/^\d{4}-\d{2}-\d{2}$/u.test(options[key]) ||
        !Number.isFinite(new Date(options[key]).getTime()) ||
        new Date(options[key]).toISOString().slice(0, 10) !== options[key])
    )
      throw argumentError();
  if (options.help || options.version === true)
    return { command, args, options };
  if (
    command === "work-item create" &&
    (!options.title || (options.type === "SUBTASK" && !options.parent))
  )
    throw argumentError();
  if (
    command === "work-item update" &&
    (!options["expected-version"] ||
      ![
        "title",
        "description",
        "description-file",
        "priority",
        "iteration",
        "release",
        "start-date",
        "due-date",
      ].some((key) => options[key] !== undefined))
  )
    throw argumentError();
  if (command === "code execute" && !options.file) throw argumentError();
  if (
    command === "plan commit" &&
    (!/^[a-f0-9]{64}$/u.test(options.hash ?? "") || !options.version)
  )
    throw argumentError();
  if (options.names) {
    options.names = options.names.split(",");
    if (
      options.names.some(
        (name) => !/^[a-zA-Z][a-zA-Z0-9.]{0,127}$/u.test(name),
      ) ||
      new Set(options.names).size !== options.names.length
    )
      throw argumentError();
  }
  return { command, args, options };
}
export function checkProject(command, project) {
  if (projectRequired.has(command) && !uuid(project)) throw argumentError();
}
export const HELP = `feronavi 0.1.0 — Feronavi Code Mode v1\n\nUsage: feronavi <command> [options]\n\n${Object.entries(
  commands,
)
  .map(
    ([name, opts]) =>
      `  ${name}${onePositional.has(name) ? " ID|QUERY" : ""}${opts.map((opt) => ` --${opt}`).join("")}`,
  )
  .join(
    "\n",
  )}\n\nGlobal: --url URL | --endpoint URL, --token TOKEN, --project UUID, --json, --timeout 1..600000, --help, --version\nEnvironment: FERONAVI_URL, FERONAVI_ENDPOINT, FERONAVI_TOKEN, FERONAVI_PROJECT, FERONAVI_CONFIG, FERONAVI_REQUEST_TIMEOUT_MS\nWrites prepare a plan. plan commit requires stdin and stderr TTY and a human yes.\n`;
