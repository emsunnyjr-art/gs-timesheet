// shift-report-collector — Telegram group -> handwritten shift report -> Supabase table
//
// TEMPORARY RECONCILIATION TOOL. Not a system of record, and deliberately not wired
// into any gs-timesheet domain table (employees/payroll/timesheet_entries/sales-admin).
// Its only job is:
//   photo posted in the shift-report Telegram group
//     -> Claude vision extraction (same domain rules as the Shift Encoder)
//     -> one row per product inserted into telegram_shift_reconciliation
//     -> a one-line confirmation replied into the Telegram thread
//
// Sink: the `telegram_shift_reconciliation` Postgres table in this same Supabase
// project. RLS is enabled on it with ZERO policies, and anon/authenticated have no
// grants at all — only the service_role key (used below) can read or write it. Mario
// reviews it via the Supabase dashboard/MCP, not through any app page.
//
// The two liters figures this whole pipeline exists to compare, per product:
//   (1) meter_sold_liters — SUM over that product's hoses of (end_liter - beg_liter).
//       The liter meters are the only direct measurement of liters sold on the report.
//   (2) dip_sold_liters   — (dip_beg - dip_end) + liters delivered during the shift.
//       NULL (never 0) when the report has no dipstick reading for that product.
//   variance = (1) - (2)
//
// NOTE on the cashier's written "TOTAL SALES" column: on these report forms that column
// is PESOS (it tracks the peso sales meter, end_sales - beg_sales), not liters — verified
// against the Shift Encoder's own recalcHose(), where shift_sales = end_sales - beg_sales
// and the misread flag is a peso threshold. So it cannot serve as figure (1) directly.
// It is still captured verbatim (written_sales_pesos) and converted to liters at the
// report's own posted price (written_sales_liters) as an independent cross-check on the
// liter meters — a disagreement between the two is itself flagged.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
import { createClient } from "jsr:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk@1.6.0";
import {
  alertText, computeShifts, cycles, type CycleRow, hoseCarriesBorrow, lossText, owedText, PRODUCT_ORDER, type RawTransfer, shiftHoursText,
  shortDate, shouldAlert, summaryAllText, summaryText, type Transfer, transferReplyLine, transferRows,
} from "../_shared/reports.ts";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

// ---------------------------------------------------------------------------
// Tunables — the flagging thresholds live here on purpose, so they can be
// adjusted without touching any logic below.
// ---------------------------------------------------------------------------

/** Flag a variance at or beyond this many liters. */
const VARIANCE_ABS_LITERS = 20;
/** Flag a variance at or beyond this percentage of the dipstick-implied figure. */
const VARIANCE_PCT = 2;
/**
 * "or"  — flag if EITHER threshold is breached (as specified; more sensitive, and on a
 *         high-volume shift the 2% test does nearly all the work).
 * "and" — flag only when BOTH are breached (quieter on big shifts).
 */
const VARIANCE_MODE: "or" | "and" = "or";

/**
 * A single hose's written peso sales above this in one shift is a likely digit misread.
 * Mario's own stated rule (confirmed, not the Shift Encoder's looser ₱50,000 cell-tint
 * threshold — that one is calibrated for busier stations and doesn't fit here): his
 * busiest station sells only ~1,000L/day *total*, so ₱20,000 on a single hose in one
 * shift is already far outside normal volume and should flag, not slide by unnoticed.
 */
const HOSE_SALES_MISREAD_PESOS = 20000;
/** Tolerance before meter liters and price-converted written pesos are called inconsistent. */
const WRITTEN_VS_METER_PCT = 2;

/** Fixed product order, matching DELIVERY_PRODUCT_ORDER in the gs-timesheet apps. */
const PRODUCTS = ["Diesel", "Premium", "Unleaded"] as const;
type Product = (typeof PRODUCTS)[number];

/**
 * Display order for the compact Telegram reply only — Mario's own specified example
 * format lists Unleaded, Premium, Diesel. Deliberately separate from PRODUCTS (which
 * stays Diesel/Premium/Unleaded for the table, per the gs-timesheet apps' own
 * DELIVERY_PRODUCT_ORDER convention) — this only reorders what the bot prints, not the
 * row order written to telegram_shift_reconciliation.
 */
const REPLY_PRODUCT_ORDER: readonly Product[] = ["Unleaded", "Premium", "Diesel"];

const MODEL = "claude-opus-5";

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
// Only used to seed telegram_chat_scopes (and as a fallback if that table cannot be read).
const ENV_CHAT_IDS = (Deno.env.get("TELEGRAM_ALLOWED_CHAT_ID") ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET") ?? "";
const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
// Pool hand-off + owner alerts + retry queue (all optional: leave unset to disable that part).
const POOL_URL = Deno.env.get("POOL_MONITOR_URL") ?? "";          // Apps Script /exec URL of the pool monitor
const ALERT_CHAT_ID = Deno.env.get("TELEGRAM_ALERT_CHAT_ID") ?? ""; // private owners' group id (negative number)
const MAX_ATTEMPTS = 6;      // a queued photo is tried this many times, then the owner is told
const RETRY_GAP_MIN = 10;    // minutes between automatic retries of the same photo
const ALERT_GAP_HOURS = 6;   // at most one failure alert per this many hours

// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provisioned automatically for every Edge
// Function in this project — same pair enroll-employee already relies on. Never shipped
// to client-side JS; this function is the only other place in the repo allowed to hold it.
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;

// ---------------------------------------------------------------------------
// Telegram helpers
// ---------------------------------------------------------------------------

async function tg(method: string, body: unknown): Promise<any> {
  const res = await fetch(`${TG_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!json?.ok) {
    throw new Error(`Telegram ${method} failed: ${json?.description ?? res.status}`);
  }
  return json.result;
}

async function reply(chatId: number | string, messageId: number, text: string) {
  if (text.length > 4000) { // Telegram's limit is 4096: split on a line break
    const cut = text.lastIndexOf("\n", 4000);
    const at = cut > 0 ? cut : 4000;
    await reply(chatId, messageId, text.slice(0, at));
    return reply(chatId, messageId, text.slice(at).trimStart());
  }
  try {
    await tg("sendMessage", {
      chat_id: chatId,
      reply_to_message_id: messageId,
      allow_sending_without_reply: true,
      text,
      disable_web_page_preview: true,
    });
  } catch (e) {
    console.error("reply failed:", e instanceof Error ? e.message : String(e));
  }
}

// ---------------------------------------------------------------------------
// Chat scopes: which chats the bot serves, and which station each one belongs to.
// ---------------------------------------------------------------------------

type Scope = { chat_id: number | string; station_code: string };
let scopesSeeded = false;

/**
 * First call after a cold start copies the chat ids already configured as secrets into the table
 * (existing group = GS1, owners' group = ALL) and stamps older reports with that group's id.
 * Existing table rows are never changed by this, so edits made there stick.
 */
async function loadScopes(): Promise<Scope[]> {
  const fromEnv: Scope[] = [
    ...ENV_CHAT_IDS.map((id) => ({ chat_id: id, station_code: "GS1" })),
    ...(ALERT_CHAT_ID && !ENV_CHAT_IDS.includes(ALERT_CHAT_ID) ? [{ chat_id: ALERT_CHAT_ID, station_code: "ALL" }] : []),
  ];
  try {
    if (!scopesSeeded && fromEnv.length) {
      const { error } = await adminClient.from("telegram_chat_scopes").upsert(
        fromEnv.map((s) => ({ ...s, label: s.station_code === "ALL" ? "Owners' group" : "Original shift-report group" })),
        { onConflict: "chat_id", ignoreDuplicates: true },
      );
      if (error) throw new Error(error.message);
      if (ENV_CHAT_IDS.length) {
        await adminClient.from(TABLE).update({ telegram_chat_id: ENV_CHAT_IDS[0] }).is("telegram_chat_id", null);
        await adminClient.from(TRANSFERS).update({ source_chat_id: ENV_CHAT_IDS[0] })
          .is("source_chat_id", null).not("source_message_id", "is", null);
      }
      scopesSeeded = true;
    }
    const { data, error } = await adminClient.from("telegram_chat_scopes").select("chat_id, station_code").eq("active", true);
    if (error) throw new Error(error.message);
    return (data ?? []) as Scope[];
  } catch (e) {
    console.error("loadScopes failed, using secrets:", e instanceof Error ? e.message : String(e));
    return fromEnv;
  }
}

/** Message ids repeat between chats, so a report is always looked up by chat AND message. */
const byMessage = (q: any, chatId: unknown, messageId: number) => {
  const m = q.eq("telegram_message_id", messageId);
  return chatId === null || chatId === undefined ? m.is("telegram_chat_id", null) : m.eq("telegram_chat_id", chatId);
};

/** Download the photo at the highest resolution Telegram kept, as base64. */
async function downloadPhoto(
  photoSizes: Array<{ file_id: string; width?: number; height?: number; file_size?: number }>,
) {
  const best = photoSizes.reduce((a, b) => {
    const area = (p: typeof a) => (p.width ?? 0) * (p.height ?? 0) || (p.file_size ?? 0);
    return area(b) > area(a) ? b : a;
  });
  const file = await tg("getFile", { file_id: best.file_id });
  const res = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`);
  if (!res.ok) throw new Error(`Photo download failed: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const ext = String(file.file_path ?? "").toLowerCase();
  const mediaType = ext.endsWith(".png")
    ? "image/png"
    : ext.endsWith(".webp")
    ? "image/webp"
    : ext.endsWith(".gif")
    ? "image/gif"
    : "image/jpeg";
  return { base64: encodeBase64(bytes), mediaType, fileId: best.file_id };
}

/**
 * Deep link back to the original message for manual review. Private groups/supergroups
 * use the t.me/c/<internal id>/<message id> form, where the internal id is the chat id
 * with its -100 supergroup prefix stripped. Public chats use their @username.
 */
function messageLink(chat: any, messageId: number): string {
  if (chat?.username) return `https://t.me/${chat.username}/${messageId}`;
  const id = String(chat?.id ?? "");
  if (id.startsWith("-100")) return `https://t.me/c/${id.slice(4)}/${messageId}`;
  return "";
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

// Every field below is a PLAIN type (string/number), never a union/nullable type and
// never anyOf — structured-output schemas cap "parameters with type arrays or anyOf" at
// 16, and the original nullable-everywhere version of this schema had exactly 19 of
// them (report_date/station/shift/attendant/notes, prices.*, dipstick.*, and 5 per-hose
// number fields), which the API rejected outright with a 400 on every single report.
// "Not written / unreadable" is instead marked with a sentinel: -1 for a missing number
// (every real number here — liters, pesos, prices — is always >= 0, so -1 can never
// collide with a genuine reading) and "" for a missing string. normalizeExtraction()
// converts every sentinel back to a real null immediately after parsing, below, so
// buildRows/buildReplyText/processPhoto still work with real nulls throughout and never
// know the sentinel scheme exists.
const EXTRACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "report_date",
    "station",
    "shift",
    "attendant",
    "prices",
    "dipstick",
    "deliveries",
    "transfers",
    "hoses",
    "confidence",
    "notes",
  ],
  properties: {
    report_date: {
      type: "string",
      description: "YYYY-MM-DD as written on the report, or \"\" if not written/unreadable",
    },
    station: { type: "string", description: "GS1, GS2 or GS5, or \"\" if not written/unreadable" },
    shift: { type: "string", description: "AM, PM or GY, or \"\" if not written/unreadable" },
    attendant: {
      type: "string",
      description: "the P/A (pump attendant) name, or \"\" if not written/unreadable",
    },
    prices: {
      type: "object",
      additionalProperties: false,
      required: ["unleaded", "premium", "diesel"],
      description:
        "posted price per liter, from the right side of the form; -1 if not written/unreadable",
      properties: {
        unleaded: { type: "number" },
        premium: { type: "number" },
        diesel: { type: "number" },
      },
    },
    dipstick: {
      type: "object",
      additionalProperties: false,
      required: [
        "unleaded_beg",
        "unleaded_end",
        "premium_beg",
        "premium_end",
        "diesel_beg",
        "diesel_end",
      ],
      description:
        "tank dipstick LITERS at start and end of shift; -1 (never 0) when not written",
      properties: {
        unleaded_beg: { type: "number" },
        unleaded_end: { type: "number" },
        premium_beg: { type: "number" },
        premium_end: { type: "number" },
        diesel_beg: { type: "number" },
        diesel_end: { type: "number" },
      },
    },
    deliveries: {
      type: "array",
      description:
        "fuel deliveries/unloadings received DURING this shift, only if written on the report",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["product", "liters"],
        properties: {
          product: { type: "string", enum: ["Unleaded", "Premium", "Diesel"] },
          liters: { type: "number" },
        },
      },
    },
    transfers: {
      type: "array",
      description:
        "fuel lent to or borrowed from ANOTHER STATION, only if written on the report (Borrow/Hiram/Transfer/Lend/Padala)",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["direction", "other_station", "product", "liters", "value_pesos", "raw_text"],
        properties: {
          direction: {
            type: "string",
            enum: ["out", "in"],
            description: "out = fuel left this station for the other one; in = this station received it",
          },
          other_station: { type: "string", description: "the other station's name exactly as written, or \"\"" },
          product: { type: "string", enum: ["Unleaded", "Premium", "Diesel"] },
          liters: { type: "number", description: "-1 if not written/unreadable" },
          value_pesos: { type: "number", description: "peso value written on the line; -1 if not written" },
          raw_text: { type: "string", description: "the whole line exactly as written" },
        },
      },
    },
    hoses: {
      type: "array",
      description: "every hose row under PUMP 1 and PUMP 2",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "pump",
          "hose_no",
          "product",
          "beg_liter",
          "end_liter",
          "beg_sales",
          "end_sales",
          "written_total_sales",
        ],
        properties: {
          pump: { type: "integer" },
          hose_no: { type: "integer" },
          product: { type: "string", enum: ["Unleaded", "Premium", "Diesel"] },
          beg_liter: { type: "number", description: "-1 if not written/unreadable" },
          end_liter: { type: "number", description: "-1 if not written/unreadable" },
          beg_sales: { type: "number", description: "-1 if not written/unreadable" },
          end_sales: { type: "number", description: "-1 if not written/unreadable" },
          written_total_sales: {
            type: "number",
            description:
              "the cashier's own far-right TOTAL SALES figure for this hose, in PESOS, exactly as written; -1 if blank/unreadable",
          },
        },
      },
    },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    notes: {
      type: "string",
      description: "anything unreadable, ambiguous, or self-inconsistent on the report, or \"\"",
    },
  },
} as const;

