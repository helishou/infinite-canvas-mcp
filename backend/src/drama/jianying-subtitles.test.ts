import assert from "node:assert/strict";
import test from "node:test";
import { resolveProductionSubtitles } from "@basketikun/canvas-agent/drama/production-subtitles";
import { planJianyingSubtitles, subtitleIssueCsv, type SubtitleCalibration } from "./jianying-subtitles.js";
import { planJianyingDraftPreview, type JianyingPreflightSegmentInput } from "./jianying-preflight.js";
import { makeJianyingExportPlan } from "./jianying-export.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const ref=(id:string,textEnd:number,localStartFrame=12,localEndFrame=36,textStart=0)=>({
    utteranceId:id,textStart,textEnd,localStartFrame,localEndFrame,role:"speaker",
});
const source=(shots:unknown[],utterances:unknown[]=[]):any=>({
    version:2,prompt_assembly:{version:2},fps_num:24,fps_den:1,
    ledger:{contract_version:2,timelines:[{id:"main",start_frame:240}]},
    shots,utterances,subject_registry:[],
});
const shot=(id:string,order:number,refs:unknown[],dialogues?:unknown[])=>({
    id,timeline_id:"main",story_order:order,duration_frames:120,utterance_refs:refs,
    ...(dialogues===undefined?{}:{dialogues}),
});
const dialogue=(speaker:string,text:string)=>({speaker,text});
const line=(id:string,text:string,speakerName="甲")=>({id,text,speakerName});
const seg=(id:string,shotIds:string[],sha256="a".repeat(64))=>({
    id,shotIds,resultStorageKey:"video:"+id,media:{storageKey:"video:"+id,sha256},
});
const item=(durationMs:number,included=true)=>({included,durationMs,durationEstimated:false});

test("F19 synthetic 20+16 historical lines over 28 clips; deterministic Shot ref identities recover every Unicode line without mutating source",()=>{
    for(const lineCount of [20,16]) {
        let num=0;
        const shots=Array.from({length:14},(_,i)=>{
            const id="S_"+i;
            const n=i<lineCount-14?2:1;
            const lines=Array.from({length:n},(_,j)=>dialogue(j?"乙":"甲","对白"+(++num)+"🎬。"));
            return shot(id,i,lines.map((d,j)=>ref(`UTT:${id}:${j+1}`,Array.from(d.text).length,12+j*36,36+j*36)),lines);
        });
        const src=source(shots),original=structuredClone(src);
        const out=planJianyingSubtitles(src,shots.map((s,i)=>seg("C"+i,[s.id])),shots.map(()=>item(5125)));
        assert.equal(out.report.sourceLines,lineCount);
        assert.equal(out.report.matchedLines,lineCount);
        assert.equal(out.report.timedLines,lineCount);
        assert.equal(out.report.unresolvedLines,0);
        assert.equal(out.captions.length,lineCount);
        assert.equal(out.captions.at(-1)?.text,"对白"+num+"🎬。");
        assert.equal(out.captions.at(-1)?.startUs,13*5_125_000+500_000);
        assert.deepEqual(src,original);
    }
});

test("equal line counts and equal lengths are never sufficient; unknown ref id needs exact explicit text and speaker",()=>{
    const src=source([shot("S1",0,[ref("opaque-1",2),ref("opaque-2",2,40,50)],[
        dialogue("甲","甲一"),dialogue("乙","乙二"),
    ])]);
    const r=planJianyingSubtitles(src,[seg("C1",["S1"])],[item(5000)]);
    assert.equal(r.report.sourceLines,2);
    assert.equal(r.captions.length,0);
    assert.equal(r.report.unresolvedLines,2);
    assert.ok(r.warnings.some(w=>w.includes("2 条对白")));
    assert.match(subtitleIssueCsv(r.report),/甲一/);
    const exact=source([shot("S1",0,[{...ref("opaque-1",2),speaker:"甲",text:"甲一"}],[dialogue("甲","甲一")])]);
    assert.equal(planJianyingSubtitles(exact,[seg("C1",["S1"])],[item(5000)]).report.timedLines,1);
});

