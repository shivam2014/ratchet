// @ts-check
/**
 * A delegated task is a brief, not a patch list. The harness hands the guard
 * the delegate's prompt before the child session exists, so the brief itself
 * is the thing to check.
 *
 * The check is structural on purpose. Guessing intent from prose is the least
 * stable kind of policy: "reads like a patch list" depends on wording, while
 * "carries the four walls" is a boolean. The block below is also what the
 * delegate reads, so satisfying the gate is the correct behaviour rather than
 * paperwork around it.
 */
import { createHash } from "node:crypto";
import { contentIsPlaceholder } from "./brief.mjs";
import { refuse, shellWord } from "./denial.mjs";

export const DELEGATE_RULE = "delegate-brief";
export const DELEGATE_FIELDS = Object.freeze(["goal", "walls", "verify", "open"]);
export const DELEGATE_FENCE = "delegate";

const OPENING_FENCE = /^( {0,3})(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)\s*$/;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const FIELD = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/;
const BRIEF_KEYS = ["prompt", "task", "instructions", "brief"];
const RESUME_TOOLS = new Set(["subagent"]);

/**
 * The field a tool actually reads. T3's delegate_task starts the child from
 * `task`; OpenCode's subagent and Claude's Task use `prompt`. A call carrying
 * two different briefs is ambiguous, because whichever one the guard picked,
 * the harness could start the child from the other one.
 */
const BRIEF_ORDER = {
  subagent: ["prompt", "task", "instructions", "brief"],
  delegate_task: ["task", "prompt", "instructions", "brief"],
  task: ["prompt", "task", "instructions", "brief"],
};

/** The field a tool reads, which is the field the fix must tell the caller to use. */
function briefField(tool) {
  return BRIEF_ORDER[String(tool ?? "").toLowerCase()]?.[0] ?? "prompt";
}

