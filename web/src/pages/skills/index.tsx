import { SkillMarket } from "./market";

// 旧的项目级技能文件管理能力已随后端接口一并下线；
// /skills 路由保留为通用技能广场的直接入口。
export default function SkillsPage() {
    return <SkillMarket />;
}
