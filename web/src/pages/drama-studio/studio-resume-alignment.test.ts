import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
const read=(p:string)=>readFileSync(fileURLToPath(new URL(p,import.meta.url)),"utf8");
test("only the explicit production start/resume UI changes the global pause",()=>{
 const source=read("./index.tsx");
 assert.match(source,/const paused = pipelineState === "paused" \|\| pipeline\?\.pause\?\.paused === true/);
 assert.doesNotMatch(source,/resumeIfPaused|onAutoResume|drama-studio:paused:/);
 assert.equal([...source.matchAll(/resumeDramaPipeline\(/g)].length,1);
 assert.match(source,/action === "暂停" \? await pauseDramaPipeline\(dramaId\) : await resumeDramaPipeline/);
 for(const path of ["./studio-cast-panel.tsx","./studio-detail-panel.tsx","./studio-assets-tab.tsx"]) assert.doesNotMatch(read(path),/onAutoResume|resumeDramaPipeline\(/);
 for(const operation of ["generateDramaPipelineSegments", "rewriteDramaEpisodeScript", "retryDramaPipelineJob", "releaseDramaPipelineMedia", "runVideoConcatTask"]) assert.ok(source.includes(operation));
});
test("backend wake and exact generation authorization are distinct",()=>{
 const p=read("../../../../backend/src/drama/pipeline.ts");
 const request=p.match(/requestDramaWork\(dramaId: string\): void \{[\s\S]*?\n    \}/)?.[0]||"";
 assert.doesNotMatch(request,/isPaused|paused.*resume/);
 assert.match(request,/this\.wake\(dramaId\)/);
 assert.match(p,/manualPauseRevision !== live.revision/);
 assert.match(p,/pipelineState: pipeline\?\.status \?\? "draft"/);
});
