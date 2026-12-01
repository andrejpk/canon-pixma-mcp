// Decoding of Canon's BSCCe status string and Remote UI ink data.
import { ERROR_MESSAGES } from "./errors.js";

export type Fields = Record<string, string>;

export function parseFields(status: string): Fields {
  const out: Fields = {};
  for (const part of status.split(";")) {
    const i = part.indexOf(":");
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

/** "M,SET,/,LC,SET" -> { M: ["SET"], LC: ["SET"] } */
export function perTank(value: string | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!value) return out;
  for (const grp of value.split(",/,")) {
    const [k, ...rest] = grp.split(",");
    if (k) out[k] = rest;
  }
  return out;
}

const BST: Record<string, string> = {
  "00": "idle / ready",
  "01": "busy with another task",
  "02": "operating",
  "03": "error",
  "04": "check printer",
  "05": "cleaning in progress",
  "06": "test print in progress",
  "07": "ink maintenance in progress",
};

const COLOR_NAMES: Record<string, string> = {
  BK: "Black", PBK: "Photo Black", MBK: "Matte Black", C: "Cyan", M: "Magenta", Y: "Yellow",
  LC: "Photo Cyan", PC: "Photo Cyan", LM: "Photo Magenta", PM: "Photo Magenta", GY: "Gray",
  LGY: "Light Gray", R: "Red", CO: "Chroma Optimizer",
};

// MSI (machine setting info) letters, from Canon's cnijfilter util_msi.h
const MSI_KEYS: Record<string, string> = {
  A: "autoPowerOn", B: "autoPowerOffMinutes", C: "autoPowerOffBattery", D: "paperGap", E: "dryLevel",
  F: "pageSizeDetection", H: "plainPaperFeeder", J: "silentMode", K: "silentTime", L: "preventDoubleFeed",
};

export function decodeMsi(v: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of (v ?? "").split(",")) {
    if (!item) continue;
    const key = MSI_KEYS[item[0]] ?? `msi_${item[0]}`;
    out[key] = item.slice(1);
  }
  return out;
}

function explain(prefix: string, code: string | undefined): { code: string; message: string } | null {
  if (!code || code === "NO") return null;
  return { code, message: ERROR_MESSAGES[`${prefix}_${code}`] ?? ERROR_MESSAGES[`${prefix}_ETC`] ?? "Unknown code" };
}

export interface InkTank {
  slot: string;
  color: string;
  percentRemaining: number | null;
  installed: string;
  cartridge?: string;
  tcaFlag?: string;
  low: boolean;
}

export function decodeStatus(raw: string) {
  const f = parseFields(raw);
  const cir: Record<string, string> = {};
  for (const kv of (f.CIR ?? "").split(",")) {
    const [k, v] = kv.split("=");
    if (k && v !== undefined) cir[k] = v;
  }
  const ctk = perTank(f.CTK);
  const tni = perTank(f.TNI);
  const tca = perTank(f.TCA);
  const ink: InkTank[] = Object.keys(cir).map((slot) => {
    const pct = /^\d+$/.test(cir[slot]) ? Number(cir[slot]) : null;
    return {
      slot,
      color: COLOR_NAMES[slot] ?? slot,
      percentRemaining: pct,
      installed: ctk[slot]?.[0] ?? "unknown",
      cartridge: tni[slot]?.[0],
      tcaFlag: tca[slot]?.[0],
      low: pct !== null && pct <= 15,
    };
  });
  const doc = (f.DOC ?? "").split(",");
  const operatorCall = explain("DOC", doc[2]);
  const serviceCall = explain("DSC", f.DSC);
  const warning = explain("DWS", f.DWS);
  return {
    state: BST[f.BST] ?? `unknown (${f.BST})`,
    stateCode: f.BST,
    hasError: !!(operatorCall || serviceCall),
    operatorCall,
    serviceCall,
    warning,
    busy: f.DBS && f.DBS !== "NO" ? f.DBS : null,
    jobStatus: f.DJS && f.DJS !== "NO" ? f.DJS : null,
    ink,
    settings: decodeMsi(f.MSI),
    printHead: f.CHD,
    serialHint: f.MID,
    notes:
      "Ink % is Canon's dot-count estimate in 10% steps; the printer warns at <=15%. " +
      "tcaFlag (AC/DC) is an undocumented per-tank flag.",
  };
}

