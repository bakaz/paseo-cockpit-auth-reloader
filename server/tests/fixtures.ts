import type { TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export async function temporaryHome(t: TestContext) {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, "cockpit-reloader-"));
  t.after(async () => {
    if (dirname(root) === parent && basename(root).startsWith("cockpit-reloader-")) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  return root;
}
