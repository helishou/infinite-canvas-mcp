import {z} from "zod";

/** Explicit authoring policy; absence is historical unknown, not defaults. */
export const directingRulesSchema=z.object({
    pacing:z.enum(["rapid","fast","standard","relaxed","slow"]).optional(),
    dialogueDensity:z.enum(["dense","standard","sparse","custom"]).optional(),
    episodeSeconds:z.number().int().min(30).max(1200).optional(),
    segmentMode:z.enum(["auto","fixed","range"]).optional(),
    segmentRange:z.object({min:z.number().finite().min(4).max(15),max:z.number().finite().min(4).max(15)}).strict().refine(r=>r.min<=r.max,"Segment range minimum must be <= maximum").optional(),
    transitionMode:z.enum(["smart","hard","fade","flash"]).optional(),
    transitionMs:z.number().int().min(150).max(1500).optional(),
    performanceIntensity:z.number().int().min(1).max(10).optional(),
    cameraDynamics:z.number().int().min(1).max(10).optional(),
    directorNotes:z.string().trim().max(4000).optional(),
}).strict();
export type DirectingRules=z.infer<typeof directingRulesSchema>;

import {Normalized,pacingRuleFor,dialogueRuleFor,customDialogueRule, type StoryboardSettings} from "./pacing.js";

/** Defaults for a *new evaluation*, never evidence of historical authoring. */
export const defaultDirectingRules = {pacing:"standard",dialogueDensity:"standard",segmentMode:"range",
    segmentRange:{min:8,max:15},transitionMode:"smart",transitionMs:150} as const satisfies DirectingRules;

export type DirectingRuleSource="episode"|"project"|"legacy"|"default";
export function legacyDirectingRules(value:unknown):DirectingRules {
    if(!value||typeof value!=="object")return {};
    const v=value as Record<string,unknown>;
    const p=({ "极快":"rapid","快":"fast","标准":"standard","舒缓":"relaxed","慢":"slow" } as Record<string,string>)[String(v.pacing)]??v.pacing;
    const d=v.dialogueDensity==="restrained"?"sparse":v.dialogueDensity;
    const candidate={...v,pacing:p,dialogueDensity:d};
    // Only known individually valid legacy fields migrate into the effective
    // view; no writeback, anonymous default or historical claim.
    const out:Record<string,unknown>={};
    for(const key of Object.keys(directingRulesSchema.shape)){
        const field=directingRulesSchema.shape[key as keyof DirectingRules];
        const parsed=field.safeParse(candidate[key as keyof typeof candidate]);
        if(parsed.success&&parsed.data!==undefined)out[key]=parsed.data;
    }
    return directingRulesSchema.parse(out);
}
export function resolveDirectingRules(project?:DirectingRules,episode?:DirectingRules,legacy?:unknown){
    const formal=!!(Object.keys(project??{}).length||Object.keys(episode??{}).length);
    const layers=[["default",defaultDirectingRules],["legacy",formal?{}:legacyDirectingRules(legacy)],["project",directingRulesSchema.parse(project??{})],["episode",directingRulesSchema.parse(episode??{})]] as const;
    const values:Record<string,unknown>={},sources:Record<string,DirectingRuleSource>={};
    for(const [source,rules] of layers)for(const [key,value] of Object.entries(rules))if(value!==undefined){values[key]=value;sources[key]=source;}
    const rules=directingRulesSchema.parse(values);
    const settings:StoryboardSettings=Normalized({Pacing:rules.pacing!,Dialogue:rules.dialogueDensity!,
        SegmentMode:rules.segmentMode!,SegmentSeconds:rules.segmentRange?.max??15,SegmentMinSeconds:rules.segmentRange?.min??8,SegmentMaxSeconds:rules.segmentRange?.max??15,
        Transition:({smart:"auto",hard:"cut",fade:"fadeblack",flash:"fadewhite"} as const)[rules.transitionMode!],TransitionMs:rules.transitionMs??150,
        ...(rules.performanceIntensity!==undefined?{Performance:rules.performanceIntensity}:{}),...(rules.cameraDynamics!==undefined?{CameraMotion:rules.cameraDynamics}:{})});
    return {rules,settings,sources,formal,
        historicalAuthoring:"unknown" as const,pacing:pacingRuleFor(settings.Pacing),
        dialogue:settings.Dialogue==="custom"?customDialogueRule({}):dialogueRuleFor(settings.Dialogue)};
}
