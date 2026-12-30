import { fileURLToPath } from "node:url";
import { join } from "node:path";

/** True when this module is the Node process entrypoint (works on macOS CI paths). */
export function isCliEntry(metaUrl) {
  if (!process.argv[1]) return false;
  return fileURLToPath(metaUrl) === join(process.argv[1]);
}