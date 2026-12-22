# Changelog

English · [简体中文](./CHANGELOG.zh-CN.md)

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.5] - 2026-12-22

### Changed

- Disabled the built-in `workspace-changes` card by default in `cordis.patch.yml`; no profile edit is needed.
- Renamed the Chinese display name to “轮次改动” in the locale metadata and the Chinese README.
- Updated the plugin description in `package.json`, `locale/en.json`, `locale/zh.json`, `README.md`, and `README.zh-CN.md`.
- Added a Documentation section linking to the changelog in both READMEs.

## [1.0.4] - 2026-12-21

### Added

- English screenshots under `assets/screenshots/en/`.

### Changed

- Renamed the Chinese locale file from `locale/zh-CN.json` to `locale/zh.json` and updated references.
- Split screenshots into `assets/screenshots/en/` and `assets/screenshots/zh/`; updated `screenshots.json` and both READMEs.

## [1.0.3] - 2026-12-21

### Changed

- Widened `engines.dsh` to `>=0.2.1-rc.5 <0.4.0-0 || >=0.2.2-0 <0.4.0-0 || >=0.2.3-0 <0.4.0-0 || >=0.3.0-0 <0.4.0-0` and updated the requirements table in both READMEs.
- Added `meta.detail` to the locale files and cleaned `.gitignore`.

## [1.0.2] - 2026-12-19

### Added

- Literal shell variable path parsing in command write-target detection.

## [1.0.1] - 2026-12-19

### Added

- Initial release: per-turn changed-file card, line counts and diffs, path and size filters, settings card, restart restore, and the `workspaceChanges` service and `workspace/changes` event.
