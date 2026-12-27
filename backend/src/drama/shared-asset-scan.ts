import {createHash} from "node:crypto";

type Chapter = {id:string; title?:string; body:string; chapterIndex?:number};
export type SharedAssetScanBatch = {id:string; title:string; text:string; chapterId:string; index:number};
/** Bound source context without dropping a single code point or crossing chapter ownership.
 * Each batch's stable identity changes only if its text or chapter changes. */
export function sharedAssetScanBatches(chapters:Chapter[], maxChars=12_000):SharedAssetScanBatch[] {
    if(!Number.isSafeInteger(maxChars)||maxChars<1) throw new Error("invalid scan batch length");
    const result:SharedAssetScanBatch[]=[];
    const seen=new Set<string>();
    for(const chapter of chapters){
        if(!chapter.id || seen.has(chapter.id)||typeof chapter.body!=="string")
            throw new Error("ASSET_COVERAGE_INCOMPLETE: 原文章节身份不唯一或正文缺失");
        seen.add(chapter.id);
        const chars=Array.from(chapter.body);
        for(let start=0,index=0;start<chars.length;index++){
            let end=Math.min(chars.length,start+maxChars);
            // Prefer a paragraph/line boundary, without losing any character.
            if(end<chars.length){
                const min=start+Math.floor(maxChars*0.65);
                for(let i=end-1;i>=min;i--)if(chars[i]==="\n"||chars[i]==="。"){end=i+1;break;}
            }
            const text=chars.slice(start,end).join("");
            const id=createHash("sha256").update(JSON.stringify([chapter.id,index,text])).digest("hex");
            result.push({id,title:chapter.title||chapter.id,chapterId:chapter.id,text,index});
            start=end;
        }
    }
    return result;
}
