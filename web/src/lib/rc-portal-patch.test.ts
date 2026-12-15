import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

test("rc-component Portal only rechecks its container when getContainer changes", () => {
    // Inspect the copies Ant actually loads, even when pnpm isolates transitives.
    const antd = createRequire(createRequire(import.meta.url).resolve("antd/package.json"));
    for (const consumer of ["@rc-component/dialog", "@rc-component/drawer"]) {
        const fromConsumer = createRequire(antd.resolve(consumer + "/package.json"));
        const root = dirname(fromConsumer.resolve("@rc-component/portal/package.json"));
        for (const format of ["es", "lib"]) {
            const source = readFileSync(join(root, format, "Portal.js"), "utf8");
            const effect = source.slice(source.indexOf("const [innerContainer, setInnerContainer]"), source.indexOf("const [defaultContainer"));
            assert.match(effect, /setInnerContainer[\s\S]*?\}, \[getContainer\]\);\s*$/, consumer + " " + format + " portal container effect would fire on every render");
        }
    }
});
