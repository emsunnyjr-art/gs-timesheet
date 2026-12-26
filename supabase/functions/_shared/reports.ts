// Pure calculations and wording for /summary, /loss and borrow lines.
// No Deno, network or database access in here, so it can be run directly with node for testing.

export type Status = "pending" | "confirmed" | "rejected";

export type ReconRow = {
  report_date: string | null;
  station: string | null;
  shift: string | null;
  attendant: string | null;
  product: string;
  seg: number | null;
  meter_sold_liters: number | string | null;
  unit_price: number | string | null;
  dip_beg_liters: number | string | null;
  dip_end_liters: number | string | null;
  delivered_liters: number | string | null;
  flags: string | null;
  hose_detail: any;
  telegram_message_id: number;
  created_at: string;
};

export type Transfer = {
  report_date: string | null;
  shift: string | null;
  from_station: string | null;
  to_station: string | null;
  product: string;
  liters: number | string;
  value_pesos?: number | string | null;
  raw_text?: string | null;
  status: Status;
};

export const SHIFTS = ["AM", "PM", "GY"];
export const PRODUCT_ORDER = ["Diesel", "Premium", "Unleaded"];
const HOSE_MISREAD_PESOS = 20000; // same rule as the collector's own flag
const SHIFT_FLAG_LITERS = 20;     // same as the collector's VARIANCE_ABS_LITERS
const HANDOVER_LITERS = 15;
const ALERT_LITERS = 40;
const ALERT_PCT = 0.01;
const METERED_TOLERANCE = 0.05;   // a hose within 5% of the borrow means it went through the meter

const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const L = (v: number) => String(Math.round(v) || 0); // "|| 0" turns -0 into 0
const signed = (v: number) => (Math.round(v) > 0 ? "+" : "") + L(v);
export const commas = (v: number, dp = 0) =>
  v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
const peso = (v: number) => (v < 0 ? "-" : "") + "₱" + commas(Math.abs(v), Number.isInteger(v) ? 0 : 2);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const shortDate = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
const near = (a: number, b: number) => Math.abs(a - b) <= b * METERED_TOLERANCE;

/**
 * Did this borrow go through this hose? Yes when the hose moved within 5% of the borrow, or when a
 * hose over ₱20,000 drops back under it once the borrow is taken out (borrow + some retail).
 */
export function hoseCarriesBorrow(hoseLiters: number, hosePesos: number, borrow: number): boolean {
  if (near(hoseLiters, borrow)) return true;
  return hosePesos > HOSE_MISREAD_PESOS && hoseLiters > borrow &&
    hosePesos * (1 - borrow / hoseLiters) <= HOSE_MISREAD_PESOS;
}

export type ShiftLine = {
  date: string; shift: string; product: string; attendant: string | null; msg: number;
  dipBeg: number; dipEnd: number; delivered: number; meter: number;
  outMetered: number; outUnmetered: number; variance: number;
  transfers: Transfer[]; doubtful: boolean;
};
export type LossResult = {
  lines: ShiftLine[];
  skipped: { date: string; shift: string; product: string; msg: number; why: string }[];
};

const rank = (d: string, s: string) => (Date.parse(d + "T00:00:00Z") / 86400000) * 3 + SHIFTS.indexOf(s);

/**
 * One line per date + shift + product for one station. Drops blank stations, dates outside the
 * window (which also removes wrong-year misreads), repeats (latest post wins) and misreads.
 * variance = meter - tank. Negative = the tank dropped more than the meters explain.
 */
