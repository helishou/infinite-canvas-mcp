/** A complete, reference-free H3 Clip. Keep the edit in a single Shot so
 * collaboration tests can distinguish prose edits from section changes. */
export function h3Prompt(body: string) {
    return [
        "subject_definitions:\n<Subject 1> A visitor.",
        "summary:\n[T2VA] A visitor enters a room.",
        "retention_analysis:\nN/A",
        `detailed_description:\n[Shot 1] ${body}`,
        "overall_soundscape:\nFootsteps",
        "non_diegetic_music:\nN/A",
    ].join("\n\n");
}
