# DSH Spaces

[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/klarkxy/badge.svg)](https://hub.xerj.org/contributors/klarkxy)

**DSH Spaces** is a multi-space plugin for compatible **DeepSeek Harness (DSH)** Web and Desktop hosts. Switch isolated DSH workspaces from a space rail like Discord servers—no standalone client required.

[中文说明](#dsh-spaces-zh) · [Architecture](docs/architecture.md) · [Workbench Guide](docs/workbench.md) · [Install Guide](docs/plugin-standard-install.md) · [Changelog](CHANGELOG.md)

## Features

- **Isolated workspaces:** Each ordinary space runs in its own DSH process (`profiles/space-<name>`, data under `hub/space-<name>`), while keeping the original `web` profile untouched.
- **Single-writer Supervisor:** One Supervisor per Home owns management writes with protocol 2 epoch/revision guards; closing a tab does not stop running spaces.
- **Per-space model config:** Copy main-space model routes on creation or sync later without exposing credentials in confirmation previews.
- **Creator & space-control tools:** Expose authenticated space management tools in the main space’s `cordis` preset with explicit approval for mutations.
- **Let-it-crash fault policy:** Failures are recorded transparently with their real stage and cause—no silent retries, rollbacks, or auto-repairs ([fault policy](docs/let-it-crash.md)).

## Install

Requires **Node.js >= 24.9.0** and **DSH `0.2.2-rc.5`** (minimum space runtime `0.2.0-rc.2`).

```powershell
# Recommended: install from Git (or download a tarball from GitHub Releases)
dsh plugin --profile web add github:klarkxy/dsh-spaces --allow-build=dsh-spaces
dsh web
```

> **Note on npm:** `dsh-spaces@0.5.0` is not yet published to the public npm registry (only the staging placeholder `0.0.0-stage` exists on npm). Until npm publishing completes, install from Git above or from [GitHub Releases](https://github.com/klarkxy/dsh-spaces/releases).

In DSH Web, open **Workbench / 工作台** and choose **Initialize Spaces / 初始化 Spaces**. See [Standard Installation](docs/plugin-standard-install.md) for upgrades, removal, and migration.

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

- [Architecture](docs/architecture.md) · [Workbench Guide](docs/workbench.md) · [Fault Policy](docs/let-it-crash.md)
- [Management Contract](tasks/merge-contract-v2.md) · [Workbench API Surface](docs/workbench-api-surface.md) · [Host Embedding](docs/host/embedding.md) · [Space Control](docs/space-control-design.md)
- [Community Plugin Catalog](catalog/README.md) · [npm Publishing](docs/npm-publishing.md) · [Contributing](CONTRIBUTING.md)

<a id="dsh-spaces-zh"></a>

## DSH Spaces（中文）

**DSH Spaces** 是面向兼容 **DeepSeek Harness（DSH）** Web 与桌面端宿主的多空间插件，让你像切换 Discord 服务器一样在侧边栏切换彼此隔离的 DSH 工作区。

- **空间隔离**：每个普通空间运行独立 DSH 进程与独立数据目录，不破坏原有 `web` profile。
- **单写者 Supervisor**：每个 Home 仅由单一 Supervisor 负责管理写操作；关闭标签页不会停止运行中的空间。
- **Let-it-crash 故障原则**：失败如实记录真实阶段与原因，不做静默重试、隐藏回滚或自动修复（见[故障策略](docs/let-it-crash.md)）。

## License

[MIT](LICENSE)
