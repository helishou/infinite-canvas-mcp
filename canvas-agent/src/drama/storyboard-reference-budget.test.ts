import test from "node:test";
import assert from "node:assert/strict";
import { splitStoryboardReferenceBudget, type PlannedShot, type PlannedSegment } from "./chapter-storyboard.js";
const shot = (id:string, seconds:number, props:string[]): PlannedShot => ({
    id, scene_id:"scene", duration_frames:seconds*24, duration_seconds:seconds, characters:["hero"], propAssetIds:props,
    dialogue:{speaker:"hero",text:id},
} as PlannedShot);
const seg = (shots:PlannedShot[]):PlannedSegment => ({id:"clip",shot_ids:shots.map(s=>s.id),mode:"Ref2VA"});
test("budgeted split backtracks from short tail, keeps every shot, dialogue, frame and stable ids",()=>{
    const shots=[shot("s1",4,["1","2","3","4"]),shot("s2",2,["5","6"]),shot("s3",2,["7","8","9"])];
    const clone=structuredClone(shots);
    const groups=splitStoryboardReferenceBudget(shots,[seg(shots)],8,24,"ep");
    assert.deepEqual(groups.map(s=>s.shot_ids),[["s1"],["s2","s3"]]);
    assert.deepEqual(shots,clone);
    assert.deepEqual(splitStoryboardReferenceBudget(shots,[seg(shots)],8,24,"ep"),groups);
});
test("one shot over limit or a split with <4 second tail fails without changing shots",()=>{
    for(const shots of [[shot("s1",5,["1","2","3","4","5","6","7"])],
        [shot("s1",4,["1","2","3","4","5","6"]),shot("s2",2,["7"])]]){
        const original=structuredClone(shots);
        assert.throws(()=>splitStoryboardReferenceBudget(shots,[seg(shots)],8,24,"ep"),/STORYBOARD_REFERENCE_LIMIT/);
        assert.deepEqual(shots,original);
    }
});