// Remote UI INKREST triples: [colorIndex, levelStep 0..11 (100%..0%, 11=unknown), warn 0..3]
export const RUI_LEVELS = [100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 0, null];
export const RUI_WARN = ["ok", "low", "out", "unknown"];

// The Remote UI's ink label for each colorIndex (fw 2.001 JS/impl.js `inkSYM`, labels from
// LANG/messID.js). Indexes 1, 8 and 9 have no English label on the PRO-100; they are named from the
// page's own colour classes (InkPbk, InkCMYK).
export const RUI_INK_SYMBOLS = [
  "BK", "PGBK", "C", "M", "Y", "GY", "Color", "Black", "CMYK", "PGBK",
  "PM", "PC", "R", "Y", "PBK", "CO", "MBK", "LGY",
];

// Status (BSCCe) slot names a Remote UI label can stand for, exact name first. The PRO-100's web page
// calls its CLI-42BK tank "BK" where the status string says "PBK", and "PC"/"PM" where it says "LC"/"LM".
// The PBK tank takes a flag only from colour code 0 ("BK"): no other code (PGBK, the page's own "PBK"
// label, ...) is ever matched to it, so another black's flag can never be reported as PBK's.
const RUI_TO_SLOTS: Record<string, string[]> = {
  BK: ["BK", "PBK"],
  PC: ["PC", "LC"],
  PM: ["PM", "LM"],
};
const PBK_COLOR_INDEX = 0;

export interface InkWarning {
  /** INKREST<n>: the position on the web page. */
  slotIndex: number;
  /** The web page's colour code for the tank. */
  colorIndex: number;
  /** The web page's label for it (BK, C, PM, ...), or null for an unknown code. */
  symbol: string | null;
  /** The printer's level step as %, or null when it cannot tell. */
  level: number | null;
  warning: string;
  /** The status slot (`ink[].slot`) this warning is for, or null when it does not match exactly one tank. */
  slot: string | null;
}

/** The Remote UI's per-tank warnings, each matched to its tank by colour (never by position). A warning
 * is matched only when its label names exactly one tank not already matched, and that tank's level
 * agrees with the warning's when both are known; otherwise `slot` is null. */
export function decodeRuiInk(xml: string, ink: InkTank[]): InkWarning[] {
  const raw = [...xml.matchAll(/<INKREST(\d+)>(\d+),(\d+),(\d+)<\/INKREST\d+>/g)].map((m) => ({
    slotIndex: Number(m[1]),
    colorIndex: Number(m[2]),
    level: RUI_LEVELS[Number(m[3])] ?? null,
    warning: RUI_WARN[Number(m[4])] ?? "unknown",
  }));
  const candidates = (symbol: string | null, colorIndex: number) => {
    if (symbol === null) return [];
    const names = (RUI_TO_SLOTS[symbol] ?? [symbol]).filter(
      (name) => name !== "PBK" || colorIndex === PBK_COLOR_INDEX,
    );
    for (const name of names) {
      const found = ink.filter((t) => t.slot === name);
      if (found.length) return found;
    }
    return [];
  };
  const symbols = raw.map((w) => RUI_INK_SYMBOLS[w.colorIndex] ?? null);
  // A tank two warnings could both claim is matched by neither.
  const claims = new Map<string, number>();
  symbols.forEach((symbol, i) => {
    for (const t of candidates(symbol, raw[i].colorIndex)) claims.set(t.slot, (claims.get(t.slot) ?? 0) + 1);
  });
  return raw.map((w, i) => {
    const found = candidates(symbols[i], w.colorIndex);
    const tank = found.length === 1 && claims.get(found[0].slot) === 1 ? found[0] : undefined;
    const agrees = !tank || tank.percentRemaining === null || w.level === null || tank.percentRemaining === w.level;
    return { ...w, symbol: symbols[i], slot: tank && agrees ? tank.slot : null };
  });
}