const EXTRACTION_PROMPT = [
  "You are an expert at reading handwritten Philippine gas station shift reports.",
  "Study this image carefully and extract every value you can actually see.",
  "",
  "READING RULES:",
  "1. Liter and sales meter readings are VERY LARGE numbers like 8967362.78 or 48011205.30 — read every digit exactly.",
  "2. Shift is marked with a checkbox: AM, PM, or GY (graveyard/night).",
  "3. Date is written at top left. Station (GS1/GS2/GS5) is on the form or in its header.",
  "4. P/A field = pump attendant name.",
  "5. DIPSTICK has two numbers per product, beginning and ending, in LITERS (like 5628-5518).",
  "6. PRICES are on the right side: U = Unleaded, P = Premium, D = Diesel.",
  "7. PUMP 1 and PUMP 2 each have up to 4 hose rows, each with beg_liter, beg_sales, end_liter, end_sales, and the cashier's TOTAL SALES on the far right.",
  "8. The far-right TOTAL SALES column is in PESOS — it is the difference of the two SALES meters, not liters. Record it verbatim in written_total_sales; do not convert it.",
  "9. Each hose row has its own product. Do not assume hose order or that a pump is single-product — read each row's product.",
  "10. If a delivery/unloading of fuel during this shift is written anywhere on the form, record it under deliveries.",
  "11. Fuel moved between stations is written as a line such as 'Borrow Carissa  P-1000L  65,700' (also Hiram, Transfer, Lend, Padala, usually near the expenses). Record each one under transfers: other_station is the name written (Carissa), product from P/U/D, liters, peso value, and the full line in raw_text. 'Borrow <name>' or 'Hiram <name>' means that station borrowed from THIS one, so direction is out. Use in only when the form clearly says this station received the fuel. Do NOT also put an outgoing transfer under deliveries, and do not change any hose reading because of it.",
  "",
  "ABSENT vs ZERO — this matters more than anything else here:",
  "- For a number field: write -1 if that value is not written, is blank, or is genuinely unreadable. Every real number here (liters, pesos, prices) is always zero or positive, so -1 is never a real reading.",
  "- For a text field (report_date, station, shift, attendant, notes): write \"\" (empty string) if it is not written, is blank, or is genuinely unreadable.",
  "- Use 0 ONLY when the report actually shows a zero (e.g. an unused hose whose beg and end readings are identical).",
  "- Never substitute 0 for a missing dipstick reading or a missing price. A missing dipstick must come back as -1 so it is reported as 'not captured' rather than as 'nothing was sold'.",
  "- If no delivery is mentioned, return an empty deliveries array — not a zero-liter entry. The same goes for transfers.",
  "",
  "BEFORE YOU ANSWER, verify your own extraction and fix what fails:",
  "a. For each hose, end_liter should be >= beg_liter and end_sales >= beg_sales (these are cumulative meters that only count up). If you read a decrease, you misread a digit — re-read that row.",
  "b. For each hose, (end_sales - beg_sales) should be close to (end_liter - beg_liter) x that product's posted price. If it is far off, re-read the row's digits.",
  "c. written_total_sales should be close to (end_sales - beg_sales) for that hose. If not, re-read both.",
  "d. A single hose's written_total_sales above 20,000 pesos in one shift is unusual and is usually a misread — re-check it, unless a borrow/transfer line for about the same liters explains it.",
  "e. Confirm each digit count: these meters typically have 6-8 digits before the decimal point.",
  "",
  "Report anything still unreadable, ambiguous, or self-inconsistent after that check in notes, and set confidence accordingly. Do not invent values to fill gaps.",
].join("\n");

/** The shape Claude actually returns — sentinel-encoded, matching EXTRACTION_SCHEMA exactly. */
type RawExtraction = {
  report_date: string;
  station: string;
  shift: string;
  attendant: string;
  prices: { unleaded: number; premium: number; diesel: number };
  dipstick: Record<string, number>;
  deliveries: Array<{ product: string; liters: number }>;
  transfers: RawTransfer[];
  hoses: Array<{
    pump: number;
    hose_no: number;
    product: string;
    beg_liter: number;
    end_liter: number;
    beg_sales: number;
    end_sales: number;
    written_total_sales: number;
  }>;
  confidence: string;
  notes: string;
};

/**
 * The shape every other function in this file already works with — real nulls, not
 * sentinels. Unchanged from before the schema fix; only extractReport()'s return path
 * changed (it now normalizes), so buildRows/buildReplyText/processPhoto below needed no
 * edits at all.
 */
type Extraction = {
  report_date: string | null;
  station: string | null;
  shift: string | null;
  attendant: string | null;
  prices: { unleaded: number | null; premium: number | null; diesel: number | null };
  dipstick: Record<string, number | null>;
  deliveries: Array<{ product: string; liters: number }>;
  transfers: RawTransfer[];
  hoses: Array<{
    pump: number;
    hose_no: number;
    product: string;
    beg_liter: number | null;
    end_liter: number | null;
    beg_sales: number | null;
    end_sales: number | null;
    written_total_sales: number | null;
  }>;
  confidence: string;
  notes: string | null;
};

const SENTINEL_NUM = -1;
const numSentinelToNull = (v: number): number | null => (v === SENTINEL_NUM ? null : v);
const strSentinelToNull = (v: string): string | null => (v === "" ? null : v);

/** Converts the sentinel-encoded RawExtraction Claude returns into real-null Extraction. */
function normalizeExtraction(raw: RawExtraction): Extraction {
  return {
    report_date: strSentinelToNull(raw.report_date),
    station: strSentinelToNull(raw.station),
    shift: strSentinelToNull(raw.shift),
    attendant: strSentinelToNull(raw.attendant),
    prices: {
      unleaded: numSentinelToNull(raw.prices.unleaded),
      premium: numSentinelToNull(raw.prices.premium),
      diesel: numSentinelToNull(raw.prices.diesel),
    },
    dipstick: Object.fromEntries(
      Object.entries(raw.dipstick ?? {}).map(([k, v]) => [k, numSentinelToNull(v)]),
    ),
    deliveries: raw.deliveries ?? [],
    transfers: raw.transfers ?? [],
    hoses: (raw.hoses ?? []).map((h) => ({
      pump: h.pump,
      hose_no: h.hose_no,
      product: h.product,
      beg_liter: numSentinelToNull(h.beg_liter),
      end_liter: numSentinelToNull(h.end_liter),
      beg_sales: numSentinelToNull(h.beg_sales),
      end_sales: numSentinelToNull(h.end_sales),
      written_total_sales: numSentinelToNull(h.written_total_sales),
    })),
    confidence: raw.confidence,
    notes: strSentinelToNull(raw.notes),
  };
}

