import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveAchengEngine, runAchengPythonAsync } from "./acheng.js";

// The standard CI installs the pinned oracle via acheng:vendor before tests.
// The independent candidate is the exact validator bundle that ships with dist.
test("bundled production source diagnostics match the existing pinned runtime", async () => {
    const script = fileURLToPath(new URL("../../../scripts/acheng/native-validator-parity.py", import.meta.url));
    const source = await runAchengPythonAsync(["-B", "-X", "utf8", script, resolveAchengEngine().path], {
        encoding: "utf8", windowsHide: true, timeout: 120_000,
    });
    assert.match(source, /Native\/oracle diagnostic parity: (\d+)\/\1 requests/);
});