function sessionIdOf(input) {
  for (const key of ["sessionID", "session_id"]) {
    const value = input?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function shortText(value, max = 120) {
  if (typeof value !== "string") return null;
  const flat = value.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 3).trimEnd()}...` : flat;
}

/** The brief a harness put on the delegate call, and which field carried it. */
export function briefOf(input, tool) {
  const source = input && typeof input === "object" ? input : {};
  const order = BRIEF_ORDER[String(tool ?? "").toLowerCase()] ?? BRIEF_KEYS;
  const present = [];
  for (const key of BRIEF_KEYS) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) present.push({ key, text: value });
  }
  if (!present.length) return { text: "", field: null, conflict: [] };
  const chosen = order.map((key) => present.find((entry) => entry.key === key)).find(Boolean) ?? present[0];
  const conflict = present
    .filter((entry) => entry.key !== chosen.key && entry.text.trim() !== chosen.text.trim())
    .map((entry) => entry.key);
  return { text: chosen.text, field: chosen.key, conflict };
}

function emptyFields() {
  /** @type {Record<string, number>} */
  const lengths = {};
  for (const name of DELEGATE_FIELDS) lengths[name] = 0;
  return lengths;
}

/**
 * A field whose whole value is a template slot (`<the outcome>`) is the
 * template, not an answer. The open-field slot nests a pair (`"none: <why>"`),
 * so a plain regex on the ends would accept it; the depth check rejects it.
 */
function isTemplateSlot(text) {
  const value = String(text ?? "").trim();
  if (!value.startsWith("<") || !value.endsWith(">")) return false;
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "<") depth += 1;
    else if (ch === ">") {
      depth -= 1;
      if (depth < 0) return false;
      if (depth === 0 && i < value.length - 1) return false;
    }
  }
  return depth === 0;
}

function fieldIsFilled(text) {
  const value = String(text ?? "").trim();
  if (!value || contentIsPlaceholder(value)) return false;
  return !value.split("\n").every((line) => isTemplateSlot(line));
}

/**
 * Parse the first ```delegate block. Keys align with the opening fence, which
 * may be indented up to three spaces; a more indented line is value content, so
 * a sample inside a wall stays a sample. The first occurrence wins so a quoted
 * example cannot overwrite the real field.
 *
 * @param {string} text
 */
export function parseDelegateBrief(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let open = -1;
  let end = lines.length;
  let marker = "";
  let indent = 0;

  for (let i = 0; i < lines.length; i += 1) {
    if (open < 0) {
      const fence = OPENING_FENCE.exec(lines[i]);
      if (fence && fence[3].toLowerCase() === DELEGATE_FENCE) {
        open = i + 1;
        marker = fence[2];
        indent = fence[1].length;
      }
      continue;
    }
    // A longer fence can contain a shorter one as content, as Markdown allows.
    const closing = CLOSING_FENCE.exec(lines[i]);
    if (closing && closing[1][0] === marker[0] && closing[1].length >= marker.length) {
      end = i;
      break;
    }
  }

  if (open < 0) {
    return { found: false, closed: false, missing: [...DELEGATE_FIELDS], lengths: emptyFields(), openNone: false };
  }

  /** @type {Map<string, string[]>} */
  const values = new Map();
  const prefix = " ".repeat(indent);
  let current = null;
  for (let i = open; i < end; i += 1) {
    // A field aligned with the fence, or at column 0, is a key. Anything more
    // indented is content, which is how a quoted `verify:` sample stays inside
    // the walls it belongs to.
    const line = prefix && lines[i].startsWith(prefix) ? lines[i].slice(prefix.length) : lines[i];
    const field = FIELD.exec(line);
    if (field) {
      const key = field[1].toLowerCase();
      if (DELEGATE_FIELDS.includes(key) && !values.has(key)) {
        values.set(key, [field[2]]);
        current = key;
      } else {
        current = null;
      }
      continue;
    }
    if (current) values.get(current).push(line);
  }

  const lengths = emptyFields();
  const missing = [];
  for (const name of DELEGATE_FIELDS) {
    const value = (values.get(name) ?? []).join("\n").trim();
    const filled = fieldIsFilled(value);
    lengths[name] = filled ? value.length : 0;
    if (!filled) missing.push(name);
  }
  const openText = (values.get("open") ?? []).join("\n").trim();

  return {
    found: true,
    closed: end < lines.length,
    missing,
    lengths,
    openNone: /^none\s*:/i.test(openText),
  };
}

export const DELEGATE_TEMPLATE = [
  "```delegate",
  "goal: <the outcome in one sentence>",
  "walls: <what must not happen: paths, behaviours, regressions>",
  'verify: <the command or evidence that proves it>',
  'open: <what the delegate must investigate and may push back on, or "none: <why>">',
  "```",
].join("\n");

const TEMPLATE_NOTE = [
  "The delegate reads this block too, so it is the task, not paperwork around it.",
  "Ask for its own reading of the code and its proposed approach, and what it thinks you missed.",
].join("\n");

/** @param {{found: boolean, missing: string[]}} parsed @param {string} head */
function refusalText(parsed, head) {
  return [
    `Delegate refused: ${head}`,
    "",
    "A delegated task is given as walls, evidence, open questions and a verify command:",
    "",
    DELEGATE_TEMPLATE,
    "",
    TEMPLATE_NOTE,
    "",
    `Missing: ${parsed.missing.join(", ") || "nothing"}.`,
  ].join("\n");
}

/**
 * Every refusal in the guard has the same header. A delegate refusal names the
 * call as its trigger and the tool that carried the brief, and the structured
 * `delegate` record still travels in the decision and the event row.
 */
function delegateRefusal(contract, event, record, { head, parsed = null, detail = null, fix }) {
  const tool = String(event?.tool ?? "").toLowerCase();
  return refuse({
    subject: "delegate brief",
    rule: DELEGATE_RULE,
    trigger: "delegate",
    triggerText: tool || "call",
    contract,
    sessionId: event?.session_id ?? null,
    fix,
    detail: detail ?? refusalText(parsed, head),
    op: "delegate",
    runId: contract?.id ?? null,
    delegate: record,
  });
}

/**
 * The delegate policy. It needs no contract: the brief is the thing being
 * checked, and a repo with a live contract records the row against that run.
 * A contract may waive the block once, on the record, with
 * `ratchet approve --rule delegate-brief --reason "..."`.
 *
 * @param {any} contract
 * @param {any} event
 */
export function delegateDecision(contract, event) {
  const input = event?.input ?? {};
  const tool = String(event?.tool ?? "").toLowerCase();
  const { text, field, conflict } = briefOf(input, tool);
  const base = { paths: [], op: "delegate", runId: contract?.id ?? null };
  const record = {
    target_agent:
      typeof input.agent === "string"
        ? input.agent
        : typeof input.subagent_type === "string"
          ? input.subagent_type
          : null,
    description: shortText(input.description ?? input.label),
    brief_field: field,
    brief_sha256: text ? sha256(text) : null,
    brief_length: text.length,
    block: false,
    missing: [...DELEGATE_FIELDS],
    fields: emptyFields(),
    open_none: false,
  };

  if (!text) {
    return delegateRefusal(contract, event, record, {
      head: "the call carries no brief text. Pass the task in `prompt` (or `task`).",
      parsed: { found: false, missing: [...DELEGATE_FIELDS] },
      fix: `pass the brief in ${shellWord(briefField(tool))} as a delegate block with goal, walls, verify, open`,
    });
  }

  if (conflict.length) {
    const head =
      `Delegate refused: the call carries two different briefs (${[field, ...conflict].join(", ")}). ` +
      "The harness may start the child from either one, so pass one brief.";
    return delegateRefusal(contract, event, { ...record, conflict: [field, ...conflict] }, {
      head,
      detail: [head],
      fix: `pass one brief in ${shellWord(field)} and remove the different text from ${shellWord(conflict[0])}`,
    });
  }

  // A follow-up to a running child is a message, not a handoff. Only a tool
  // that declares a session id can resume; T3's delegate_task does not, so an
  // excess sessionID there is ignored rather than trusted.
  const resume = RESUME_TOOLS.has(tool) ? sessionIdOf(input) : null;
  // The harness resolves the id, so a fabricated one does not start a child.
  if (resume) {
    return {
      ...base,
      allow: true,
      reason: "delegate resume: the child already has its brief",
      delegate: { ...record, block: true, missing: [], resume: true, child_session_id: resume },
    };
  }

  const parsed = parseDelegateBrief(text);
  const brief = {
    ...record,
    block: parsed.found,
    missing: parsed.missing,
    fields: parsed.lengths,
    open_none: parsed.openNone,
  };

  if (!parsed.missing.length) {
    return {
      ...base,
      allow: true,
      reason: parsed.openNone ? "delegate brief complete (open: none)" : "delegate brief complete",
      delegate: brief,
    };
  }

  const waiver = (contract?.approvals ?? []).find((entry) => entry?.rule === DELEGATE_RULE);
  if (waiver) {
    return {
      ...base,
      allow: true,
      reason: `delegate brief waived: ${shortText(waiver.reason, 140) ?? "no reason recorded"}`,
      delegate: { ...brief, approved: true },
    };
  }

  let fix;
  if (!parsed.found) {
    fix = `add a delegate block to ${shellWord(field ?? briefField(tool))} with goal, walls, verify, open`;
  } else if (parsed.missing.length === DELEGATE_FIELDS.length) {
    fix = `fill in the delegate block fields: ${parsed.missing.join(", ")}`;
  } else {
    fix = `add the missing delegate block fields: ${parsed.missing.join(", ")}`;
  }
  return delegateRefusal(contract, event, brief, {
    head: parsed.found ? "the delegate block is incomplete." : "the brief has no ```delegate block.",
    parsed,
    fix,
  });
}
