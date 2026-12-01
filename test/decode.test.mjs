// Offline unit tests (no printer needed): node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeRuiInk, decodeStatus } from "../dist/decode.js";

// Captured from a real PRO-100 (fw 2.001)
const SAMPLE =
  "BST:00;PID:00,00,00;CHD:LS;LVR:GAL,AT;MID:000000;CTK:M,SET,/,LC,SET,/,Y,SET,/,PBK,SET,/,GY,SET,/,LM,SET,/,LGY,SET,/,C,SET;" +
  "CIR:M=080,LC=100,Y=100,PBK=100,GY=020,LM=080,LGY=020,C=020;DJS:NO;DBS:NO;DWS:NO;DOC:4,00,NO;DSC:NO;" +
  "MSI:AOFF,B240,DAT,E3,FOFF,HASF,JOFF,K21000700;TCA:M,AC,/,LC,DC,/,Y,AC,/,PBK,AC,/,GY,AC,/,LM,DC,/,LGY,AC,/,C,DC;" +
  "TNI:M,CLI-42M,/,LC,CLI-42PC,/,Y,CLI-42Y,/,PBK,CLI-42BK,/,GY,CLI-42GY,/,LM,CLI-42PM,/,LGY,CLI-42LGY,/,C,CLI-42C;";

test("decodes idle PRO-100 status", () => {
  const s = decodeStatus(SAMPLE);
  assert.equal(s.state, "idle / ready");
  assert.equal(s.hasError, false);
  assert.equal(s.ink.length, 8);
  const cyan = s.ink.find((t) => t.slot === "C");
  assert.deepEqual([cyan.percentRemaining, cyan.cartridge, cyan.installed], [20, "CLI-42C", "SET"]);
  assert.equal(s.settings.dryLevel, "3");
  assert.equal(s.settings.autoPowerOffMinutes, "240");
});

test("explains operator and service calls", () => {
  const s = decodeStatus(SAMPLE.replace("DOC:4,00,NO", "DOC:4,00,1688").replace("DSC:NO", "DSC:5B01"));
  assert.equal(s.hasError, true);
  assert.equal(s.operatorCall.code, "1688");
  assert.match(s.operatorCall.message, /ink has run out/i);
  assert.match(s.serviceCall.message, /absorber/i);
});

// The same printer's Remote UI ink reply (prninfo_data.cgi), captured live: [colorIndex, levelStep, warn].
const RUI_INK =
  "<PAGE_PRNINFO><INKREST0>3,2,0</INKREST0><INKREST1>11,0,0</INKREST1><INKREST2>4,0,0</INKREST2>" +
  "<INKREST3>0,2,0</INKREST3><INKREST4>5,8,0</INKREST4><INKREST5>10,2,0</INKREST5>" +
  "<INKREST6>17,8,0</INKREST6><INKREST7>2,8,0</INKREST7></PAGE_PRNINFO>";
const LIVE = SAMPLE.replace("PBK=100", "PBK=080");

test("matches each web UI ink flag to its tank by colour, not by position", () => {
  const ink = decodeStatus(LIVE).ink;
  const warnings = decodeRuiInk(RUI_INK, ink);
  assert.deepEqual(
    warnings.map((w) => [w.symbol, w.slot, w.level]),
    [["M", "M", 80], ["PC", "LC", 100], ["Y", "Y", 100], ["BK", "PBK", 80], ["GY", "GY", 20], ["PM", "LM", 80], ["LGY", "LGY", 20], ["C", "C", 20]],
  );
  // Reordered on the page, the flags still land on the right tanks: Gray, Light Gray and Cyan share 20%.
  const shuffled = "<INKREST0>2,9,2</INKREST0><INKREST1>17,8,0</INKREST1><INKREST2>5,9,1</INKREST2><INKREST3>0,10,2</INKREST3>";
  const low = decodeStatus(LIVE.replace("GY=020", "GY=010").replace("C=020", "C=010").replace("PBK=080", "PBK=000")).ink;
  assert.deepEqual(
    decodeRuiInk(shuffled, low).map((w) => [w.slot, w.warning]),
    [["C", "out"], ["LGY", "ok"], ["GY", "low"], ["PBK", "out"]],
  );
});

test("leaves a flag unmatched when it cannot be tied to exactly one tank", () => {
  const ink = decodeStatus(LIVE).ink;
  // An unknown colour code, a level that disagrees with the status, and two flags for one tank.
  const xml = "<INKREST0>99,2,1</INKREST0><INKREST1>4,5,1</INKREST1><INKREST2>2,8,0</INKREST2><INKREST3>2,8,2</INKREST3>";
  assert.deepEqual(
    decodeRuiInk(xml, ink).map((w) => [w.symbol, w.slot]),
    [[null, null], ["Y", null], ["C", null], ["C", null]],
  );
});

test("the PBK tank takes a flag only from colour code 0 (BK): never PGBK or the page's own PBK label", () => {
  const ink = decodeStatus(LIVE).ink; // PBK (CLI-42BK) at 80%
  // PGBK (codes 1 and 9) out, and code 14 ("PBK") low, while the BK flag (code 0) says ok.
  const xml = "<INKREST0>1,2,2</INKREST0><INKREST1>9,2,2</INKREST1><INKREST2>14,2,1</INKREST2><INKREST3>0,2,0</INKREST3>";
  assert.deepEqual(
    decodeRuiInk(xml, ink).map((w) => [w.symbol, w.slot, w.warning]),
    [["PGBK", null, "out"], ["PGBK", null, "out"], ["PBK", null, "low"], ["BK", "PBK", "ok"]],
  );
  // Without a BK flag, PBK gets none at all: a PGBK out flag never becomes PBK's.
  assert.deepEqual(decodeRuiInk("<INKREST0>1,2,2</INKREST0>", ink).map((w) => w.slot), [null]);
});
