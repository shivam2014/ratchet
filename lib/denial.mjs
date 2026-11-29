// @ts-check
/**
 * One refusal builder for the whole guard. Every refusal carries the same
 * header: the refused subject, the rule, the trigger, the caller, and the fix.
 * The fix is the sanctioned way out, already filled with the real path, run id,
 * rule id or budget number. Rule modules supply facts and detail lines; they do
 * not format their own denial.
 *
 * This module deliberately imports nothing from `decide.mjs` or `delegate.mjs`.
 * Both import it, so a move in the other direction would close an import cycle.
 */

export function sessionKey(sessionId) {
  return sessionId === undefined || sessionId === null ? "" : String(sessionId).trim();
}

/** How a contract answers `--force`: the lead session, a manual CLI, or a worker set. */
export function ownerOf(contract) {
  const lead = String(contract.session_id ?? "").trim();
  const workers = (Array.isArray(contract.aliases) ? contract.aliases : []).filter(Boolean);
  if (lead) return `lead ${lead}${workers.length ? ` (workers: ${workers.join(", ")})` : ""}`;
  if (workers.length) return `manual (workers: ${workers.join(", ")})`;
  return "manual";
}

/**
 * Who is calling, relative to a contract. The owner is the lead session, or
 * the CLI on a manual contract. A guest is a session bound with `task bind`.
 * A bystander was never bound, so the contract is not theirs to change.
 */
export function callerRole(contract, sessionId) {
  if (!contract) return "bystander";
  const id = sessionKey(sessionId);
  const lead = sessionKey(contract.session_id);
  if (!id) return String(contract.session_id ?? "").trim() ? "bystander" : "owner";
  if (lead && lead === id) return "owner";
  const aliases = (Array.isArray(contract.aliases) ? contract.aliases : []).map(sessionKey).filter(Boolean);
  return aliases.includes(id) ? "guest" : "bystander";
}

export function callerLabel(contract, sessionId) {
  if (!contract) return "bystander (no contract)";
  return `${callerRole(contract, sessionId)} of ${contract.id} (${ownerOf(contract)})`;
}

/** One line, for a command or a shell detail. */
export function oneLine(value, max = 160) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/**
 * Quote a value for a one-line denial. A command that already contains a
 * double quote is wrapped in single quotes so the trigger stays readable.
 */
export function quoted(value) {
  const text = String(value ?? "");
  if (!text.includes('"')) return `"${text}"`;
  if (!text.includes("'")) return `'${text}'`;
  return `"${text.replaceAll('"', '\\"')}"`;
}

/**
 * A shell word for a fix command. A plain value keeps the double quotes a
 * reader expects; a value carrying shell metacharacters is single-quoted so a
 * copy-paste run cannot expand it. A value with both quote kinds escapes the
 * double-quoted form.
 */
export function shellWord(value) {
  const text = String(value ?? "");
  if (!/["$`\\]/.test(text)) return `"${text}"`;
  if (!text.includes("'")) return `'${text}'`;
  return `"${text.replace(/[\\"`$]/g, (ch) => `\\${ch}`)}"`;
}

/**
 * A denial has one shape: the refused path (or command, or "delegate brief",
 * or "no contract") first, then the rule, the trigger, the caller's role and
 * the fix. Detail lines state the facts; they do not offer a route around the
 * rule. The fix is required: a refusal without a sanctioned way out is the bug
 * this shape exists to prevent.
 */
export function refuse({
  subject,
  rule,
  trigger = "path",
  triggerText = null,
  contract = null,
  sessionId = null,
  fix,
  detail = [],
  paths = [],
  op = "write",
  runId = null,
  ...rest
}) {
  const text = oneLine(subject, 200) || "no contract";
  const triggerValue = oneLine(triggerText ?? text, 200);
  const fixLine = String(fix ?? "").replace(/\s+/g, " ").trim();
  if (!fixLine) throw new Error(`refuse() requires a fix line for rule: ${rule}`);
  const triggerLine =
    trigger === "path"
      ? `path ${quoted(triggerValue)}`
      : trigger === "command"
        ? `command ${quoted(triggerValue)}`
        : trigger === "delegate"
          ? `delegate ${quoted(triggerValue)}`
          : trigger === "no contract"
            ? "no contract"
            : "none";
  const lines = [
    `${text}: denied`,
    `  rule:    ${rule}`,
    `  trigger: ${triggerLine}`,
    `  caller:  ${callerLabel(contract, sessionId)}`,
    `  fix:     ${fixLine}`,
    ...(Array.isArray(detail) ? detail : [detail])
      .filter(Boolean)
      .flatMap((line) => String(line).split("\n"))
      .map((line) => `  ${line}`),
  ];
  return {
    allow: false,
    reason: lines.join("\n"),
    paths,
    op,
    runId,
    rule,
    trigger,
    caller: callerRole(contract, sessionId),
    fix: fixLine,
    ...rest,
  };
}

/**
 * The segment list is the top-level shell split. A nested classifier reports
 * its own inner text, so resolve that to the outer piece that contains it.
 * Returns -1 when the segment is not present.
 */
function indexOfSegment(segments, text) {
  if (!text) return -1;
  const exact = segments.indexOf(text);
  if (exact >= 0) return exact;
  return segments.findIndex((segment) => segment.includes(text));
}

/**
 * The shell segment that named a refused path, when the line had several.
 * The classifier's `pathSegments` provenance wins: a path mentioned by an
 * earlier read (`echo lib/a.ts`) must not blame that read for a later write.
 * Text matching is a fallback, and only when exactly one segment contains the
 * candidate, because any looser match can name the wrong piece.
 *
 * @param {any} cls a classifyBash result
 * @param {string[]} [candidates] the raw and normalised paths of the denial
 */
export function segmentFor(cls, candidates = []) {
  const segments = Array.isArray(cls?.segments) ? cls.segments : [];
  if (!segments.length) return null;
  const needles = candidates.map((value) => String(value ?? "")).filter(Boolean);
  const origins = Array.isArray(cls?.pathSegments) ? cls.pathSegments : [];

  // A path's recorded origin outranks the classifier's single `segment`: on a
  // line with a hard rule, that one names the rule's piece, not the write. A
  // nested origin (a `$(...)` body) resolves to the outer piece carrying it.
  let recorded = false;
  for (const needle of needles) {
    const origin = origins.find((entry) => entry?.path === needle);
    if (!origin) continue;
    recorded = true;
    const index = indexOfSegment(segments, origin.segment);
    if (index >= 0) return { text: segments[index], index, total: segments.length };
  }
  // An origin that cannot be located must not fall through to a guess.
  if (recorded) return null;

  // No origin was recorded: text matching is safe only for a unique mention.
  for (const needle of needles) {
    const hits = [];
    segments.forEach((segment, index) => {
      if (segment.includes(needle)) hits.push(index);
    });
    if (hits.length === 1) {
      return { text: segments[hits[0]], index: hits[0], total: segments.length };
    }
  }

  // With no path to place, the classifier already named the piece it tripped.
  if (cls.segment) {
    const index = segments.indexOf(cls.segment);
    return { text: cls.segment, index, total: segments.length };
  }
  return null;
}

export function segmentDetail(cls, candidates = []) {
  const hit = segmentFor(cls, candidates);
  if (!hit) return null;
  if (hit.total < 2) return null;
  return hit.index >= 0
    ? `segment: ${hit.index + 1} of ${hit.total}: ${oneLine(hit.text)}`
    : `segment: ${oneLine(hit.text)}`;
}