export function computeShifts(
  rows: ReconRow[], transfers: Transfer[], station: string, from: string, to: string,
): LossResult {
  const latest = new Map<string, ReconRow>();
  for (const r of rows) {
    const shift = String(r.shift ?? "").toUpperCase();
    const date = String(r.report_date ?? "");
    if (String(r.station ?? "").toUpperCase() !== station || !SHIFTS.includes(shift)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < from || date > to) continue;
    const key = [date, shift, r.product, r.seg ?? 1].join("|");
    const prev = latest.get(key);
    if (!prev || Date.parse(r.created_at) > Date.parse(prev.created_at)) latest.set(key, r);
  }

  // Price-change parts of one shift are added together.
  const groups = new Map<string, ReconRow[]>();
  for (const r of latest.values()) {
    const key = [r.report_date, String(r.shift).toUpperCase(), r.product].join("|");
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }

  const out: LossResult = { lines: [], skipped: [] };
  for (const [key, partsUnsorted] of groups) {
    const parts = partsUnsorted.sort((a, b) => (a.seg ?? 1) - (b.seg ?? 1));
    const [date, shift, product] = key.split("|");
    const last = parts[parts.length - 1];
    const skip = (why: string) => out.skipped.push({ date, shift, product, msg: last.telegram_message_id, why });

    const mine = transfers.filter((t) =>
      t.status !== "rejected" && t.report_date === date && t.shift === shift && t.product === product);
    const outs = mine.filter((t) => t.from_station === station);
    const inLiters = mine.filter((t) => t.to_station === station).reduce((s, t) => s + Number(t.liters), 0);

    // Match each borrow to at most one hose that moved about the same liters.
    const hoses = parts.flatMap((p) =>
      (Array.isArray(p.hose_detail) ? p.hose_detail : []).map((h: any) => {
        const b = n(h?.beg_liter), e = n(h?.end_liter);
        const liters = b !== null && e !== null ? e - b : null;
        const price = n(p.unit_price);
        const pesos = Math.max(n(h?.written_total_sales) ?? 0, liters !== null && price !== null ? liters * price : 0);
        return { liters, pesos, borrow: false };
      }));
    let outMetered = 0, outUnmetered = 0;
    for (const t of outs) {
      const hose = hoses.find((h) => !h.borrow && h.liters !== null && hoseCarriesBorrow(h.liters, h.pesos, Number(t.liters)));
      if (hose) { hose.borrow = true; outMetered += Number(t.liters); } else outUnmetered += Number(t.liters);
    }

    const dipBeg = n(parts[0].dip_beg_liters), dipEnd = n(last.dip_end_liters);
    const meters = parts.map((p) => n(p.meter_sold_liters));
    if (dipBeg === null || dipEnd === null || meters.some((m) => m === null)) {
      // A product with no dip and no sales is simply not in use: nothing to report.
      if (dipBeg !== null || dipEnd !== null || meters.some((m) => (m ?? 0) > 0)) skip("dip or meter not readable");
      continue;
    }
    if (dipBeg < 0 || dipEnd < 0) { skip("negative tank value"); continue; }
    const flags = parts.map((p) => p.flags ?? "").join("; ");
    if (flags.includes("negative_meter_delta")) { skip("meter went backwards"); continue; }
    if (hoses.some((h) => !h.borrow && h.pesos > HOSE_MISREAD_PESOS)) { skip("one hose over ₱20,000"); continue; }

    // A borrowed load is often also written as "delivered" on the receiver's sheet: count it once.
    let delivered = parts.reduce((s, p) => s + (n(p.delivered_liters) ?? 0), 0);
    if (inLiters > 0 && !near(delivered, inLiters)) delivered += inLiters;
    if (dipEnd > dipBeg && delivered === 0) { skip("tank rose with no delivery written"); continue; }

    const meter = meters.reduce((s: number, m) => s + (m ?? 0), 0);
    out.lines.push({
      date, shift, product, attendant: last.attendant, msg: last.telegram_message_id,
      dipBeg, dipEnd, delivered, meter, outMetered, outUnmetered,
      variance: meter + outUnmetered - (dipBeg - dipEnd + delivered),
      transfers: outs, doubtful: flags.includes("written_vs_meter_mismatch"),
    });
  }
  const order = (a: any, b: any) => rank(a.date, a.shift) - rank(b.date, b.shift);
  out.lines.sort(order);
  out.skipped.sort(order);
  return out;
}

export type Cycle = { product: string; variance: number; limit: number; breached: boolean };

/** Running difference per product. The cycle's liters = opening dip of the window + everything received in it. */
export function cycles(lines: ShiftLine[]): Cycle[] {
  return PRODUCT_ORDER.filter((p) => lines.some((l) => l.product === p)).map((product) => {
    const mine = lines.filter((l) => l.product === product);
    const variance = mine.reduce((s, l) => s + l.variance, 0);
    const liters = mine[0].dipBeg + mine.reduce((s, l) => s + l.delivered, 0);
    const limit = Math.min(ALERT_LITERS, liters * ALERT_PCT);
    return { product, variance, limit, breached: variance < 0 && -variance >= limit };
  });
}

