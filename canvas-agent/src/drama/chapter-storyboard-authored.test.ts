import assert from "node:assert/strict";
import test from "node:test";
import { planStoryboardWriteOps, type ChapterBeat } from "./chapter-storyboard.js";

function plan(beats: ChapterBeat[], extra: Partial<Parameters<typeof planStoryboardWriteOps>[0]> = {}) {
    return planStoryboardWriteOps({ chapterId: "episode", timingPolicy: "authored", fps: 24, clipSeconds: 15, sceneId: "sc1",
        scene: { environmentId: "room", sceneKey: "sc1", beats }, ...extra });
}
const shot = (title: string, seconds: number) => ({ title, seconds, visual: title });
test("direct storyboard preserves all authored shots, frames, prose, camera and spoken/OS windows", () => {
    const camera = { description: "Fixed two shot", framing: "MS" as const, editorial_reason: "Observe the reply", lens_mm: 50, sensor_basis: "full-frame", shutter_angle: 180 };
    const result = plan([
        {...shot("静物", 3), audio:"雨声", visual:"  空镜。　"},
        {...shot("动作", 4), action:"放下茶杯。", characterIds:["A"], propIds:["cup"]},
        {...shot("双人对话", 5), cameraDetails:camera, characterIds:["A","B"], dialogues:[
            {speaker:"甲",text:"你好。",localStartFrame:0,localEndFrame:60},
            {speaker:"乙",text:"再见。",voiceover:true,delivery:"远处",localStartFrame:60,localEndFrame:120}
        ]},
        {...shot("画外音",3), offscreenCharacterIds:["C"],speaker:"丙",dialogue:"回家。"}
    ]);
    const op=result.ops[0];
    assert.deepEqual(op.shots.map(s=>s.duration_frames),[72,96,120,72]);
    assert.equal(op.segments.length,1);
    assert.equal(op.segments[0].duration,15);
    assert.equal(op.shots[0].visual,"  空镜。　");
    assert.deepEqual(op.shots[0].characters,[]);
    assert.deepEqual(op.shots[0].utterance_refs,[]);
    assert.equal(op.shots[0].audio,"雨声");
    assert.deepEqual(op.shots[2].camera,camera);
    assert.deepEqual(op.shots[2].dialogues,[{speaker:"甲",text:"你好。"},{speaker:"乙",text:"再见。"}]);
    assert.deepEqual(op.utterances?.map(line=>[line.text,line.start.localFrame,line.end.localFrame,line.voiceover]),[
        ["你好。",0,60,false],["再见。",60,120,true],["回家。",0,72,false],
    ]);
    assert.deepEqual(op.shots[3].offscreen_character_ids,["C"]);
    assert.deepEqual(op.segments.flatMap(s=>s.shot_ids),op.shots.map(s=>s.id));
});
test("direct storyboard finds a legal contiguous partition without changing time or content", () => {
    const result=plan([shot("a",4),shot("b",11),shot("c",3)]);
    assert.deepEqual(result.ops[0].segments.map(s=>s.duration),[4,14]);
    assert.deepEqual(result.ops[0].shots.map(s=>s.duration_frames),[96,264,72]);
    assert.throws(()=>plan([shot("a",23)]),/CLIP_DURATION_OUT_OF_RANGE/);
    assert.throws(()=>plan([shot("a",2)]),/4–15|4-15|CLIP_DURATION_OUT_OF_RANGE/);
    assert.throws(()=>plan([shot("a",7),shot("b",5)],{clipCount:3}),/STORYBOARD_WRITE_CLIP_IDS_MISMATCH/);
});
test("direct authoring rejects malformed shots and mis-timed dialogue rather than discard or auto-rewrite",()=>{
    assert.throws(()=>plan([shot("a",4),{title:"b",seconds:5}]),/AUTHORED_STORYBOARD_INVALID/);
    assert.throws(()=>plan([{...shot("a",5),speaker:"甲",dialogue:"很长的台词。".repeat(100)}]),/AUTHORED_DIALOGUE_TOO_LONG/);
    assert.throws(()=>plan([{...shot("a",5),dialogues:[
        {speaker:"甲",text:"甲。",localStartFrame:0,localEndFrame:80},
        {speaker:"乙",text:"乙。",localStartFrame:60,localEndFrame:120},
    ]}]),/AUTHORED_DIALOGUE_WINDOW/);
    assert.throws(()=>plan([{...shot("a",5),characterIds:["A"],offscreenCharacterIds:["A"]}]),/AUTHORED_STORYBOARD_INVALID/);
});