async function extractReport(base64: string, mediaType: string): Promise<Extraction> {
  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });

  const request = {
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: "adaptive" as const },
    output_config: {
      effort: "medium" as const,
      format: { type: "json_schema" as const, schema: EXTRACTION_SCHEMA },
    },
    messages: [
      {
        role: "user" as const,
        content: [
          {
            type: "image" as const,
            source: { type: "base64" as const, media_type: mediaType as any, data: base64 },
          },
          { type: "text" as const, text: EXTRACTION_PROMPT },
        ],
      },
    ],
  };

  let response: any;
  try {
    // Server-side refusal fallback: if a policy classifier declines, the API re-runs the
    // same request on a fallback model inside this one call instead of returning nothing.
    response = await client.beta.messages.create({
      ...request,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    } as any);
  } catch (e: any) {
    // If this deployment's API account doesn't have the fallback beta, don't fail the
    // whole report over it — retry once on the stable endpoint.
    const msg = String(e?.message ?? e);
    if (e?.status === 400 && /fallback|beta/i.test(msg)) {
      console.warn("refusal-fallback beta rejected, retrying without it:", msg);
      response = await client.messages.create(request as any);
    } else {
      throw e;
    }
  }

  if (response.stop_reason === "refusal") {
    throw new Error("Claude declined to process this image.");
  }
  const text = (response.content ?? [])
    .filter((b: any) => b.type === "text")
    .map((b: any) => b.text)
    .join("");
  if (!text.trim()) throw new Error("Claude returned no extraction text.");
  const raw = JSON.parse(text) as RawExtraction;
  return normalizeExtraction(raw);
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** A hose row with nothing written in ANY meter/sales column is an unused hose (e.g. GS1 pump 1 hoses 1-3), not an unreadable one.
 *  A row with only SOME numbers missing is still "unreadable" and still blocks the pool hand-off. */
const isBlankHose = (h: any): boolean =>
  [h?.beg_liter, h?.end_liter, h?.beg_sales, h?.end_sales, h?.written_total_sales].every((v) => num(v) === null);

function normProduct(raw: unknown): Product | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s.startsWith("d")) return "Diesel";
  if (s.startsWith("p")) return "Premium";
  if (s.startsWith("u")) return "Unleaded";
  return null;
}

/** Shape of one row of telegram_shift_reconciliation — see the migration for columns. */
type Row = {
  report_date: string | null;
  station: string | null;
  shift: string | null;
  attendant: string | null;
  product: Product;
  hose_count: number;
  beg_meter_liters: number | null;
  end_meter_liters: number | null;
  meter_sold_liters: number | null;
  written_sales_pesos: number | null;
  unit_price: number | null;
  written_sales_liters: number | null;
  dip_beg_liters: number | null;
  dip_end_liters: number | null;
  delivered_liters: number | null;
  dip_sold_liters: number | null;
  variance_liters: number | null;
  variance_pct: number | null;
  flagged: boolean;
  flags: string | null;
  extraction_confidence: string | null;
  extraction_notes: string | null;
  hose_detail: unknown;
  reported_by: string | null;
  telegram_chat_id: number | string;
  telegram_message_id: number;
  telegram_file_id: string;
  telegram_photo_link: string | null;
};

function buildRows(x: Extraction, ctx: {
  fileId: string;
  link: string;
  chatId: number | string;
  messageId: number;
  reportedBy: string;
  stationFlag: string | null;
}): Row[] {
  const rows: Row[] = [];

  for (const product of PRODUCTS) {
    const key = product.toLowerCase();
    const hoses = (x.hoses ?? []).filter((h) => normProduct(h.product) === product && !isBlankHose(h));
    const dipBeg = num(x.dipstick?.[`${key}_beg`]);
    const dipEnd = num(x.dipstick?.[`${key}_end`]);
    const unitPrice = num((x.prices as any)?.[key]);

    // Nothing at all on the report for this product — GS5 has no Diesel tank, for one.
    if (hoses.length === 0 && dipBeg === null && dipEnd === null) continue;

    const flags: string[] = ctx.stationFlag ? [ctx.stationFlag] : [];

    // --- (1) meter liters: the only direct liters measurement on the form ---
    let begMeter = 0;
    let endMeter = 0;
    let meterSold: number | null = null;
    let meterReadable = 0;
    for (const h of hoses) {
      const b = num(h.beg_liter);
      const e = num(h.end_liter);
      if (b === null || e === null) continue;
      meterReadable++;
      begMeter += b;
      endMeter += e;
      // Kept raw (not clamped at 0) so an impossible decrease is visible, not hidden.
      meterSold = (meterSold ?? 0) + (e - b);
      if (e < b) {
        flags.push(`negative_meter_delta(P${h.pump}H${h.hose_no})`);
      }
    }
    if (hoses.length > 0 && meterReadable < hoses.length) {
      flags.push(`unreadable_meter_rows(${hoses.length - meterReadable})`);
    }

    // --- the cashier's written peso column, and its liters equivalent ---
    let writtenPesos: number | null = null;
    for (const h of hoses) {
      // Prefer the cashier's own written total; fall back to the sales-meter difference.
      let p = num(h.written_total_sales);
      if (p === null) {
        const bs = num(h.beg_sales);
        const es = num(h.end_sales);
        if (bs !== null && es !== null) p = es - bs;
      }
      if (p === null) continue;
      writtenPesos = (writtenPesos ?? 0) + p;
      // A borrow pumped through this hose explains the large figure: not a misread.
      const hoseL = num(h.end_liter) !== null && num(h.beg_liter) !== null ? h.end_liter! - h.beg_liter! : null;
      const isBorrow = hoseL !== null && (x.transfers ?? []).some((t) =>
        t.direction !== "in" && normProduct(t.product) === product && t.liters > 0 && hoseCarriesBorrow(hoseL, p!, t.liters));
      if (p > HOSE_SALES_MISREAD_PESOS && !isBorrow) {
        flags.push(`hose_sales_over_${HOSE_SALES_MISREAD_PESOS}(P${h.pump}H${h.hose_no})`);
      }
    }
    const writtenLiters =
      writtenPesos !== null && unitPrice !== null && unitPrice > 0
        ? writtenPesos / unitPrice
        : null;

    // Cross-check the two independent readings of the same shift.
    if (writtenLiters !== null && meterSold !== null && meterSold > 0) {
      const diffPct = Math.abs((meterSold - writtenLiters) / meterSold) * 100;
      if (diffPct > WRITTEN_VS_METER_PCT) flags.push("written_vs_meter_mismatch");
    }

    // --- (2) dipstick-implied liters, delivery-adjusted ---
    const delivered = (x.deliveries ?? [])
      .filter((d) => normProduct(d.product) === product)
      .reduce((s, d) => s + (num(d.liters) ?? 0), 0);
    const hasDelivery = (x.deliveries ?? []).some((d) => normProduct(d.product) === product);

    let dipSold: number | null = null;
    if (dipBeg !== null && dipEnd !== null) {
      // A delivery raises the tank level independently of sales, so add it back in.
      dipSold = dipBeg - dipEnd + delivered;
      if (dipEnd > dipBeg && !hasDelivery) flags.push("dipstick_rose_without_delivery");
    } else if (dipBeg !== null || dipEnd !== null) {
      flags.push("dipstick_half_recorded");
    }

    // --- variance ---
    let variance: number | null = null;
    let variancePct: number | null = null;
    if (meterSold !== null && dipSold !== null) {
      variance = meterSold - dipSold;
      if (Math.abs(dipSold) > 0) variancePct = (variance / dipSold) * 100;

      const overAbs = Math.abs(variance) >= VARIANCE_ABS_LITERS;
      const overPct = variancePct !== null && Math.abs(variancePct) >= VARIANCE_PCT;
      const breached = VARIANCE_MODE === "and" ? overAbs && overPct : overAbs || overPct;
      if (breached) flags.push("variance_over_threshold");
    }

    if (String(x.confidence) === "low") flags.push("low_extraction_confidence");

    rows.push({
      report_date: x.report_date ?? null,
      station: x.station ?? null,
      shift: x.shift ?? null,
      attendant: x.attendant ?? null,
      product,
      hose_count: hoses.length,
      // Sums across this product's hoses: the absolute totals are composite, but their
      // difference is the correct liters-sold figure. Per-hose detail is in hose_detail.
      beg_meter_liters: meterSold === null ? null : round2(begMeter),
      end_meter_liters: meterSold === null ? null : round2(endMeter),
      meter_sold_liters: meterSold === null ? null : round2(meterSold),
      written_sales_pesos: writtenPesos === null ? null : round2(writtenPesos),
      unit_price: unitPrice,
      written_sales_liters: writtenLiters === null ? null : round2(writtenLiters),
      dip_beg_liters: dipBeg,
      dip_end_liters: dipEnd,
      delivered_liters: hasDelivery ? round2(delivered) : null,
      dip_sold_liters: dipSold === null ? null : round2(dipSold),
      variance_liters: variance === null ? null : round2(variance),
      variance_pct: variancePct === null ? null : round2(variancePct),
      flagged: flags.length > 0,
      flags: flags.length > 0 ? flags.join("; ") : null,
      extraction_confidence: x.confidence ?? null,
      extraction_notes: x.notes ?? null,
      hose_detail: hoses,
      reported_by: ctx.reportedBy || null,
      telegram_chat_id: ctx.chatId,
      telegram_message_id: ctx.messageId,
      telegram_file_id: ctx.fileId,
      telegram_photo_link: ctx.link || null,
    });
  }

  return rows;
}

async function insertRows(rows: Row[]) {
  const { error } = await adminClient.from("telegram_shift_reconciliation").insert(rows);
  if (error) throw new Error(`DB insert failed: ${error.message}`);
}

// ---------------------------------------------------------------------------
// Confirmation message — compact, no explanations. Full detail (every number, every
// flag, hose_detail, extraction_notes) is unchanged in the table; this is only what
// gets typed back into the Telegram thread.
// ---------------------------------------------------------------------------

/**
 * "sold" liters for the compact reply: meter liters (the primary, direct measurement),
 * falling back to the written-sales-pesos-converted-to-liters figure only when the
 * meters themselves were unreadable (meter_sold_liters null — zero readable hose pairs
 * for that product). Mirrors buildRows' own preference order; written sales never
 * overrides a real meter reading, it only fills the gap when there isn't one.
 */
