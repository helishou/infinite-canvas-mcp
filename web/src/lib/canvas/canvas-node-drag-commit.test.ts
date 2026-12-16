import assert from "node:assert/strict";
import test from "node:test";
import { CanvasNodeType, type CanvasNodeData, type Position } from "@/types/canvas";
import { buildCanvasDragTargets } from "./canvas-node-drag";
import { buildCanvasNodeDragCommit } from "./canvas-node-drag-commit";

function node(id: string, type: string, position: Position, metadata: Record<string, unknown> = {}, width = 80, height = 60): CanvasNodeData {
    return { id, type, title: id, position, width, height, metadata } as unknown as CanvasNodeData;
}

test("ordinary canvas drag commits the final preview position and preserves unrelated nodes", () => {
    const moving = node("moving", CanvasNodeType.Text, { x: 10, y: 20 });
    const untouched = node("untouched", CanvasNodeType.Image, { x: 900, y: 700 });
    const result = buildCanvasNodeDragCommit(
        buildCanvasDragTargets([moving, untouched], new Set([moving.id])),
        new Map([[moving.id, { x: 140, y: 160 }]]),
    );

    assert.deepEqual(result[0]?.position, { x: 140, y: 160 });
    assert.equal(result[1], untouched);
});

test("ordinary canvas drag snaps moved members into the group under their center", () => {
    const target = node("target", CanvasNodeType.Group, { x: 0, y: 0 }, {}, 300, 300);
    const moving = node("moving", CanvasNodeType.Image, { x: 500, y: 500 });
    const result = buildCanvasNodeDragCommit(
        buildCanvasDragTargets([target, moving], new Set([moving.id])),
        new Map([[moving.id, { x: 100, y: 100 }]]),
    );

    assert.equal(result[1]?.metadata?.groupId, "target");
    assert.deepEqual(result[1]?.position, { x: 100, y: 100 });
});

test("moving a group preserves its ordered membership rather than inferring members from new geometry", () => {
    const group = node("ordered", CanvasNodeType.Group, { x: 0, y: 0 }, { orderedGroup: true, groupSlots: ["member"] }, 300, 240);
    const member = node("member", CanvasNodeType.Text, { x: 40, y: 70 }, { groupId: "ordered" });
    const result = buildCanvasNodeDragCommit(
        buildCanvasDragTargets([group, member], new Set([group.id, member.id])),
        new Map([[group.id, { x: 500, y: 500 }], [member.id, { x: 540, y: 570 }]]),
    );

    assert.deepEqual(result[0]?.metadata?.groupSlots, ["member"]);
    assert.equal(result[1]?.metadata?.groupId, "ordered");
    assert.deepEqual(result[1]?.position, { x: 540, y: 570 });
});

test("leaving an ordered group updates its slot list and retains the remaining membership", () => {
    const group = node("ordered", CanvasNodeType.Group, { x: 0, y: 0 }, { orderedGroup: true, groupSlots: ["moving", "staying"] }, 440, 260);
    const moving = node("moving", CanvasNodeType.Text, { x: 48, y: 120 }, { groupId: "ordered" });
    const staying = node("staying", CanvasNodeType.Text, { x: 160, y: 120 }, { groupId: "ordered" });
    const result = buildCanvasNodeDragCommit(
        buildCanvasDragTargets([group, moving, staying], new Set([moving.id])),
        new Map([[moving.id, { x: 800, y: 500 }]]),
    );

    assert.deepEqual(result[0]?.metadata?.groupSlots, ["staying"]);
    assert.equal(result[1]?.metadata?.groupId, undefined);
    assert.equal(result[2]?.metadata?.groupId, "ordered");
});

test("locked groups reject incoming membership and keep their own members inside during a mixed drag", () => {
    const group = node("locked", CanvasNodeType.Group, { x: 0, y: 0 }, { groupLocked: true }, 300, 300);
    const open = node("open", CanvasNodeType.Group, { x: 500, y: 0 }, {}, 300, 300);
    const member = node("member", CanvasNodeType.Text, { x: 50, y: 80 }, { groupId: group.id });
    const free = node("free", CanvasNodeType.Image, { x: 400, y: 80 });
    const nodes = [group, open, member, free];
    const outside = buildCanvasNodeDragCommit(buildCanvasDragTargets(nodes, new Set([free.id])), new Map([[free.id, { x: 100, y: 100 }]]));
    assert.equal(outside[3].metadata?.groupId, undefined);
    const mixed = buildCanvasNodeDragCommit(buildCanvasDragTargets(nodes, new Set([free.id, member.id])),
        new Map([[free.id, { x: 660, y: 80 }], [member.id, { x: 510, y: 80 }]]));
    assert.equal(mixed[2].metadata?.groupId, group.id);
    assert.deepEqual(mixed[2].position, { x: 196, y: 80 });
    assert.equal(mixed[3].metadata?.groupId, open.id);
    assert.deepEqual(mixed[3].position, { x: 660, y: 80 });
});

test("moving a locked legacy group keeps offsets and only materializes that group's slots", () => {
    const group = node("locked", CanvasNodeType.Group, { x: 0, y: 0 }, { groupLocked: true, orderedGroup: true }, 300, 300);
    const member = node("member", CanvasNodeType.Image, { x: 12, y: 80 }, { groupId: group.id });
    const other = node("untouched", CanvasNodeType.Group, { x: 900, y: 80 }, { orderedGroup: true });
    const result = buildCanvasNodeDragCommit(buildCanvasDragTargets([group, member, other], new Set([group.id, member.id])),
        new Map([[group.id, { x: 100, y: 100 }], [member.id, { x: 112, y: 180 }]]));
    assert.deepEqual(result[0].metadata?.groupSlots, [member.id]);
    assert.deepEqual(result[1].position, { x: 112, y: 180 });
    assert.equal(result[2], other);
});