test("current Shot text outranks old formal text; changed speaker or text cannot reuse historic timing or silently resurrect old speech",()=>{
    const refs=[ref("U",2)];
    const old=[line("U","旧话","甲")];
    const current=source([shot("S",0,refs,[dialogue("甲","新话")])],old);
    assert.equal(resolveProductionSubtitles(current).tracks.length,0);
    assert.equal(resolveProductionSubtitles(current).lines[0].text,"新话");
    const changedSpeaker=source([shot("S",0,refs,[dialogue("乙","旧话")])],old);
    assert.equal(resolveProductionSubtitles(changedSpeaker).tracks.length,0);
    const cleared=source([shot("S",0,refs,[])],old);
    assert.equal(resolveProductionSubtitles(cleared).lines.length,0);
    const matched=source([shot("S",0,refs,[dialogue("甲","旧话")])],old);
    assert.deepEqual(resolveProductionSubtitles(matched).tracks[0].cues.map(c=>c.text),["旧话"]);
});

test("cross-Shot utterance retains exact source slices; absent portion is reported even if other slice exports",()=>{
    const u=line("U","你好世界");
    const src=source([
        shot("A",0,[ref("U",2,96,120,0)]),
        shot("B",1,[{...ref("U",4,0,24,2),role:"reaction"}]),
        shot("C",2,[ref("Z",2)],[]),
    ],[u]);
    const two=planJianyingSubtitles(src,[seg("C1",["A","B"]),seg("C2",["C"])],[item(10_000),item(5_000)]);
    assert.equal(two.report.sourceLines,1);
    assert.equal(two.report.crossShotLines,1);
    assert.deepEqual(two.captions.map(c=>[c.startUs,c.text,c.durationUs]),[[4e6,"你好",1e6],[5e6,"世界",1e6]]);
    const cropped=planJianyingSubtitles(src,[seg("C1",["A","B"]),seg("C2",["C"])],[item(5_500),item(5_000)]);
    assert.equal(cropped.report.unresolvedLines,1);assert.equal(cropped.report.lines[0].status,"partial");
    assert.equal(cropped.captions.at(-1)?.durationUs,500000);
    assert.deepEqual(cropped.byClip["C1"].map(c=>c.startUs),[4e6,5e6]);
});

test("actual measured Clip durations establish downstream offsets; skipped clips close gaps and unresolved clipped lines are preserved in report",()=>{
    const src=source([
        shot("A",0,[ref("UTT:A:1",2,96,120)],[dialogue("甲","甲一")]),
        shot("B",1,[ref("UTT:B:1",2)],[dialogue("甲","乙二")]),
        shot("C",2,[ref("UTT:C:1",2)],[dialogue("甲","丙三")]),
    ]);
    const out=planJianyingSubtitles(src,[seg("C1",["A"]),seg("C2",["B"]),seg("C3",["C"])],[item(4000),item(5000,false),item(5555)]);
    assert.equal(out.report.unresolvedLines,1);assert.equal(out.report.excludedLines,1);assert.equal(out.report.timedLines,1);
    assert.deepEqual(out.captions,[{text:"丙三",startUs:4_500_000,durationUs:1_000_000}]);
    assert.deepEqual(out.byClip["C3"],[{text:"丙三",startUs:500000,durationUs:1000000}]);
});

test("orphan ref with invalid window, duplicate ownership, or partial text cannot be attached to canonical dialogue",()=>{
    const src=source([
        shot("A",0,[ref("UTT:A:1",2,120,130)],[dialogue("甲","甲一")]),
        shot("B",1,[ref("UTT:B:1",2)],[dialogue("甲","乙二")]),
        shot("C",2,[ref("UTT:B:1",2),ref("UTT:C:1",1)],[dialogue("甲","丙三")]),
    ]);
    const out=planJianyingSubtitles(src,[seg("X",["A","B","C"])],[item(15000)]);
    assert.equal(out.report.sourceLines,3);assert.equal(out.report.unresolvedLines,3);assert.deepEqual(out.captions,[]);
});

