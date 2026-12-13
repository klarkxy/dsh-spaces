# DSH Spaces

[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/klarkxy/badge.svg)](https://hub.xerj.org/contributors/klarkxy)

**DSH Spaces** is a multi-space plugin for compatible **DeepSeek Harness (DSH)** Web and Desktop hosts. Switch isolated DSH workspaces from a space rail like Discord servers without a standalone client.

[中文说明](#dsh-spaces-zh) · [Install Guide](docs/plugin-standard-install.md) · [Fault Policy](docs/let-it-crash.md) · [Changelog](CHANGELOG.md)

## Install

Supports **DSH `0.2.2-rc.5`** and **DSH `0.3.0-rc.1`** (minimum space runtime `0.2.0-rc.2`). The older host accepts Node.js 24.9.0 or later. DSH 0.3 requires Node.js 24.22.3 or later in the 24.x series, or 26.13.1 or later. When switching an existing Space, the Workbench verifies the target CLI before stopping it; the switch still creates no snapshot and does not permit downgrades.

```powershell
# Recommended: install from Git (or download a tarball from GitHub Releases)
dsh plugin --profile web add github:klarkxy/dsh-spaces --allow-build=dsh-spaces
dsh web
```

> **Note on npm:** `dsh-spaces@0.5.0` is not yet published to the public npm registry (only the staging placeholder `0.0.0-stage` exists on npm). Until npm publishing completes, install from Git above or from [GitHub Releases](https://github.com/klarkxy/dsh-spaces/releases).

In DSH Web, open **Workbench / 工作台** and choose **Initialize Spaces / 初始化 Spaces**. See [Standard Installation](docs/plugin-standard-install.md) for upgrades, removal, and migration from `@dsh-spaces/plugin`.

## Development

Development runs in an isolated Home (never target real `~/.dsh` or `profiles/web/`):

```powershell
pnpm install
node scripts/setup-sandbox.mjs
pnpm run build
pnpm test
pnpm run check:docs
pnpm run dev:web
```

Run the full local gate (on Windows, pass an external `--temp-root`):

```powershell
pnpm run check:all
```

## Documentation

Code is the source of truth for internal architecture, APIs, and UI structure. Keep only operational guides and non-code invariants in docs:

- [Standard Installation](docs/plugin-standard-install.md) · [Fault Policy](docs/let-it-crash.md) · [npm Publishing](docs/npm-publishing.md)
- [Community Plugin Catalog](catalog/README.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

<a id="dsh-spaces-zh"></a>

## DSH Spaces（中文）

**DSH Spaces** 是面向兼容 **DeepSeek Harness（DSH）** Web 与桌面端宿主的多空间插件，在侧边栏切换彼此隔离的 DSH 工作区，无需独立客户端。

- **隔离与单写者**：每个普通空间运行独立 DSH 进程与数据目录，不触碰原有 `web` profile；每个 Home 仅由单一 Supervisor 负责管理写操作。
- **Let-it-crash 故障原则**：失败如实记录真实阶段与原因，不做静默重试、隐藏回滚或自动修复（见[故障策略](docs/let-it-crash.md)）。
- **安装与迁移**：见[标准安装指南](docs/plugin-standard-install.md)。

## License

[MIT](LICENSE)
