/** 制作台各处「在画布中精修」共用的定位参数；缺省字段由页面按当前集/当前画布补齐。 */
export type StudioCanvasTarget = {
    /** 显式画布（共享资产画布等）；不传则用当前集画布。 */
    projectId?: string;
    /** 画布上的目标节点（角色/资产节点）；传了画布直接选中并居中。 */
    nodeId?: string;
    /** H3 Clip 节点；传了画布直接选中该段。 */
    segmentId?: string;
};