function soldLitersFor(r: Row): number | null {
  return r.meter_sold_liters ?? r.written_sales_liters;
}

/**
 * One line per pump that had an unreadable hose, e.g. "Pump 1 hose 2" or
 * "Pump 1 hoses 2,3" — scans every hose on the report (not just one product's), since
 * an unreadable hose reading is a report-wide fact, independent of which product it
 * happened to be dispensing.
 */
function blankHoseGroups(x: Extraction): string[] {
  const byPump = new Map<number, number[]>();
  for (const h of x.hoses ?? []) {
    if (!isBlankHose(h)) continue;
    const list = byPump.get(h.pump) ?? [];
    list.push(h.hose_no);
    byPump.set(h.pump, list);
  }
  return [...byPump.entries()].sort(([a], [b]) => a - b).map(([pump, nos]) =>
    `Pump ${pump} ${nos.length === 1 ? "hose" : "hoses"} ${nos.sort((a, b) => a - b).join(",")}`);
}

function unreadableHoseGroups(x: Extraction): string[] {
  const byPump = new Map<number, number[]>();
  for (const h of x.hoses ?? []) {
    if (h.beg_liter !== null && h.end_liter !== null) continue;
    if (isBlankHose(h)) continue;            // blank row = unused hose, reported separately
    const list = byPump.get(h.pump) ?? [];
    list.push(h.hose_no);
    byPump.set(h.pump, list);
  }
  return [...byPump.entries()]
    .sort(([a], [b]) => a - b)
    .map(([pump, hoseNos]) => {
      hoseNos.sort((a, b) => a - b);
      const label = hoseNos.length === 1 ? "hose" : "hoses";
      return `Pump ${pump} ${label} ${hoseNos.join(",")}`;
    });
}

function buildReplyText(x: Extraction, rows: Row[]): string {
  const lines: string[] = [
    `${x.station || "?"} ${x.shift || "?"} ${x.report_date || "?"} (${x.attendant || "?"})`,
  ];

  for (const product of REPLY_PRODUCT_ORDER) {
    const row = rows.find((r) => r.product === product);
    if (!row) {
      lines.push(`${product}: no data ❓`);
      continue;
    }

    const sold = soldLitersFor(row);
    const tank = row.dip_sold_liters;

    if (sold === null && tank === null) {
      lines.push(`${product}: no data ❓`);
    } else if (sold === null) {
      lines.push(`${product}: sold — / tank ${Math.round(tank!)} ❓`);
    } else if (tank === null) {
      lines.push(`${product}: sold ${Math.round(sold)} / tank — ❓`);
    } else if ((row.flags ?? "").includes("variance_over_threshold")) {
      const v = Math.round(row.variance_liters ?? 0);
      const pct = Math.round(row.variance_pct ?? 0);
      lines.push(
        `${product}: sold ${Math.round(sold)} / tank ${Math.round(tank)} ⚠️ ${v > 0 ? "+" : ""}${v} (${pct}%)`,
      );
    } else {
      lines.push(`${product}: sold ${Math.round(sold)} / tank ${Math.round(tank)} ✅`);
    }
  }

  const unreadable = unreadableHoseGroups(x);
  if (unreadable.length) {
    lines.push(`Unreadable: ${unreadable.join("; ")}`);
  }
  const blank = blankHoseGroups(x);
  if (blank.length) {
    lines.push(`Blank, counted as not used: ${blank.join("; ")}`);
  }

  return lines.join("\n");
}

/**
 * A human-typed photo caption is more reliable than the vision model's own guess at
 * station/shift, so it wins when present. Matches the three real station codes and the
 * three real shift codes as whole words/tokens, case-insensitively (captions are
 * typically short and purpose-written, e.g. "GS2 PM"), and mutates `x` in place so both
 * the stored row and the reply reflect the same, single corrected value — never a
 * mismatch between what's saved and what's typed back into the thread.
 */
function applyCaptionOverrides(x: Extraction, caption: unknown) {
  const cap = typeof caption === "string" ? caption : "";
  if (!cap) return;
  const station = cap.match(/\bGS[125]\b/i);
  if (station) x.station = station[0].toUpperCase();
  const shift = cap.match(/\b(AM|PM|GY)\b/i);
  if (shift) x.shift = shift[0].toUpperCase();
}

/**
 * A blank station (the header often only says POWERFILL) takes the group's own station. A written
 * station that disagrees with the group is kept as written and flagged, never changed.
 */
function applyChatStation(x: Extraction, groupStation: string | null): string | null {
  const written = String(x.station ?? "").toUpperCase().match(/GS\s*-?\s*(\d)/);
  x.station = written ? "GS" + written[1] : null;
  if (!groupStation) return null;
  if (!x.station) { x.station = groupStation; return null; }
  return x.station === groupStation ? null : `station_mismatch(report ${x.station}, group ${groupStation})`;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// ---------------------------------------------------------------------------
// Pool Monitor hand-off — sends each logged report to the Apps Script pool monitor
// (the combined-stock report). Only CLEAN reports go in automatically: a report with a
// missing dipstick, missing price, unreadable meter row, negative meter delta, over-limit
// hose or low confidence is NOT sent (it would poison the pooled stock numbers) — the
// owner is alerted instead so a person can enter it in the encoder.
// ---------------------------------------------------------------------------

const POOL_CODE: Record<string, "U" | "P" | "D"> = { Unleaded: "U", Premium: "P", Diesel: "D" };
const BLOCKING_FLAGS = [
  "negative_meter_delta",
  "unreadable_meter_rows",
  "hose_sales_over",
  "low_extraction_confidence",
  "dipstick_half_recorded",
  "dipstick_rose_without_delivery",
];
const TABLE = "telegram_shift_reconciliation";
const PENDING = "telegram_pending_photos";
const TRANSFERS = "telegram_shift_transfers";

// ---------------------------------------------------------------------------
// BEST-EFFORT MODE. A report is never dropped just because a number is hard to read. The collector works out the
// most likely figures, sends them to the pool, and lists every guess in `check` so a person can verify it
// (the owners' group gets a ⚠️ message and the pool's combined report carries a "To verify" footer).
// Only things that cannot be guessed still stop a report: no station, no usable price anywhere, or no dipstick
// reading anywhere (this report or any earlier one).
// ---------------------------------------------------------------------------
const SHIFT_SEQ = ["AM", "PM", "GY"] as const;
type Slot = { date: string; shift: string };
type PoolCtx = { last?: Slot; prevAft?: Record<string, number>; prevPrice?: Record<string, number> };

const MS_DAY = 86400000;
const addDay = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * MS_DAY).toISOString().slice(0, 10);
const todayManilaStr = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const dateIsPlausible = (d: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(d) && Math.abs(Date.parse(d + "T00:00:00Z") - Date.parse(todayManilaStr() + "T00:00:00Z")) <= 10 * MS_DAY;
/** A shift is dated the day it STARTS: AM -> PM -> GY of one date, then AM of the next date. */
const nextSlot = (s: Slot): Slot => {
  const i = SHIFT_SEQ.indexOf(s.shift as any);
  return i === 2 ? { date: addDay(s.date, 1), shift: "AM" } : { date: s.date, shift: SHIFT_SEQ[i + 1] };
};
const slotRank = (s: Slot) => Date.parse(s.date + "T00:00:00Z") / MS_DAY * 3 + SHIFT_SEQ.indexOf(s.shift as any);

/** Fix an unreadable / wrong date or shift from the station's own sequence (after GY comes AM of the next day). */
function resolveSlot(date: string, shift: string, last?: Slot): { date: string; shift: string; note?: string } | { skip: string } {
  const dateOk = dateIsPlausible(date);
  const shiftOk = (SHIFT_SEQ as readonly string[]).includes(shift);
  if (dateOk && shiftOk) return { date, shift };
  if (!last) return { skip: !shiftOk ? "shift not readable and no earlier report to follow" : `date ${date || "?"} not readable and no earlier report to follow` };
  const walk: Slot[] = [];
  let s = nextSlot(last);
  for (let i = 0; i < 9; i++) { walk.push(s); s = nextSlot(s); }
  const pick = !dateOk && !shiftOk ? walk[0]
    : !shiftOk ? (walk.find((w) => w.date === date) ?? { date, shift: walk[0].shift })
    : (walk.find((w) => w.shift === shift) ?? walk[0]);
  const note = `${!dateOk ? "date" : ""}${!dateOk && !shiftOk ? " and " : ""}${!shiftOk ? "shift" : ""} not clear on the report -> taken as ${pick.shift} ${pick.date} (follows ${last.shift} ${last.date})`;
  return { date: pick.date, shift: pick.shift, note };
}

/** Last slot, last closing dip and last price per product for this station, from its earlier reports. */
async function loadPoolCtx(rows: any[]): Promise<PoolCtx> {
  try {
    const station = String(rows[0]?.station ?? "").trim().toUpperCase();
    if (!station) return {};
    const { data } = await adminClient.from(TABLE)
      .select("report_date, shift, product, dip_end_liters, unit_price, telegram_chat_id, telegram_message_id, price_change")
      .eq("station", station).order("created_at", { ascending: false }).limit(30);
    const ctx: PoolCtx = { prevAft: {}, prevPrice: {} };
    for (const d of (data ?? []) as any[]) {
      if (d.telegram_message_id === rows[0]?.telegram_message_id && String(d.telegram_chat_id) === String(rows[0]?.telegram_chat_id)) continue;
      const sh = String(d.shift ?? "").toUpperCase();
      if (!d.price_change && dateIsPlausible(String(d.report_date ?? "")) && (SHIFT_SEQ as readonly string[]).includes(sh)) {
        const sl = { date: String(d.report_date), shift: sh };
        if (!ctx.last || slotRank(sl) > slotRank(ctx.last)) ctx.last = sl;
      }
      const code = POOL_CODE[String(d.product)];
      if (!code) continue;
      if (ctx.prevAft![code] === undefined && num(d.dip_end_liters) !== null && num(d.dip_end_liters)! > 0) ctx.prevAft![code] = d.dip_end_liters;
      if (ctx.prevPrice![code] === undefined && num(d.unit_price) !== null && num(d.unit_price)! > 0) ctx.prevPrice![code] = d.unit_price;
    }
    return ctx;
  } catch (e) {
    console.error("loadPoolCtx failed:", e instanceof Error ? e.message : String(e));
    return {};
  }
}

/** Handwritten 6 and 0 look alike: every single-digit 0<->6 swap of a meter reading. */
function digitVariants(v: number): number[] {
  const s = v.toFixed(2), out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const alt = s[i] === "0" ? "6" : s[i] === "6" ? "0" : null;
    if (alt) out.push(Number(s.slice(0, i) + alt + s.slice(i + 1)));
  }
  return out;
}