/** The exact line format Mario cross-checks against the paper photo. */
export function shiftLineText(l: ShiftLine): string {
  const drop = l.dipBeg - l.dipEnd + l.delivered;
  const dip = `Dip ${L(l.dipBeg)} - ${L(l.dipEnd)}${l.delivered ? ` + ${L(l.delivered)} received` : ""} = ${L(drop)}`;
  let sold = `Sold ${L(l.meter)}`;
  if (l.outMetered) sold += ` - Borrow ${L(l.outMetered)} = ${L(l.meter - l.outMetered)}`;
  if (l.outUnmetered) sold += ` + Borrow ${L(l.outUnmetered)} (not metered)`;
  const tail = l.transfers.map((t) =>
    ` | 🔁 TRANSFER ${L(Number(t.liters))} L to ${t.to_station ?? "unknown destination"}${t.status === "pending" ? " (unconfirmed)" : ""}`).join("");
  return `${shortDate(l.date)} ${l.shift} · ${l.product} · ${l.attendant || "?"} | ${dip} | ${sold} | ${signed(l.variance)} | msg ${l.msg}${tail}`;
}

export function lossText(
  station: string, res: LossResult, cyc: Cycle[], windowLabel: string, shiftHours: string,
): string {
  const out = [`${station} · tank vs meter`, windowLabel];
  if (shiftHours) out.push(`Shift hours: ${shiftHours}`);
  if (!res.lines.length) return [...out, "", "No complete shift reports in this period."].join("\n");

  for (const c of cyc) {
    const mine = res.lines.filter((l) => l.product === c.product);
    out.push("", `${c.breached ? "⚠️" : "✅"} ${c.product}: running difference ${signed(c.variance)} L over ${mine.length} shifts (alert at -${L(c.limit)})`);
    const worst = mine.filter((l) => !l.transfers.length && l.variance <= -SHIFT_FLAG_LITERS)
      .sort((a, b) => a.variance - b.variance).slice(0, 3);
    if (worst.length) out.push("Largest drops, no transfer recorded:", ...worst.map(shiftLineText));
    const explained = mine.filter((l) => l.transfers.length);
    if (explained.length) out.push("Explained by transfer:", ...explained.map(shiftLineText));

    const gaps: string[] = [];
    for (let i = 1; i < mine.length; i++) {
      const a = mine[i - 1], b = mine[i], gap = b.dipBeg - a.dipEnd;
      if (rank(b.date, b.shift) - rank(a.date, a.shift) !== 1 || Math.abs(gap) <= HANDOVER_LITERS) continue;
      gaps.push(`${shortDate(a.date)} ${a.shift} closed ${L(a.dipEnd)} -> ${shortDate(b.date)} ${b.shift} opened ${L(b.dipBeg)} | ${signed(gap)} | msg ${a.msg}, ${b.msg}`);
    }
    if (gaps.length) out.push("Handover gaps over 15 L:", ...gaps);
  }

  const doubtful = [...new Set(res.lines.filter((l) => l.doubtful).map((l) => l.msg))];
  if (doubtful.length) out.push("", `Liters and pesos disagree on the sheet (possible misread digit): msg ${doubtful.join(", ")}`);
  if (res.skipped.length) {
    const byWhy = new Map<string, Set<string>>();
    for (const s of res.skipped) byWhy.set(s.why, (byWhy.get(s.why) ?? new Set()).add(`${s.msg} ${s.product}`));
    out.push("", "Not counted:", ...[...byWhy].map(([why, m]) => `${why}: msg ${[...m].join(", ")}`));
  }
  return [...out, "", "Leads to check on the paper sheet, not proof."].join("\n");
}

export type AlertState = { cycle_key: string; alerted_variance: number | string } | undefined;

/** Alert once per cycle when the limit is reached, then again only for each further 40 L. */
export function shouldAlert(c: Cycle, prev: AlertState, cycleKey: string): boolean {
  if (!c.breached) return false;
  return !prev || prev.cycle_key !== cycleKey || c.variance <= Number(prev.alerted_variance) - ALERT_LITERS;
}

export function alertText(station: string, since: string, list: Cycle[]): string {
  return [`⚠️ Unexplained product difference - ${station}`,
    ...list.map((c) => `${c.product}: tank is ${L(-c.variance)} L lower than the meters explain since ${shortDate(since)} (alert at ${L(c.limit)} L)`),
    `Send /loss ${station} for the shifts to check.`].join("\n");
}

/** "AM 5:00-13:00 · PM ..." from the station's shift_templates. */
export function shiftHoursText(t: { shift_label: string; scheduled_time_in: string; scheduled_time_out: string }[]): string {
  const hm = (s: string) => `${Number(s.slice(0, 2))}:${s.slice(3, 5)}`;
  return SHIFTS.map((s) => t.find((x) => x.shift_label === s)).filter(Boolean)
    .map((x) => `${x!.shift_label} ${hm(x!.scheduled_time_in)}-${hm(x!.scheduled_time_out)}`).join(" · ");
}

