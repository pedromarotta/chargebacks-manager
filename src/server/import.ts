import { isReasonCode, type ReasonCode } from "./domain";
import { APPROVAL_THRESHOLD_CENTS } from "./disputes/rules";

export const EXPECTED_COLUMNS = [
  "case_id",
  "client",
  "card_last4",
  "merchant",
  "amount",
  "currency",
  "reason_code",
  "opened_at",
  "due_at",
  "merchant_response",
] as const;
type Column = (typeof EXPECTED_COLUMNS)[number];

export interface ValidDisputeRow {
  caseId: string;
  client: string;
  cardLast4: string;
  merchant: string;
  amountCents: number;
  currency: string;
  reasonCode: ReasonCode;
  openedAt: Date | null;
  dueAt: Date;
  merchantResponse: string | null;
}

export type ParsedRow =
  | { rowNumber: number; valid: true; row: ValidDisputeRow }
  | { rowNumber: number; valid: false; caseId: string | null; reasons: string[] };

export type ParsedFile = { ok: true; rows: ParsedRow[] } | { ok: false; error: string };

/** Minimal RFC 4180 parser: quoted fields, escaped quotes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

// Our own random IDs (UUID v4 with at least one letter). Their digits can pass Luhn by chance.
const UUID_RE = /\b(?=[0-9a-f-]{0,35}[a-f])[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g;

interface Span {
  start: number;
  end: number;
}

// Same length, so spans found in the masked text also fit the original.
const maskIds = (value: string) => value.replace(UUID_RE, (id) => "|".repeat(id.length));
const digitsOf = (value: string) => value.replace(/\D/g, "");

// The usual ways to group a card number, and 13–19 unbroken digits. The lookahead lets matches overlap:
// in "4821 4111 1111 1111 1111" the first four groups must not hide the real number.
const CARD_SHAPES = [[4, 4, 4, 4], [4, 4, 4, 4, 3], [4, 6, 5], [4, 6, 4], [4, 3, 3, 3], [6, 13], ["13,19"]].map(
  (groups) => new RegExp(`(?<!\\d)(?=(${groups.map((n) => `\\d{${n}}`).join("[\\s./_\\u2013-]{0,3}")})(?!\\d))`, "g"),
);

/** Card-shaped text that passes Luhn, whatever other digits stand next to it. Matches can overlap. */
function cardShapes(masked: string): (Span & { digits: string })[] {
  return CARD_SHAPES.flatMap((shape) =>
    [...masked.matchAll(shape)].map((m) => ({ start: m.index, end: m.index + m[1].length, digits: digitsOf(m[1]) })),
  ).filter((s) => passesLuhn(s.digits));
}

/** Digits joined by single spaces or dashes, in any grouping: 13–19 of them pass Luhn, or a window of a longer run does. */
function runHoldsCardNumber(run: string): boolean {
  const digits = digitsOf(run);
  if (digits.length <= 19) return passesLuhn(digits);
  // A longer digit run could hide a PAN glued to other digits; check every window.
  for (let len = 13; len <= 19; len++) {
    for (let start = 0; start + len <= digits.length; start++) {
      if (passesLuhn(digits.slice(start, start + len))) return true;
    }
  }
  return false;
}

function cardNumberSpans(value: string): Span[] {
  const masked = maskIds(value);
  const runs = [...masked.matchAll(/\d(?:[ -]?\d){12,}/g)]
    .filter((m) => runHoldsCardNumber(m[0]))
    .map((m) => ({ start: m.index, end: m.index + m[0].length }));
  return [...runs, ...cardShapes(masked)];
}

/** True if the text holds a 13–19 digit number that passes Luhn, even with an expiry, CVV or other digits after a separator. */
export function containsCardNumber(value: string): boolean {
  return cardNumberSpans(value).length > 0;
}

// A bracketed list of 8 or more plain numbers, like a PDF font's character widths.
// Split in code: one regex match over a list of a million numbers overflows the stack, even with a single character class.
const maskNumberLists = (text: string) =>
  text
    .split("[")
    .map((part, i) => {
      const end = part.indexOf("]");
      if (i === 0 || end < 0) return part;
      const items = part.slice(0, end).split(/\s/).filter(Boolean);
      return items.length >= 8 && items.every((n) => /^\d{1,20}(\.\d{1,20})?$/.test(n)) ? `|${part.slice(end + 1)}` : part;
    })
    .join("[");
// YYYYMMDDhhmmss, as PDFs write their dates.
const TIMESTAMP_RE = /(?<!\d)(?:19|20)\d{12}(?!\d)/g;

/**
 * Variant for raw file bytes, which are full of digits: card shapes only, skipping font tables, unbroken timestamps
 * and numbers starting with 0. No card number starts with 0, but every offset in a PDF's index does.
 */
export function fileTextContainsCardNumber(text: string): boolean {
  const masked = maskNumberLists(maskIds(text)).replace(TIMESTAMP_RE, "|");
  return cardShapes(masked).some((s) => !s.digits.startsWith("0"));
}

/** Replaces every card number `containsCardNumber` finds with a marker. Last line of defense for anything written or exported. */
export function redactCardNumbers(value: string): string {
  const spans = cardNumberSpans(value).sort((a, b) => a.start - b.start);
  if (spans.length === 0) return value;
  let out = "";
  let at = 0;
  for (const { start, end } of spans) {
    if (start >= at) out += `${value.slice(at, start)}[card number removed]`;
    at = Math.max(at, end);
  }
  // Again, because cutting one number out can leave a shorter run that now passes Luhn.
  return redactCardNumbers(out + value.slice(at));
}