/** Liters sold on ONE hose. If the meters disagree with what the cashier wrote in pesos, try the 0<->6 reading. */
function hoseLiters(h: any, price: number, notes: string[], label: string): number | null {
  const bl = num(h?.beg_liter), el = num(h?.end_liter);
  const bs = num(h?.beg_sales), es = num(h?.end_sales);
  const written = num(h?.written_total_sales) ?? (bs !== null && es !== null ? es - bs : null);
  const expected = written !== null && written > 0 && price > 0 ? written / price : null;
  if (bl !== null && el !== null) {
    const delta = el - bl;
    const tol = expected !== null ? Math.max(0.8, expected * 0.02) : 0;
    if (delta >= 0 && (expected === null || Math.abs(delta - expected) <= tol)) return delta;
    if (expected !== null) {
      let best: { delta: number; what: string } | null = null;
      const consider = (b: number, e: number, what: string) => {
        const d = e - b;
        if (d >= 0 && Math.abs(d - expected) <= tol && (!best || Math.abs(d - expected) < Math.abs(best.delta - expected))) best = { delta: d, what };
      };
      for (const v of digitVariants(el)) consider(bl, v, `end ${el} read as ${v}`);
      for (const v of digitVariants(bl)) consider(v, el, `start ${bl} read as ${v}`);
      if (best) { notes.push(`${label}: meter digit 0/6 corrected (${(best as any).what})`); return (best as any).delta; }
      notes.push(`${label}: meter says ${round2(delta)} L but cashier's pesos say ${round2(expected)} L - used the pesos`);
      return expected;
    }
    if (delta < 0) { notes.push(`${label}: meter went backwards and no pesos written - hose ignored`); return null; }
    return delta;
  }
  if (expected !== null) { notes.push(`${label}: meter not readable - liters taken from the written pesos`); return expected; }
  if (!isBlankHose(h)) notes.push(`${label}: hose not readable - ignored`);
  return null;
}

type PoolBuild = { payload: Record<string, unknown>; check: string[]; fix?: { date: string; shift: string } } | { skip: string };

/** rows = the per-product table rows of ONE photo (fresh Row[] or rows read back from the table). */
function buildPoolPayload(rows: any[], ctx: PoolCtx = {}): PoolBuild {
  if (!rows.length) return { skip: "no rows" };
  const f = rows[0];
  const station = String(f.station ?? "").trim().toUpperCase();
  if (!station) return { skip: "station not readable" };
  const check: string[] = [];
  const slot = resolveSlot(String(f.report_date ?? "").trim(), String(f.shift ?? "").trim().toUpperCase(), ctx.last);
  if ("skip" in slot) return { skip: slot.skip };
  if (slot.note) check.push(slot.note);
  const { date, shift } = slot;

  const problems: string[] = [];
  const dipstick: Record<string, { bef: number; del: number; aft: number }> = {};
  const totals: Record<string, { l: number; s: number }> = {};
  const prices: Record<string, number> = {};
  for (const c of ["U", "P", "D"]) { dipstick[c] = { bef: 0, del: 0, aft: 0 }; totals[c] = { l: 0, s: 0 }; prices[c] = 0; }
  const pump1: unknown[] = [];
  const pump2: unknown[] = [];
  let cashSales = 0;
  let active = 0;
  if (String(f.extraction_confidence) === "low") check.push("photo was hard to read overall (low confidence)");

  for (const r of rows) {
    const code = POOL_CODE[String(r.product)];
    if (!code) continue;
    const name = String(r.product);
    const notes: string[] = [];
    const flags = String(r.flags ?? "");
    const price = num(r.unit_price) ?? 0;
    let usePrice = price;
    if (!(usePrice > 0) && ctx.prevPrice?.[code]) { usePrice = ctx.prevPrice[code]; notes.push(`${name}: price not readable - used earlier price ${usePrice}`); }

    // sold liters: corrected meters, cross-checked with the cashier's pesos and the dip
    const hoses = (Array.isArray(r.hose_detail) ? r.hose_detail : []).filter((h: any) => !isBlankHose(h));
    let meter: number | null = null;
    const perHose: { h: any; l: number | null }[] = [];
    for (const h of hoses) {
      const l = hoseLiters(h, usePrice, notes, `${name} pump ${h?.pump ?? "?"} hose ${h?.hose_no ?? "?"}`);
      perHose.push({ h, l });
      if (l !== null) meter = (meter ?? 0) + l;
    }
    if (hoses.length === 0) meter = num(r.meter_sold_liters);
    const pesosTotal = num(r.written_sales_pesos);
    const writtenL = pesosTotal !== null && usePrice > 0 ? pesosTotal / usePrice : null;
    const del = num(r.delivered_liters) ?? 0;
    const dBeg0 = num(r.dip_beg_liters), dEnd0 = num(r.dip_end_liters);
    const dipImplied = dBeg0 !== null && dEnd0 !== null ? dBeg0 + del - dEnd0 : null;

    let sold: number | null = meter;
    if (meter !== null && writtenL !== null && Math.abs(meter - writtenL) > Math.max(1, meter * 0.03)) {
      if (dipImplied !== null && Math.abs(writtenL - dipImplied) < Math.abs(meter - dipImplied)) { sold = writtenL; notes.push(`${name}: meters (${round2(meter)} L) and written pesos (${round2(writtenL)} L) disagree - used the pesos, closer to the dip`); }
      else notes.push(`${name}: meters (${round2(meter)} L) and written pesos (${round2(writtenL)} L) disagree - kept the meters`);
    } else if (meter === null && writtenL !== null) { sold = writtenL; notes.push(`${name}: sold liters taken from the written pesos`); }
    else if (meter === null && dipImplied !== null && dipImplied > 0) { sold = dipImplied; notes.push(`${name}: sold liters estimated from the dip only`); }
    const l = sold ?? 0;
    const s = pesosTotal !== null && Math.abs(l - (writtenL ?? l)) <= Math.max(1, l * 0.03) ? pesosTotal : usePrice > 0 ? l * usePrice : 0;

    // dipstick: fill a missing reading from the previous report, or assume no unexplained change
    let bef = dBeg0, aft = dEnd0;
    const hasActivity = l > 0 || s > 0;
    if (bef === null && ctx.prevAft?.[code] !== undefined) { bef = ctx.prevAft[code]; notes.push(`${name}: opening dip not readable - used the last closing dip ${bef}`); }
    if (aft === null && bef !== null) { aft = round2(bef + del - l); if (hasActivity || dBeg0 !== null) notes.push(`${name}: closing dip not readable - assumed ${aft} (no unexplained change)`); }
    if (bef === null && aft !== null) { bef = round2(aft + l - del); notes.push(`${name}: opening dip not readable - assumed ${bef}`); }
    if (hasActivity && (bef === null || aft === null)) problems.push(`${name}: no dipstick reading here or in any earlier report`);
    if (hasActivity && !(usePrice > 0)) problems.push(`${name}: price not readable and none on record`);
    if (hasActivity) active++;
    if (flags.includes("dipstick_rose_without_delivery")) notes.push(`${name}: tank rose with no delivery written - delivery missing or dip misread`);
    check.push(...notes);

    dipstick[code] = { bef: bef ?? 0, del, aft: aft ?? 0 };
    totals[code] = { l: round2(l), s: round2(s) };
    prices[code] = usePrice;
    cashSales += s;
    for (const { h, l: hl } of perHose) {
      const bs = num(h?.beg_sales), es = num(h?.end_sales);
      const ss = num(h?.written_total_sales) ?? (bs !== null && es !== null ? es - bs : (hl ?? 0) * usePrice);
      (h?.pump === 2 ? pump2 : pump1).push({ prod: code, shift_liters: round2(hl ?? 0), shift_sales: round2(ss) });
    }
  }
  if (!active) {
    const anyDip = rows.some((r) => num(r.dip_beg_liters) !== null || num(r.dip_end_liters) !== null);
    if (!anyDip) problems.push("nothing readable on the report (no sales, no dipstick)");
    else check.push("no fuel sales read on this report - recorded as zero sales");
  }
  if (problems.length) return { skip: [...new Set(problems)].join("; ") };

  return {
    payload: {
      src: "telegram", // pool monitor: no cash row, and an encoder copy always outranks this one
      station, date, shift,
      seg: Number(f.seg ?? 1) || 1,      // price-change parts are numbered 1,2,..; the end-of-shift photo is the last
      final: !f.price_change,            // a price-change part does not finish the shift
      cashier: "",
      pa: String(f.attendant ?? ""),
      check,                             // every guess made above, shown to the owners as "To verify"
      prices, dipstick, product_totals: totals, pump1, pump2,
      cash_sales: round2(cashSales), cash_remit: 0, over_short: 0, expenses: [],
      submitted_at: new Date().toISOString(),
    },
    check,
    fix: date !== String(f.report_date ?? "") || shift !== String(f.shift ?? "").toUpperCase() ? { date, shift } : undefined,
  };
}

async function setPoolStatus(chatId: unknown, messageId: number, status: string, note: string | null) {
  try {
    await byMessage(adminClient
      .from(TABLE)
      .update({
        pool_status: status,
        pool_note: note ? note.slice(0, 300) : null,
        pool_sent_at: status === "sent" ? new Date().toISOString() : null,
      }), chatId, messageId);
  } catch (e) {
    console.error("setPoolStatus failed:", e instanceof Error ? e.message : String(e));
  }
}

