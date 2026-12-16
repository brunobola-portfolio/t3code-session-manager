/** Clean-up shared by the live tests. */
import { rm } from "node:fs/promises";

/**
 * Remove the project folder T3 Code had open: on Windows it may hold it a few seconds after the run (EPERM, EBUSY).
 * Node's own retries for those errors, about 18 s at most; only clean-up waits, never an assertion. The async `rm` on
 * purpose: `rmSync` of Node 24.11 does not wait between its tries and gives up after a millisecond.
 */
export async function removeHeldFolder(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 });
}