const AMOUNT_RE = /^\d{1,9}(\.\d{1,2})?$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const CASE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** Largest value the `amount_cents` / `provisional_credit_cents` columns (Prisma Int, signed 32-bit) can hold. */
export const MAX_AMOUNT_CENTS = 2_147_483_647;

function rawCents(raw: string): number | null {
  if (!AMOUNT_RE.test(raw)) return null;
  const [whole, frac = ""] = raw.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

export function isAmountTooLarge(raw: string): boolean {
  const cents = rawCents(raw);
  return cents !== null && cents > MAX_AMOUNT_CENTS;
}

export function parseAmountToCents(raw: string): number | null {
  const cents = rawCents(raw);
  return cents !== null && cents > 0 && cents <= MAX_AMOUNT_CENTS ? cents : null;
}

function isRealCalendarDate(y: number, m: number, d: number): boolean {
  return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * ISO 8601 with an offset, or a bare date (UTC). Date-only due dates mean end of that UTC day.
 * Impossible values (2026-02-30, 25:00, +15:00) are rejected instead of being rolled over by `Date`.
 */
export function parseUtcDate(raw: string, dateOnlyTime: "start" | "end"): Date | null {
  let iso = raw;
  if (DATE_ONLY_RE.test(raw)) iso = `${raw}T${dateOnlyTime === "end" ? "23:59:59" : "00:00:00"}Z`;
  else if (!DATETIME_RE.test(raw)) return null;
  const [, y, mo, d, h, mi, s = "0", oh = "0", om = "0"] =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(iso) ?? [];
  if (!y || !isRealCalendarDate(Number(y), Number(mo), Number(d))) return null;
  if (Number(h) > 23 || Number(mi) > 59 || Number(s) > 59 || Number(oh) > 14 || Number(om) > 59) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function validateRow(cells: Record<Column, string>, rowNumber: number): ParsedRow {
  const reasons: string[] = [];
  const hasCardNumber = EXPECTED_COLUMNS.some((c) => containsCardNumber(cells[c]));
  if (hasCardNumber) reasons.push("contains a full card number");

  const caseId = cells.case_id;
  const safeCaseId = CASE_ID_RE.test(caseId) && !containsCardNumber(caseId) ? caseId : null;
  if (!caseId) reasons.push("missing case_id");
  else if (!safeCaseId) reasons.push("invalid case_id");

  if (!cells.client) reasons.push("missing client");
  else if (cells.client.length > 120) reasons.push("client is too long");

  if (!cells.merchant) reasons.push("missing merchant");
  else if (cells.merchant.length > 120) reasons.push("merchant is too long");

  if (!/^\d{4}$/.test(cells.card_last4)) reasons.push("card field must be exactly 4 digits");

  const amountCents = cells.amount ? parseAmountToCents(cells.amount) : null;
  if (!cells.amount) reasons.push("missing amount");
  else if (isAmountTooLarge(cells.amount)) reasons.push("amount is too large");
  else if (amountCents === null) reasons.push("invalid amount");

  const currency = cells.currency.toUpperCase();
  if (!cells.currency) reasons.push("missing currency");
  else if (!/^[A-Z]{3}$/.test(currency)) reasons.push("invalid currency");
  else if (!(currency in APPROVAL_THRESHOLD_CENTS)) reasons.push(`unsupported currency ${currency}`);

  const reasonCode = cells.reason_code.toUpperCase();
  if (!cells.reason_code) reasons.push("missing reason_code");
  else if (!isReasonCode(reasonCode)) reasons.push("invalid reason_code");

  const dueAt = cells.due_at ? parseUtcDate(cells.due_at, "end") : null;
  if (!cells.due_at) reasons.push("missing due_at");
  else if (!dueAt) reasons.push("invalid due_at");

  const openedAt = cells.opened_at ? parseUtcDate(cells.opened_at, "start") : null;
  if (cells.opened_at && !openedAt) reasons.push("invalid opened_at");

  if (cells.merchant_response.length > 5000) reasons.push("merchant_response is too long");

  if (reasons.length > 0 || !safeCaseId || amountCents === null || !dueAt || !isReasonCode(reasonCode)) {
    return { rowNumber, valid: false, caseId: safeCaseId, reasons };
  }

  return {
    rowNumber,
    valid: true,
    row: {
      caseId: safeCaseId,
      client: cells.client,
      cardLast4: cells.card_last4,
      merchant: cells.merchant,
      amountCents,
      currency,
      reasonCode,
      openedAt,
      dueAt,
      merchantResponse: cells.merchant_response || null,
    },
  };
}

/** Parses and validates the daily dispute file (R10). Never returns raw cells of rejected rows. */
export function parseDisputeFile(text: string): ParsedFile {
  const table = parseCsv(text);
  if (table.length === 0) return { ok: false, error: "The file is empty." };

  const header = table[0].map((h) => h.trim().toLowerCase());
  const missing = EXPECTED_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length > 0) {
    return { ok: false, error: `The file is missing these columns: ${missing.join(", ")}.` };
  }
  if (table.length === 1) return { ok: false, error: "The file has no dispute rows." };

  const rows = table.slice(1).map((cells, index) => {
    const record = Object.fromEntries(
      EXPECTED_COLUMNS.map((column) => [column, (cells[header.indexOf(column)] ?? "").trim()]),
    ) as Record<Column, string>;
    return validateRow(record, index + 2);
  });
  return { ok: true, rows };
}
