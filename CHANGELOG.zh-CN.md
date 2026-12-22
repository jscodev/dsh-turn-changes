# 变更日志

[English](./CHANGELOG.md) · 简体中文

本文件记录本项目的重要变更。

格式遵循 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/spec/v2.0.0.html)。

## [1.0.5] - 2026-12-22

### 变更

- 在 `cordis.patch.yml` 中默认停用内置的 `workspace-changes` 卡片，无需手工修改 profile。
- 将中文显示名改为“轮次改动”，同步更新 locale 元数据与中文 README。
- 更新 `package.json`、`locale/en.json`、`locale/zh.json`、`README.md` 与 `README.zh-CN.md` 中的插件说明。
- 中英文 README 新增「文档」一节并链接变更日志。

## [1.0.4] - 2026-12-21

### 新增

- 新增 `assets/screenshots/en/` 下的英文截图。

### 变更

- 将中文 locale 文件从 `locale/zh-CN.json` 改名为 `locale/zh.json`，同步更新引用。
- 截图按语言分区到 `assets/screenshots/en/` 与 `assets/screenshots/zh/`，同步更新 `screenshots.json` 与中英文 README。

## [1.0.3] - 2026-12-21

### 变更

- 扩大 `engines.dsh` 兼容范围，并同步更新中英文 README 的环境要求表。
- locale 文件补充 `meta.detail` 字段，并清理 `.gitignore`。

## [1.0.2] - 2026-12-19

### 新增

- 命令行写目标识别支持 shell 变量字面路径解析。

## [1.0.1] - 2026-12-19

### 新增

- 首个版本：按轮次归属的改动卡片、行数与差异、路径与大小过滤、设置卡片、重启恢复，以及 `workspaceChanges` 服务与 `workspace/changes` 事件。
