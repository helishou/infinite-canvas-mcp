/** A terminal provider verdict, never inferred from prose, model metadata or a failed status lookup. */
export const MISSING_RUNNER_NODE = "comfy_missing_required_node";
export class MissingRunnerNode extends Error {}
