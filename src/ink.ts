// The Remote UI's per-tank ink flags, matched to the status tanks; a failed or malformed read is
// reported as webUiError, never as an empty list of flags.
import { decodeRuiInk, type InkTank, type InkWarning } from "./decode.js";
import { ruiGet, type RuiOptions } from "./rui.js";

export async function readInkWarnings(
  host: string,
  ink: InkTank[],
  options: RuiOptions = { tries: 2, timeoutMs: 8000 },
): Promise<{ webUiWarnings: InkWarning[]; webUiError: string | null }> {
  try {
    const webUiWarnings = decodeRuiInk(await ruiGet(host, "prninfo_data.cgi", options), ink);
    if (!webUiWarnings.length) return { webUiWarnings, webUiError: "The Remote UI reply held no INKREST ink fields" };
    return { webUiWarnings, webUiError: null };
  } catch (e) {
    return { webUiWarnings: [], webUiError: e instanceof Error ? e.message : String(e) };
  }
}
