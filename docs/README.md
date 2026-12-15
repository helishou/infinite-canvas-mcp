# Infinite Canvas 文档站

这里是独立的 Next.js / Fumadocs 文档站，不是画布服务。部署文档站不会启动 Backend、Agent、MCP 或媒体执行引擎。搭建画布请看 [Docker 部署](content/docs/overview/docker.zh-CN.mdx) 或 [快速开始](content/docs/overview/quick-start.zh-CN.mdx)。

## 本地预览

在本目录使用 Bun 和提交的锁文件：

```bash
bun install --frozen-lockfile
bun run dev
```

发布前可执行 `bun run types:check` 和 `bun run build`。站点通过 Next.js 服务提供搜索与 Markdown 路由；不要把构建结果当成只有静态文件的目录发布。

## Docker

在本目录运行以下任一方式：

```bash
# 拉取已发布的文档镜像
docker compose up -d

# 使用本仓库内容构建本地镜像
docker compose -f docker-compose.local.yml up -d --build
```

两种方式默认都占用宿主机 3001。若原生画布 Web 已占用该端口，先改变某一边的宿主机端口；服务容器端口仍为 3000。只运行一种文档部署方式即可。

## 修改文档

- 内容在 [content/docs](content/docs)。默认英文，简体中文文件使用 .zh-CN.mdx，同步更新对应页面和必要导航
- 正式使用说明、待验收功能和计划分别维护；约定见 [文档维护](AGENTS.md)
- AI 文档入口：[中文](index.zh-CN.md) · [English](index.md)