async function postToPool(payload: Record<string, unknown>): Promise<{ ok: boolean; note: string }> {
  if (!POOL_URL) return { ok: false, note: "POOL_MONITOR_URL is not set" };
  try {
    const res = await fetch(POOL_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
      redirect: "follow",
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let j: any = {};
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (j?.ok === true) return { ok: true, note: j.ignored ? "pool kept a better copy" : "" };
    return { ok: false, note: String(j?.error ?? `HTTP ${res.status}`).slice(0, 200) };
  } catch (e) {
    return { ok: false, note: e instanceof Error ? e.message : String(e) };
  }
}

/** Never throws. quiet = no owner alert (used by the background retry of failed hand-offs). */
async function forwardToPool(rows: any[], messageId: number, quiet = false) {
  try {
    if (!POOL_URL) return;
    const chatId = rows[0]?.telegram_chat_id ?? null;
    const ctx = await loadPoolCtx(rows);
    const built = buildPoolPayload(rows, ctx);
    const label = `${rows[0]?.station ?? "?"} ${rows[0]?.shift ?? "?"} ${rows[0]?.report_date ?? "?"}`;
    if ("skip" in built) {
      await setPoolStatus(chatId, messageId, "skipped", built.skip);
      if (!quiet) {
        await alertOwner(
          `⚠️ ${label} is logged but NOT added to the pool report: ${built.skip}.\nEnter this shift in the encoder (or re-post a clearer photo) so the pooled stock stays right.`,
          true,
        );
      }
      return;
    }
    if (built.fix) {   // keep the stored report on the date/shift the sequence gave it
      try {
        await byMessage(adminClient.from(TABLE).update({ report_date: built.fix.date, shift: built.fix.shift }), chatId, messageId);
        await adminClient.from(TRANSFERS).update({ report_date: built.fix.date, shift: built.fix.shift })
          .eq("source_chat_id", chatId).eq("source_message_id", messageId).eq("status", "pending");
      } catch (_) { /* best effort */ }
    }
    // The pool only knows sales and deliveries, so tell the owners when a borrow is inside the meter figure.
    const { data: moved } = await adminClient.from(TRANSFERS).select("product, liters, from_station, to_station")
      .eq("source_chat_id", chatId).eq("source_message_id", messageId).neq("status", "rejected");
    for (const t of moved ?? []) {
      built.check.push(`${t.product}: ${t.liters} L borrow ${t.from_station ?? "?"} -> ${t.to_station ?? "?"} is not a retail sale - it may be inside the meter total`);
    }
    const r = await postToPool(built.payload);
    if (r.ok) {
      await setPoolStatus(chatId, messageId, "sent", built.check.length ? `to verify: ${built.check.join(" | ")}`.slice(0, 280) : r.note || null);
      if (built.check.length && !quiet) {
        await alertOwner(`⚠️ ${built.payload.station} ${built.payload.shift} ${built.payload.date} is in the pool report using best guesses - please verify against the photo:\n• ${built.check.join("\n• ")}`, true);
      }
    } else {
      await setPoolStatus(chatId, messageId, "failed", r.note);
      if (!quiet) {
        await alertOwner(
          `⚠️ ${label} is logged but the pool report update failed (${r.note}). It will be retried automatically.`,
        );
      }
    }
  } catch (e) {
    console.error("forwardToPool failed:", e instanceof Error ? e.message : String(e));
  }
}

/** Re-sends every report whose pool hand-off failed earlier. */
async function retryPool(): Promise<number> {
  try {
    const { data, error } = await adminClient
      .from(TABLE)
      .select("*")
      .eq("pool_status", "failed")
      .order("created_at", { ascending: true })
      .limit(60);
    if (error || !data?.length) return 0;
    const byMsg = new Map<string, any[]>();
    for (const r of data) {
      const key = `${r.telegram_chat_id}:${r.telegram_message_id}`;
      const list = byMsg.get(key) ?? [];
      list.push(r);
      byMsg.set(key, list);
    }
    for (const list of byMsg.values()) await forwardToPool(list, list[0].telegram_message_id, true);
    return byMsg.size;
  } catch (e) {
    console.error("retryPool failed:", e instanceof Error ? e.message : String(e));
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Owner alerts (new private group). Rate-limited so a bad key doesn't spam you.
// ---------------------------------------------------------------------------

async function alertOwner(text: string, always = false, job?: Job) {
  if (!ALERT_CHAT_ID) return;
  try {
    if (!always) {
      const since = new Date(Date.now() - ALERT_GAP_HOURS * 3600 * 1000).toISOString();
      const { data } = await adminClient.from(PENDING).select("id").gt("alerted_at", since).limit(1);
      if (data && data.length) return;
    }
    await tg("sendMessage", { chat_id: ALERT_CHAT_ID, text, disable_web_page_preview: true });
    if (job) {
      await adminClient
        .from(PENDING)
        .update({ alerted_at: new Date().toISOString() })
        .eq("chat_id", String(job.chatId))
        .eq("telegram_message_id", job.messageId);
    }
  } catch (e) {
    console.error("alertOwner failed:", e instanceof Error ? e.message : String(e));
  }
}

const isAuthError = (e: any) =>
  e?.status === 401 || /authentication_error|invalid x-api-key/i.test(String(e?.message ?? e));

// ---------------------------------------------------------------------------
// Pipeline — a photo is NEVER dropped: if reading it fails for any reason it is queued
// in telegram_pending_photos (Telegram keeps the file) and retried automatically.
// ---------------------------------------------------------------------------

type PhotoSize = { file_id: string; width?: number; height?: number; file_size?: number };
type Job = {
  chatId: number | string;
  messageId: number;
  photo: PhotoSize[];
  caption: string;
  reportedBy: string;
  link: string;
};

function jobFromMessage(message: any): Job {
  const reportedBy =
    [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") ||
    message.from?.username ||
    "";
  return {
    chatId: message.chat.id,
    messageId: message.message_id,
    photo: message.photo,
    caption: typeof message.caption === "string" ? message.caption : "",
    reportedBy,
    link: messageLink(message.chat, message.message_id),
  };
}

function bestFileId(photo: PhotoSize[]): string {
  return photo.reduce((a, b) => {
    const area = (p: PhotoSize) => (p.width ?? 0) * (p.height ?? 0) || (p.file_size ?? 0);
    return area(b) > area(a) ? b : a;
  }).file_id;
}

async function alreadyLogged(job: Job): Promise<boolean> {
  const { data } = await byMessage(adminClient.from(TABLE).select("id"), job.chatId, job.messageId).limit(1);
  return !!(data && data.length);
}

// ---------------------------------------------------------------------------
// Price change mid-shift: the crew posts an extra photo captioned "PRICE CHANGE" at the moment the price
// changes (meters/dip as of that moment, old prices). The normal end-of-shift photo then covers the rest of the
// shift at the new prices. The pool adds the parts up and prices each part at its own price.
// ---------------------------------------------------------------------------
const isPriceChange = (caption: string) => /price\s*-?\s*change|\bPC\b/i.test(caption || "");

/** Which part of the shift is this photo? Price-change photos count 1,2,...; the final photo is the one after. */
async function segmentFor(r: any, pc: boolean, caption: string): Promise<number> {
  const { data } = await adminClient.from(TABLE).select("telegram_chat_id, telegram_message_id")
    .eq("station", r.station).eq("report_date", r.report_date).eq("shift", r.shift).eq("price_change", true);
  const n = new Set((data ?? []).map((d: any) => `${d.telegram_chat_id}:${d.telegram_message_id}`)).size;
  if (pc) {
    const m = (caption || "").match(/price\s*-?\s*change\s*#?\s*(\d)/i);
    return m ? Math.max(1, parseInt(m[1], 10)) : n + 1;
  }
  return n + 1;
}

/** Download -> read with Claude -> insert. Throws on ANY failure (caller queues it). */
async function runReport(job: Job): Promise<{ extraction: Extraction; rows: Row[]; extra: string }> {
  const { base64, mediaType, fileId } = await downloadPhoto(job.photo);
  const extraction = await extractReport(base64, mediaType);
  applyCaptionOverrides(extraction, job.caption);
  const scope = (await loadScopes()).find((s) => String(s.chat_id) === String(job.chatId));
  const groupStation = scope && scope.station_code !== "ALL" ? scope.station_code : null;
  const stationFlag = applyChatStation(extraction, groupStation);
  const rows = buildRows(extraction, {
    fileId,
    link: job.link,
    chatId: job.chatId,
    messageId: job.messageId,
    reportedBy: job.reportedBy,
    stationFlag,
  });
  // Idempotent: Telegram re-deliveries / retries must never create duplicate rows.
  if (rows.length > 0) {
    const pc = isPriceChange(job.caption);
    if (!(await alreadyLogged(job))) {
      const seg = await segmentFor(rows[0], pc, job.caption);
      for (const r of rows as any[]) { r.price_change = pc; r.seg = seg; }
      await insertRows(rows);
    } else {
      const { data } = await byMessage(adminClient.from(TABLE).select("seg, price_change"), job.chatId, job.messageId).limit(1);
      for (const r of rows as any[]) { r.price_change = data?.[0]?.price_change ?? pc; r.seg = data?.[0]?.seg ?? 1; }
    }
  }
  const moved = await recordTransfers(job, extraction);
  const notes = moved.map(transferReplyLine);
  if (stationFlag) notes.push(`⚠️ Report says ${extraction.station} but this is the ${groupStation} group. Kept as ${extraction.station} - please check.`);
  return { extraction, rows, extra: notes.length ? "\n" + notes.join("\n") : "" };
}

/** Saves borrow lines as PENDING only; a person confirms them in Sales Admin. Never fails the report. */
async function recordTransfers(job: Job, x: Extraction): Promise<Transfer[]> {
  if (!x.transfers?.length) return [];
  let aliases: Record<string, string> = {};
  try {
    const { data } = await adminClient.from("station_aliases").select("alias, station_code");
    aliases = Object.fromEntries((data ?? []).map((a: any) => [a.alias, a.station_code]));
  } catch (e) {
    console.error("station_aliases failed:", e instanceof Error ? e.message : String(e));
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(x.report_date ?? "") && !isNaN(Date.parse(x.report_date!)) ? x.report_date : null;
  const found = transferRows(x.transfers, x.station, aliases)
    .map((t) => ({ ...t, report_date: date, shift: x.shift ? x.shift.toUpperCase() : null }));
  for (const t of found) {
    try {
      // The same sheet re-posted, or the other station's sheet, describes the same fuel: keep one row.
      if (date && t.shift && t.from_station && t.to_station) {
        const { data: same } = await adminClient.from(TRANSFERS).select("id").eq("report_date", date).eq("shift", t.shift)
          .eq("from_station", t.from_station).eq("to_station", t.to_station).eq("product", t.product).eq("liters", t.liters)
          .neq("status", "rejected").limit(1);
        if (same?.length) continue;
      }
      const { error } = await adminClient.from(TRANSFERS).upsert(
        { ...t, source_chat_id: job.chatId, source_message_id: job.messageId },
        { onConflict: "source_chat_id,source_message_id,product,liters", ignoreDuplicates: true },
      );
      if (error) console.error("transfer insert failed:", error.message);
    } catch (e) {
      console.error("recordTransfers failed:", e instanceof Error ? e.message : String(e));
    }
  }
  return found;
}

async function enqueue(job: Job, err: string) {
  try {
    const { error } = await adminClient.from(PENDING).upsert(
      {
        chat_id: String(job.chatId),
        telegram_message_id: job.messageId,
        file_id: bestFileId(job.photo),
        caption: job.caption || null,
        reported_by: job.reportedBy || null,
        link: job.link || null,
        attempts: 1,
        last_error: err.slice(0, 500),
        last_attempt_at: new Date().toISOString(),
        done_at: null,
      },
      { onConflict: "chat_id,telegram_message_id" },
    );
    if (error) console.error("enqueue failed:", error.message);
  } catch (e) {
    console.error("enqueue failed:", e instanceof Error ? e.message : String(e));
  }
}

async function handleFailure(job: Job, e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  console.error("processPhoto failed:", msg);
  await enqueue(job, msg);
  if (isAuthError(e)) {
    await reply(
      job.chatId,
      job.messageId,
      "⏳ Photo saved. The AI reader has a key problem — the owner was alerted. It will be logged automatically once fixed; no need to re-post.",
    );
    await alertOwner(
      "🔑 SHIFT REPORT BOT: the Anthropic API key was rejected (401).\nEvery photo is being SAVED and will be logged automatically once the key works — nothing is lost.\nFix: create a new key (Expires: Never) and replace the ANTHROPIC_API_KEY secret in Supabase, then send /retry in this group.",
      false,
      job,
    );
  } else {
    await reply(
      job.chatId,
      job.messageId,
      `⏳ Photo saved, but it could not be read just now. It will be retried automatically; no need to re-post.\n\n(${msg.slice(0, 160)})`,
    );
    await alertOwner(
      `⚠️ SHIFT REPORT BOT: could not read a report photo${job.reportedBy ? " from " + job.reportedBy : ""}.\nIt is saved and will be retried automatically (up to ${MAX_ATTEMPTS} tries).\nError: ${msg.slice(0, 200)}`,
      false,
      job,
    );
  }
}

// ---------------------------------------------------------------------------
// Attendance: the P/A named on a report is recorded as "reported on shift" (never straight into
// timesheet_entries -- a supervisor confirms it in Timesheet Admin). Names are matched to `employees`.
// ---------------------------------------------------------------------------
function normName(s: string): string {
  return String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

async function matchEmployee(name: string): Promise<string | number | null> {
  const n = normName(name);
  if (!n) return null;
  const { data: al } = await adminClient.from("employee_name_aliases").select("employee_id").eq("alias_norm", n).limit(1);
  if (al && al.length) return al[0].employee_id;
  const { data: emps } = await adminClient.from("employees").select("id, full_name").eq("status", "active");
  const list = (emps ?? []).map((e: any) => ({ id: e.id, norm: normName(e.full_name) }));
  const exact = list.filter((e) => e.norm === n);
  if (exact.length === 1) return exact[0].id;
  const toks = n.split(" ");
  const sub = list.filter((e) => { const et = e.norm.split(" "); return toks.every((t) => et.includes(t)); });
  return sub.length === 1 ? sub[0].id : null;   // ambiguous or unknown -> left for a person to match once
}

/** Never throws. One row per person named in the P/A field ("Ben / Jose" = two people). */
async function recordAttendance(rows: any[]) {
  try {
    const f = rows[0];
    if (!f?.station || !f?.report_date || !f?.shift) return;
    const names = String(f.attendant ?? "").split(/[\/,&+]|\band\b/i).map((x) => x.trim()).filter(Boolean);
    for (const name of names) {
      const empId = await matchEmployee(name);
      const { error } = await adminClient.from("shift_report_attendance").upsert({
        station: String(f.station).toUpperCase(),
        report_date: f.report_date,
        shift: String(f.shift).toUpperCase(),
        role: "PA",
        reported_name: name,
        name_norm: normName(name),
        employee_id: empId,
        match_status: empId ? "matched" : "unmatched",
        source: "telegram",
        telegram_message_id: f.telegram_message_id,
      }, { onConflict: "station,report_date,shift,role,name_norm", ignoreDuplicates: true });
      if (error) console.error("attendance upsert failed:", error.message);
    }
  } catch (e) {
    console.error("recordAttendance failed:", e instanceof Error ? e.message : String(e));
  }
}

async function processPhoto(message: any) {
  const job = jobFromMessage(message);
  let res: { extraction: Extraction; rows: Row[]; extra: string };
  try {
    res = await runReport(job);
  } catch (e) {
    await handleFailure(job, e);
    return;
  }
  try {
    if (res.rows.length === 0) {
      await reply(
        job.chatId,
        job.messageId,
        "⚠️ I read the photo but found no pump or dipstick figures on it. Nothing logged — please re-post a clearer shot of the full report.",
      );
      return;
    }
    const r0: any = res.rows[0];
    const pcNote = r0?.price_change
      ? `💲 PRICE-CHANGE report (part ${r0.seg}) logged. When the shift ends, send the normal end-of-shift report as usual.\n\n`
      : "";
    await reply(job.chatId, job.messageId, pcNote + buildReplyText(res.extraction, res.rows) + res.extra);
    await forwardToPool(res.rows, job.messageId);
    await recordAttendance(res.rows);
    await checkLoss(job.chatId, res.extraction.station);
    await drainQueue(false); // the key just worked: clear anything that was waiting
  } catch (e) {
    console.error("post-save steps failed:", e instanceof Error ? e.message : String(e));
  }
}

/** Re-processes queued photos. force = ignore the retry gap and give up-counters a fresh start (/retry). */
async function drainQueue(force: boolean): Promise<{ done: number; failed: number; waiting: number }> {
  const out = { done: 0, failed: 0, waiting: 0 };
  try {
    if (force) await adminClient.from(PENDING).update({ attempts: 0 }).is("done_at", null);
    const gap = new Date(Date.now() - RETRY_GAP_MIN * 60 * 1000).toISOString();
    let q = adminClient
      .from(PENDING)
      .select("*")
      .is("done_at", null)
      .lt("attempts", MAX_ATTEMPTS)
      .order("created_at", { ascending: true })
      .limit(5);
    if (!force) q = q.or(`last_attempt_at.is.null,last_attempt_at.lt.${gap}`);
    const { data, error } = await q;
    if (error || !data?.length) {
      out.waiting = await countWaiting();
      return out;
    }
    for (const p of data) {
      // claim the job (optimistic lock) so two overlapping runs never process it twice
      const { data: claimed } = await adminClient
        .from(PENDING)
        .update({ attempts: p.attempts + 1, last_attempt_at: new Date().toISOString() })
        .eq("id", p.id)
        .eq("attempts", p.attempts)
        .select("id");
      if (!claimed?.length) continue;
      const job: Job = {
        chatId: p.chat_id,
        messageId: Number(p.telegram_message_id),
        photo: [{ file_id: p.file_id }],
        caption: p.caption ?? "",
        reportedBy: p.reported_by ?? "",
        link: p.link ?? "",
      };
      try {
        const res = await runReport(job);
        await adminClient.from(PENDING).update({ done_at: new Date().toISOString(), last_error: null }).eq("id", p.id);
        out.done++;
        if (res.rows.length === 0) {
          await reply(job.chatId, job.messageId, "⚠️ Retried this photo but found no pump or dipstick figures on it. Please re-post a clearer shot.");
        } else {
          await reply(job.chatId, job.messageId, "✅ Logged (retried)\n" + buildReplyText(res.extraction, res.rows) + res.extra);
          await forwardToPool(res.rows, job.messageId);
          await recordAttendance(res.rows);
          await checkLoss(job.chatId, res.extraction.station);
        }
      } catch (e) {
        out.failed++;
        const msg = e instanceof Error ? e.message : String(e);
        await adminClient.from(PENDING).update({ last_error: msg.slice(0, 500) }).eq("id", p.id);
        if (p.attempts + 1 >= MAX_ATTEMPTS) {
          await reply(job.chatId, job.messageId, `⚠️ Still could not read this photo after ${MAX_ATTEMPTS} tries — please re-post a clearer shot.`);
          await alertOwner(`⚠️ Gave up on a photo from ${job.reportedBy || "?"} after ${MAX_ATTEMPTS} tries: ${msg.slice(0, 200)}\nSend /retry after fixing the cause.`, true);
        }
      }
    }
  } catch (e) {
    console.error("drainQueue failed:", e instanceof Error ? e.message : String(e));
  }
  out.waiting = await countWaiting();
  return out;
}

async function countWaiting(): Promise<number> {
  try {
    const { count } = await adminClient.from(PENDING).select("id", { count: "exact", head: true }).is("done_at", null);
    return count ?? 0;
  } catch {
    return 0;
  }
}

const todayManila = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// /summary and /loss: read-only, for allow-listed chats.
// ---------------------------------------------------------------------------

async function rowsOf(q: any): Promise<any[]> {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data ?? [];
}

async function runSummaryCommand(chatId: number | string, messageId: number, arg: string, scopeStation: string) {
  try {
    const all = arg === "ALL" || (!arg && scopeStation === "ALL");
    const branches = (await rowsOf(adminClient.from("branches").select("id, code").like("code", "GS%").order("code")));
    const products = await rowsOf(adminClient.from("fuel_products").select("id, name"));
    const current = await rowsOf(adminClient.from("fuel_delivery_stock_reconciliation").select("*").eq("is_current_batch", true));
    const station = arg && arg !== "ALL" ? arg : scopeStation;
    if (!all && !branches.some((b) => b.code === station)) return await reply(chatId, messageId, `I don't know station ${station}.`);
    const rowsFor = (code: string): CycleRow[] => {
      const id = branches.find((b) => b.code === code)?.id;
      return current.filter((r) => r.branch_id === id)
        .map((r) => ({ ...r, product: products.find((p) => p.id === r.product_id)?.name ?? "?" }))
        .sort((a, b) => PRODUCT_ORDER.indexOf(a.product) - PRODUCT_ORDER.indexOf(b.product));
    };
    const codes = branches.map((b) => b.code as string);
    const text = all
      ? summaryAllText(codes, Object.fromEntries(codes.map((c) => [c, rowsFor(c)])))
      : summaryText(station, rowsFor(station));
    const pools = (await rowsOf(adminClient.rpc("fn_supplier_pool_owed"))).filter((p) => all || p.station_codes.includes(station));
    await reply(chatId, messageId, [text, ...pools.map(owedText)].join("\n\n"));
  } catch (e) {
    console.error("/summary failed:", e instanceof Error ? e.message : String(e));
    await reply(chatId, messageId, "⚠️ Could not read the summary just now. Try again in a minute.");
  }
}

/** Since the station's last recorded delivery, or the last 14 days when there is none. */
async function lossFor(station: string, range?: { from: string; to: string }) {
  const last = (await rowsOf(adminClient.from("fuel_deliveries").select("delivery_date, branches!inner(code)")
    .eq("branches.code", station).order("delivery_date", { ascending: false }).limit(1)))[0]?.delivery_date as string | undefined;
  const from = range?.from ?? last ?? addDay(todayManilaStr(), -14);
  const to = range?.to ?? todayManilaStr();
  const rows = await rowsOf(adminClient.from(TABLE)
    .select("report_date, station, shift, attendant, product, seg, meter_sold_liters, unit_price, dip_beg_liters, dip_end_liters, delivered_liters, flags, hose_detail, telegram_message_id, created_at")
    .eq("station", station).gte("report_date", from).lte("report_date", to).order("created_at", { ascending: false }).limit(1000));
  const transfers = await rowsOf(adminClient.from(TRANSFERS)
    .select("report_date, shift, from_station, to_station, product, liters, value_pesos, raw_text, status")
    .neq("status", "rejected").gte("report_date", from).lte("report_date", to));
  const res = computeShifts(rows, transfers, station, from, to);
  const label = range ? `${shortDate(from)} to ${shortDate(to)}`
    : last ? `Since last delivery (${shortDate(last)})` : `Last 14 days (no delivery recorded), from ${shortDate(from)}`;
  return { res, cyc: cycles(res.lines), from, label, cycleKey: last ?? "rolling" };
}

async function runLossCommand(chatId: number | string, messageId: number, station: string, range?: { from: string; to: string }) {
  try {
    const { res, cyc, label } = await lossFor(station, range);
    const hours = await rowsOf(adminClient.from("shift_templates")
      .select("shift_label, scheduled_time_in, scheduled_time_out, branches!inner(code)").eq("branches.code", station));
    await reply(chatId, messageId, lossText(station, res, cyc, label, shiftHoursText(hours)));
  } catch (e) {
    console.error("/loss failed:", e instanceof Error ? e.message : String(e));
    await reply(chatId, messageId, "⚠️ Could not work out the figures just now. Try again in a minute.");
  }
}

/** After each logged report: tell the group when a product's running difference reaches the limit. Never throws. */
async function checkLoss(chatId: number | string, station: string | null) {
  try {
    if (!station) return;
    const { cyc, from, cycleKey } = await lossFor(station);
    const prev = await rowsOf(adminClient.from("telegram_loss_alerts").select("*").eq("station_code", station));
    const due = cyc.filter((c) => shouldAlert(c, prev.find((p) => p.product === c.product), cycleKey));
    for (const c of cyc.filter((x) => !x.breached)) {
      await adminClient.from("telegram_loss_alerts").delete().eq("station_code", station).eq("product", c.product);
    }
    if (!due.length) return;
    await tg("sendMessage", { chat_id: chatId, text: alertText(station, from, due) });
    await adminClient.from("telegram_loss_alerts").upsert(due.map((c) => ({
      station_code: station, product: c.product, cycle_key: cycleKey, alerted_variance: c.variance, alerted_at: new Date().toISOString(),
    })));
  } catch (e) {
    console.error("checkLoss failed:", e instanceof Error ? e.message : String(e));
  }
}

/** /last GS1 -- "no other station to follow": the pool marks every station that has not reported as closed. */
async function runLastCommand(chatId: number | string, messageId: number, station: string) {
  const { data } = await adminClient.from(TABLE).select("report_date, shift, telegram_message_id")
    .eq("station", station).eq("price_change", false).order("created_at", { ascending: false }).limit(1);
  const last = data?.[0];
  if (!last) { await reply(chatId, messageId, `I have no report from ${station} yet. Post its shift report photo first, then send /last ${station}.`); return; }
  const r = await postToPool({ closeout: true, station, date: last.report_date, shift: last.shift });
  await reply(chatId, messageId, r.ok
    ? `✅ ${station} ${last.shift} ${last.report_date}: other stations marked closed (their stock carries over). Combined report is going to the owners' group.`
    : `⚠️ Could not reach the pool report (${r.note}). Try /last ${station} again in a minute.`);
}

/** /closed GS2 AM [YYYY-MM-DD] -- that station did not operate this shift; its stock is carried over. */
async function runClosedCommand(chatId: number | string, messageId: number, station: string, shift: string, date: string) {
  const r = await postToPool({ closed: true, station, date, shift });
  await reply(chatId, messageId, r.ok
    ? `✅ ${station} marked closed for ${shift} ${date}. Its stock carries over.`
    : `⚠️ Could not reach the pool report (${r.note}). Try again in a minute.`);
}

async function runRetryCommand(chatId: number | string, messageId: number) {
  const q = await drainQueue(true);
  const p = await retryPool();
  await reply(
    chatId,
    messageId,
    `🔁 Retry done: ${q.done} photo(s) logged, ${q.failed} still failing, ${q.waiting} waiting. Pool hand-offs re-sent: ${p}.`,
  );
}

// Guards against Telegram re-delivering an update whose ack we were too slow to return.
const seenUpdates = new Set<number>();

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("ok", { status: 200 });

  // An unauthenticated endpoint by necessity (Telegram cannot send a Supabase JWT), so
  // the shared secret Telegram echoes back on every call is the first gate.
  if (WEBHOOK_SECRET) {
    const got = req.headers.get("x-telegram-bot-api-secret-token");
    if (got !== WEBHOOK_SECRET) return new Response("forbidden", { status: 401 });
  }

  let update: any;
  try {
    update = await req.json();
  } catch {
    return new Response("ok", { status: 200 });
  }

  // Scheduled retry hook (optional pg_cron / any caller that knows the webhook secret):
  // POST {"action":"retry"} re-processes queued photos and failed pool hand-offs.
  if (update?.action === "retry") {
    const q = await drainQueue(false);
    const p = await retryPool();
    return json({ ok: true, ...q, pool_resent: p });
  }

  const message = update.message ?? update.channel_post ?? update.edited_message ?? null;
  const chatId = message?.chat?.id;

  // /id works in any chat, listed or not: it is how a new group's id is found before it is added
  // to telegram_chat_scopes. Everything else needs a listed, active chat.
  const cmdText = String(message?.text ?? "");
  if (message && /^\/id(@\w+)?\s*$/i.test(cmdText)) {
    await reply(chatId, message.message_id, `This chat's id is: ${chatId}`);
    return new Response("ok", { status: 200 });
  }
  if (!message) return new Response("ok", { status: 200 });

  const scope = (await loadScopes()).find((s) => String(s.chat_id) === String(chatId));
  if (!scope) return new Response("ok", { status: 200 });
  const fromOwner = scope.station_code === "ALL";
  const fromAllowed = !fromOwner;

  // Telegram gives a group a new id when it is upgraded to a supergroup: follow it.
  if (message.migrate_to_chat_id) {
    const { error } = await adminClient.from("telegram_chat_scopes")
      .update({ chat_id: message.migrate_to_chat_id }).eq("chat_id", chatId);
    if (error) console.error("chat migration failed:", error.message);
    return new Response("ok", { status: 200 });
  }

  const summaryM = cmdText.match(/^\/summary(?:@\w+)?(?:\s+(GS\s?\d|all))?\s*$/i);
  const lossM = cmdText.match(/^\/loss(?:@\w+)?(?:\s+(GS\s?\d))?(?:\s+(\d{4}-\d{2}-\d{2})\s+(\d{4}-\d{2}-\d{2}))?\s*$/i);
  if (summaryM || lossM) {
    const arg = ((summaryM ?? lossM)![1] ?? "").replace(/\s/g, "").toUpperCase();
    const station = arg || scope.station_code;
    const work = summaryM
      ? runSummaryCommand(chatId, message.message_id, arg, scope.station_code)
      : station === "ALL"
      ? reply(chatId, message.message_id, "Type the station after the command, e.g.  /loss GS1")
      : runLossCommand(chatId, message.message_id, station, lossM![2] ? { from: lossM![2], to: lossM![3] } : undefined);
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(work);
    else await work;
    return new Response("ok", { status: 200 });
  }

  // /retry — from the shift-report group or the owner's private group.
  if (message && (fromAllowed || fromOwner) && /^\/retry(@\w+)?\b/i.test(String(message.text ?? ""))) {
    const work = runRetryCommand(chatId, message.message_id);
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(work);
    else await work;
    return new Response("ok", { status: 200 });
  }

  // /last GS1  and  /closed GS2 AM [date] -- same two groups as /retry.
  const lastM = cmdText.match(/^\/(?:last|nomore)(?:@\w+)?(?:\s+(GS\s?\d))?/i);
  const closedM = cmdText.match(/^\/closed(?:@\w+)?(?:\s+(GS\s?\d))?(?:\s+(AM|PM|GY))?(?:\s+(\d{4}-\d{2}-\d{2}))?/i);
  if (message && (fromAllowed || fromOwner) && (lastM || closedM)) {
    let work: Promise<void>;
    if (lastM) {
      const st = (lastM[1] ?? "").replace(/\s/g, "").toUpperCase();
      work = st ? runLastCommand(chatId, message.message_id, st)
        : reply(chatId, message.message_id, "Type the station after the command, e.g.  /last GS1  (use it after the final shift report of the shift).");
    } else {
      const st = (closedM![1] ?? "").replace(/\s/g, "").toUpperCase();
      const sh = (closedM![2] ?? "").toUpperCase();
      work = st && sh ? runClosedCommand(chatId, message.message_id, st, sh, closedM![3] ?? todayManila())
        : reply(chatId, message.message_id, "Use:  /closed GS2 AM   (add a date like 2026-12-14 if it is not today).");
    }
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(work);
    else await work;
    return new Response("ok", { status: 200 });
  }

  // Allow-list: a photo from any other chat, or in a DM to the bot, is ignored outright —
  // no row, no reply.
  if (!message?.photo || !fromAllowed) {
    return new Response("ok", { status: 200 });
  }

  const updateId = Number(update.update_id);
  if (Number.isFinite(updateId)) {
    if (seenUpdates.has(updateId)) return new Response("ok", { status: 200 });
    seenUpdates.add(updateId);
    if (seenUpdates.size > 500) seenUpdates.clear();
  }

  // Ack Telegram immediately and do the slow work (download + vision + DB insert) after.
  // Telegram retries any webhook call it doesn't get a prompt 200 for, and a retry here
  // would mean duplicate rows in the table.
  const work = processPhoto(message);
  if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) {
    EdgeRuntime.waitUntil(work);
  } else {
    await work;
  }

  return new Response("ok", { status: 200 });
});