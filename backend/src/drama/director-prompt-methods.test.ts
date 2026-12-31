import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DIRECTOR_PROMPT_MODULES, loadDirectorPromptMethods } from "./director-prompt-methods.js";

test("only bundled decision guides are read; missing guide is reported without fabricated content", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(),"director-methods-"));
    try {
        const root = path.join(workspace,".agents","runtime","acheng-director");
        const shots = path.join(root,DIRECTOR_PROMPT_MODULES.shots);
        fs.mkdirSync(path.dirname(shots), {recursive:true});
        fs.writeFileSync(shots,"actual photography guide");
        const effects = path.join(root,DIRECTOR_PROMPT_MODULES.effects);
        const outside = path.join(workspace,"other.txt");
        fs.writeFileSync(outside,"must not read");
        fs.symlinkSync(outside,effects);
        const result = loadDirectorPromptMethods(workspace);
        assert.deepEqual(result.modules,{shots:"actual photography guide"});
        assert.ok(result.missing.includes("effects"));
        assert.ok(result.missing.includes("continuity"));
    } finally { fs.rmSync(workspace,{recursive:true,force:true}); }
});
