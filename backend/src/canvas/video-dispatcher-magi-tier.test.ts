import { engineVideoOutput } from "./video-dispatcher.js";
import type { EngineModelInfo } from "./engine-client.js";
import type { WorkflowField } from "../db.js";
import { H3_WORKFLOW_RESOLUTION_RATIO, H3_WORKFLOW_RESOLUTION_TIER } from "@basketikun/canvas-agent/drama/video-resolution";
import { deepStrictEqual } from "node:assert";
import { test } from "node:test";

/** MAGI-2（Tela 家族）与 H3 共用剧目级分辨率档位；不读档位会静默落到引擎默认 608x352。 */
function magiInfo(): EngineModelInfo {
    const field = (id: string, min: number, max: number, role?: string): WorkflowField =>
        ({ id, name: id, type: "slider", input: role ?? id, role: role ?? id, node: "n", min, max, step: 16 }) as WorkflowField;
    return {
        id: "magi2", capability: "video", driver: "tela", family: "magi2",
        fields: [field("width", 64, 4096, "width"), field("height", 64, 4096, "height")],
        outputNodes: [], runTarget: "local",
        imageInput: { counts: [], fieldIds: [] }, mediaInputs: { images: [], videos: [], audios: [] },
    };
}

test("MAGI-2 档位 480p 解析为 864x480，不再落到引擎默认尺寸", () => {
    const values = { width: 608, height: 352, [H3_WORKFLOW_RESOLUTION_TIER]: "480p" };
    const output = engineVideoOutput(
        { params: { [H3_WORKFLOW_RESOLUTION_TIER]: "480p", [H3_WORKFLOW_RESOLUTION_RATIO]: "16:9" } } as never,
        magiInfo(), values, false, ["480p"]);
    deepStrictEqual(output.size, "864x480");
    deepStrictEqual(output.dimensions, { width: 864, height: 480 });
    deepStrictEqual(values.width, 864);
    deepStrictEqual(values.height, 480);
});

test("MAGI-2 无档位时保留工作流字段值尺寸（864x480），不注入默认尺寸", () => {
    const values = { width: 864, height: 480 };
    const output = engineVideoOutput({ params: {} } as never, magiInfo(), values, false);
    deepStrictEqual(output.size, "864x480");
});

test("MAGI-2 档位为 null（用户清除）时清掉陈旧尺寸字段，交回引擎默认", () => {
    const values = { width: 864, height: 480, [H3_WORKFLOW_RESOLUTION_TIER]: null };
    const output = engineVideoOutput(
        { params: { [H3_WORKFLOW_RESOLUTION_TIER]: null } } as never,
        magiInfo(), values, false, ["480p"]);
    deepStrictEqual(output.size, undefined);
    deepStrictEqual(values.width, undefined);
    deepStrictEqual(values.height, undefined);
});
