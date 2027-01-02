import { findComfyuiEngineTarget, findEngineChannel, type EngineChannelTarget } from "./engine-channel.js";
import { modelOptionName } from "./model-workflow.js";

/** Server-verified identity of the workflow a scheduled Clip must use. Never a routing override. */
export type WorkflowRevisionPin = { model: string; baseUrl: string; engineModel?: string; revision: string };
export type WorkflowRevisionPins = Readonly<Record<string, WorkflowRevisionPin>>;

export const WORKFLOW_REVISION_CHANGED = "WORKFLOW_REVISION_CHANGED";

export function workflowRevisionChanged(message: string) {
    return new Error(`${WORKFLOW_REVISION_CHANGED}: ${message}，未提交。请重新核对当前工作流后再生成`);
}

export function normalizeWorkflowEngineUrl(value: string) { return value.trim().replace(/\/+$/, ""); }

export function resolveVideoEngineTarget(aiConfig: unknown, model: string) {
    return findEngineChannel(aiConfig, model) ?? findComfyuiEngineTarget(aiConfig, model);
}

export function assertWorkflowRevisionTarget(pin: WorkflowRevisionPin, model: string, target: EngineChannelTarget | null | undefined) {
    if (pin.model !== model || !target || pin.baseUrl !== normalizeWorkflowEngineUrl(target.baseUrl) || (pin.engineModel ?? modelOptionName(pin.model)) !== target.model) {
        throw workflowRevisionChanged("Clip 所选视频模型或引擎地址已变化");
    }
}

export function workflowPinFor(pins: WorkflowRevisionPins | undefined, clipId: string) {
    return pins && Object.hasOwn(pins, clipId) ? pins[clipId] : undefined;
}

export function sameWorkflowPin(a: WorkflowRevisionPin | undefined, b: WorkflowRevisionPin | undefined) {
    return a === b || Boolean(a && b && a.model === b.model && a.baseUrl === b.baseUrl && a.engineModel === b.engineModel && a.revision === b.revision);
}