// --- /summary ---------------------------------------------------------------

export type CycleRow = {
  product: string; delivery_date: string;
  starting_stock: any; liters_delivered: any; total_liters_sold: any;
  expected_remaining_stock: any; latest_actual_stock: any; variance_liters: any;
};

const cycleIcon = (v: number | null, sold: number | null) =>
  v === null ? "❓" : Math.abs(v) >= SHIFT_FLAG_LITERS || (sold !== null && sold > 0 && Math.abs(v) / sold >= 0.02) ? "⚠️" : "✅";
const lit = (v: number | null) => (v === null ? "-" : commas(v) + " L");

export function cycleBlock(r: CycleRow): string {
  const sold = n(r.total_liters_sold), v = n(r.variance_liters);
  return [
    `${cycleIcon(v, sold)} ${r.product}`,
    `Delivered ${shortDate(r.delivery_date)}: ${lit(n(r.liters_delivered))}`,
    `Start: ${lit(n(r.starting_stock))}`,
    `Sold: ${sold === null ? "no sales entered yet" : lit(sold)}`,
    `Expected: ${lit(n(r.expected_remaining_stock))}`,
    `Actual dip: ${n(r.latest_actual_stock) === null ? "none yet" : lit(n(r.latest_actual_stock))}`,
    `Difference: ${v === null ? "-" : signed(v) + " L"}`,
  ].join("\n");
}

export function summaryText(station: string, rows: CycleRow[]): string {
  if (!rows.length) return `${station}: no delivery recorded yet`;
  return [`${station} since last delivery`, ...rows.map(cycleBlock)].join("\n\n");
}

export function summaryAllText(stations: string[], rows: Record<string, CycleRow[]>): string {
  return ["All stations since last delivery", ...stations.map((s) => {
    const mine = rows[s] ?? [];
    if (!mine.length) return `${s}: no delivery recorded yet`;
    return [s, ...mine.map((r) => {
      const v = n(r.variance_liters);
      return `${cycleIcon(v, n(r.total_liters_sold))} ${r.product}: expected ${lit(n(r.expected_remaining_stock))}, dip ${lit(n(r.latest_actual_stock))}, ${v === null ? "-" : signed(v)}`;
    })].join("\n");
  })].join("\n\n");
}

export function owedText(p: { station_codes: string[]; delivery_count: number; balance: any }): string {
  const label = `Owed to supplier (${p.station_codes.join("+")})`;
  return Number(p.delivery_count) === 0 ? `${label}: ₱0 (no deliveries recorded)` : `${label}: ${peso(Number(p.balance))}`;
}

// --- Borrow lines -----------------------------------------------------------

export type RawTransfer = { direction: string; other_station: string; product: string; liters: number; value_pesos: number; raw_text: string };

/** "GS 2" / "gs2" directly, otherwise the alias table. null = not recognised. */
export function resolveStation(name: string, aliases: Record<string, string>): string | null {
  const s = String(name ?? "").trim().toLowerCase();
  const code = s.match(/\bgs\s*-?\s*(\d)\b/);
  if (code) return "GS" + code[1];
  for (const w of [s, ...s.split(/[^a-z0-9ñ]+/)]) if (w && aliases[w]) return aliases[w];
  return null;
}

export function transferRows(raw: RawTransfer[], station: string | null, aliases: Record<string, string>) {
  return (raw ?? []).filter((t) => t.liters > 0 && PRODUCT_ORDER.includes(t.product)).map((t) => {
    const other = resolveStation(t.other_station, aliases);
    const incoming = t.direction === "in";
    return {
      from_station: incoming ? other : station,
      to_station: incoming ? station : other,
      product: t.product, liters: t.liters,
      value_pesos: t.value_pesos >= 0 ? t.value_pesos : null,
      raw_text: t.raw_text || t.other_station || null,
      status: "pending" as Status,
    };
  });
}

export function transferReplyLine(t: Transfer): string {
  const unknown = !t.from_station || !t.to_station;
  const value = n(t.value_pesos);
  return `🔁 Borrow ${commas(Number(t.liters))} L ${t.product} ${t.from_station ?? "?"} -> ${t.to_station ?? "?"}` +
    `${value !== null ? ` (${peso(value)})` : ""} - pending confirm` +
    `${unknown ? `\n⚠️ unknown destination: "${t.raw_text ?? "?"}"` : ""}`;
}
