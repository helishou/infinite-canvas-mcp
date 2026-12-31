import test from "node:test";
import assert from "node:assert/strict";
import {resolveDirectingRules,directingRulesSchema} from "./directing-rules.js";

test("formal rules override old runtime settings only and ignore mutable legacy values; historical authorship unknown",()=>{
 const view=resolveDirectingRules({pacing:"standard",segmentRange:{min:8,max:15}},{dialogueDensity:"sparse"},{pacing:"快",dialogueDensity:"dense",transitionMode:"hard"});
 assert.equal(view.pacing.average,3.5);assert.equal(view.settings.Dialogue,"sparse");
 assert.equal(view.settings.Transition,"auto");assert.deepEqual(view.sources,{pacing:"project",dialogueDensity:"episode",segmentMode:"default",segmentRange:"project",transitionMode:"default",transitionMs:"default"});
 assert.equal(view.historicalAuthoring,"unknown");assert.equal(view.formal,true);
 assert.equal(resolveDirectingRules().pacing.average,3.5);
 assert.equal(resolveDirectingRules(undefined,undefined,{pacing:"舒缓",dialogueDensity:"restrained"}).settings.Dialogue,"sparse");
 assert.equal(directingRulesSchema.safeParse({segmentRange:{min:8,max:23}}).success,false);
 assert.equal(directingRulesSchema.safeParse({pacing:"bogus"}).success,false);
});
