/** MCP 工具返回体硬上限（字节）。超过即报错，避免单次调用把模型上下文挤爆：
 *  实测 canvas_get_state 单次可返回 2.2M 字符（≈55 万 tokens），而 0.5 MiB 约合 13 万 tokens 的上限。
 *  可用环境变量 MCP_MAX_TOOL_OUTPUT_BYTES 覆盖；设为 0 表示关闭该保护。 */
export const MAX_TOOL_OUTPUT_BYTES = (() => {
  const raw = Number(process.env.MCP_MAX_TOOL_OUTPUT_BYTES);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 512 * 1024;
})();
