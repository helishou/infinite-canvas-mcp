import assert from "node:assert/strict";
import test from "node:test";
import { authorFps, authorDurationSeconds, authorDurationFrames } from "./author-timing.js";
import {projectWriterDialogue} from "./writer-dialogue.js";
test("rational authored frame time and milliseconds never mix units",()=>{
    for(const [num,den] of [[24,1],[25,1],[30,1],[24000,1001]]){
        const source={fps_num:num,fps_den:den};
        assert.equal(authorFps(source),num/den);
        assert.equal(authorDurationSeconds({duration_frames:96},source),96*den/num);
        assert.equal(authorDurationSeconds({durationMs:4000},source),4);
        assert.equal(authorDurationSeconds({duration_frames:96,durationMs:4000},source),96*den/num);
        assert.equal(authorDurationFrames({durationMs:4000},source),4*num/den);
        assert.equal(authorDurationSeconds({duration_frames:0,durationMs:4000},source),4);
    }
});
test("folder canonical seconds survive rational frame projection; invalid duration is not fabricated",()=>{
    const source={fps_num:24000,fps_den:1001,durationAuthority:"seconds"};
    const input={duration:4.123,duration_seconds:4.123,duration_frames:99,durationMs:4123};
    assert.equal(authorDurationSeconds(input,source),4.123);
    assert.deepEqual(input,{duration:4.123,duration_seconds:4.123,duration_frames:99,durationMs:4123});
    assert.equal(authorDurationSeconds({duration_frames:-1,durationMs:NaN},source),0);
    assert.equal(authorDurationSeconds({duration_frames:96},source),96*1001/24000);
});
test("writer timing uses mixed historical units with exact relative frame anchors",()=>{
    const source={fps_num:24000,fps_den:1001,utterances:[{text:"句",start:{shotId:"B",localFrame:24},end:{shotId:"B",localFrame:48}}]};
    const [a,b]=projectWriterDialogue(source,[{id:"A",durationMs:4000},{id:"B",duration_frames:72}],authorFps(source));
    assert.equal(a.endSec,4);assert.equal(b.startSec,4);
    assert.ok(Math.abs((b.dialogues[0].startSec??0)-5.001)<1e-9);
    assert.ok(Math.abs((b.dialogues[0].endSec??0)-6.002)<1e-9);
});
