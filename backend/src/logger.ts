import fs from "node:fs";
import path from "node:path";
import winston from "winston";

import { LOGS_DIR } from "./config.js";

export function createLogger(module: string) {
    fs.mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });
    const fileTransport = new winston.transports.File({
        filename: path.join(LOGS_DIR, `${module}.log`),
        maxsize: 5 * 1024 * 1024,
        maxFiles: 3,
    });
    const consoleTransport = new winston.transports.Console({
        level: "info",
        format: winston.format.combine(
            winston.format.timestamp(),
            winston.format.colorize(),
            // 终端告警要能定位到端点与耗时：slow-operation-* 的 details 若被丢掉，
            // 剩下的只有一句没有主语的消息，无法诊断。文件传输仍是完整 JSON。
            winston.format.printf((info) => {
                const { timestamp, level, message, ...details } = info as Record<string, unknown>;
                let extra = "";
                try { if (Object.keys(details).length) extra = " " + JSON.stringify(details); } catch { /* 循环引用等退化为只有消息 */ }
                return `${timestamp} ${level} [${module}] ${typeof message === "string" ? message : JSON.stringify(message)}${extra}`;
            }),
        ),
    });
    return winston.createLogger({
        level: process.env.LOG_LEVEL || "info",
        format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
        transports: [fileTransport, consoleTransport],
    });
}
