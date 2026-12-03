// Temp folders for tests, removed when the test file ends. Import it at the top of a test file: the `after` hook
// is registered while the module loads, so it runs once for the whole file (each file is its own process).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const made: string[] = [];

after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** A new empty folder under the OS temp folder, named `<prefix>XXXXXX`, deleted after the file's last test. */
export function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}
