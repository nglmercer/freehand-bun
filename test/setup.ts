import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.FREEHAND_SESSION) {
  process.env.FREEHAND_SESSION = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-bun-test-session-"));
}