test("byte-pinned, exact authored calibration cue may move only its own subtitle; changed bytes and unproven old cache rejected",()=>{
    const src=source([shot("A",0,[ref("UTT:A:1",2)],[dialogue("甲","甲一")]),shot("B",1,[ref("UTT:B:1",2)],[dialogue("甲","乙二")])]);
    const segments=[seg("C1",["A"]),seg("C2",["B"])],items=[item(5500),item(6000)];
    const calibration:SubtitleCalibration={version:1,sourceHash:"source",timeBasis:"authored_timeline_clip_local",
        selection:segments.map((s,i)=>({targetId:s.id,storageKey:s.resultStorageKey,sha256:s.media.sha256,durationMs:items[i].durationMs})),
        tracks:[{timelineId:"main",cues:[{text:"乙二",shotId:"B",utteranceId:"UTT:B:1",storageKey:"video:C2",calibrated:true,startSeconds:16.1,endSeconds:17.1},
            {text:"发明的对白",shotId:"A",utteranceId:"UTT:A:1",calibrated:true,storageKey:"video:C1",startSeconds:10,endSeconds:11}]}]};
    const valid=planJianyingSubtitles(src,segments,items,{sourceHash:"source",calibration});
    assert.equal(valid.report.calibration,"applied");assert.equal(valid.report.calibratedCues,1);
    assert.deepEqual(valid.captions.map(c=>[c.text,c.startUs]),[["甲一",500000],["乙二",6600000]]);
    const unproven=planJianyingSubtitles(src,segments,items,{sourceHash:"source",calibration:{...calibration,selection:undefined}});
    assert.equal(unproven.report.calibration,"rejected");
    const changed=planJianyingSubtitles(src,[seg("C1",["A"]),seg("C2",["B"],"b".repeat(64))],items,{sourceHash:"source",calibration});
    assert.equal(changed.report.calibration,"rejected");
    assert.equal(changed.captions[1].startUs,6000000);
});

test("preflight and actual export share exact cue report, real-time offset, SRT and editable draft; captions disabled omits output",t=>{
    const dir=mkdtempSync(join(tmpdir(),"f19-export-"));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const filePath=join(dir,"clip.mp4");writeFileSync(filePath,"test");
    const src=source([
        shot("A",0,[ref("UTT:A:1",2)],[dialogue("甲","你好")]),
        shot("B",1,[ref("ambiguous",2)],[dialogue("乙","别走")]),
        shot("C",2,[ref("UTT:C:1",2)],[dialogue("甲","再见")]),
    ]);
    const segments:JianyingPreflightSegmentInput[]=src.shots.map((s:any,i:number)=>({id:"C"+i,title:"段"+i,shotIds:[s.id],estimatedDurationMs:5000,resultStorageKey:"video:"+i,
        stale:false,media:{storageKey:"video:"+i,filePath,bytes:4,durationMs:5500,mimeType:"video/mp4",sha256:"a".repeat(64)},
        readable:true}));
    const preview=planJianyingDraftPreview({episodeId:"ep",sourceHash:"source",productionRevision:1,captions:true,segments,source:src});
    const plan=makeJianyingExportPlan({preview,segments,source:src,sourceHash:"source",title:"fixture",captions:true});
    assert.equal(preview.captionCount,2);assert.equal(plan.captionCount,2);
    assert.deepEqual(preview.subtitleReport,plan.subtitleReport);
    assert.equal(plan.subtitleReport?.sourceLines,3);assert.equal(plan.subtitleReport?.unresolvedLines,1);
    assert.match(plan.subtitleFiles["subtitles/待核对台词.csv"],/别走/);
    assert.equal(plan.draft.files["台词字幕.srt"],plan.subtitleFiles["subtitles/main.srt"]);
    assert.match(plan.draft.srt,/00:00:11,500 --> 00:00:12,500\n再见/);
    assert.equal(JSON.parse(plan.draft.files["draft_content.json"]).materials.texts.length,2);
    const disabled=makeJianyingExportPlan({preview,segments,source:src,sourceHash:"source",title:"fixture",captions:false});
    assert.equal(disabled.captionCount,0);assert.deepEqual(disabled.subtitleFiles,{});
});

test("final subtitles use exact selected sequence durations and reject reordered or unbound manifests",async()=>{
    const {selectedFinalSubtitleSrt}=await import("./jianying-subtitles.js");
    const src=source([
        shot("A",0,[ref("UTT:A:1",2)],[dialogue("甲","甲一")]),
        shot("B",1,[ref("UTT:B:1",2)],[dialogue("甲","乙二")]),
    ]);
    src.segments=[{id:"C1",shot_ids:["A"]},{id:"C2",shot_ids:["B"]}];
    const clips=[{targetId:"C1",storageKey:"video:1",duration:5.555},{targetId:"C2",storageKey:"video:2",duration:5.125}];
    const srt=selectedFinalSubtitleSrt(src,clips);
    assert.match(srt,/00:00:00,500 --> 00:00:01,500\n甲一/);
    assert.match(srt,/00:00:06,055 --> 00:00:07,055\n乙二/);
    assert.equal(selectedFinalSubtitleSrt(src,[clips[1],clips[0]]),"");
    assert.equal(selectedFinalSubtitleSrt(src,[clips[0]]),"");
});
