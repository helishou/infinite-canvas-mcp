import type { ReferenceCompilation, ReferenceIssue } from "./reference-contract.js";

export const authoredReferenceIssues = (compilation: ReferenceCompilation): ReferenceIssue[] =>
    compilation.issues.filter(issue => issue.severity === "error" &&
        (issue.code === "prompt_subject_reference_conflict" || issue.code === "shot_outfit_directive_conflict"));

/** Written text stays in the editable Picture space. A dispatch prompt may contain
 * generated wardrobe guidance, a storyboard sheet or collapsed scene slots. */
export function authoredPromptForWrite(compilation: ReferenceCompilation, clip?: { projectId: string; nodeId: string; segmentId: string }): string {
    const issues = authoredReferenceIssues(compilation);
    if (issues.length) {
        throw Object.assign(new Error(issues.map(issue => issue.message).join("；")), {
            code: issues[0].code, details: { issues, subjectMap: compilation.subjectMap },
            ...(clip ? { suggestedAction: { tool: "h3_get_clip_references", input: clip, message: "按当前 subjectMap 核对本段主体与 Picture 后，再提交修正的正文。" } } : {}),
        });
    }
    return compilation.authoredReferencePrompt ?? compilation.semanticPrompt;
}
