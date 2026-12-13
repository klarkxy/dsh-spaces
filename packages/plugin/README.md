# dsh-spaces

Multi-space workbench plugin for compatible DeepSeek Harness (DSH) Web and Desktop hosts.

Fault policy: [let it crash](https://github.com/klarkxy/dsh-spaces/blob/main/docs/let-it-crash.md). Plugin combinations may fail; this package reports the real failure stage and cause without silent retries, hidden rollbacks, or automatic recovery.

Supports **DSH `0.2.2-rc.5`** and **DSH `0.3.0-rc.1`** (minimum space runtime `0.2.0-rc.2`). For DSH 0.3, use Node.js 24.22.3 or later in the 24.x series, or 26.13.1 or later. Migrating from the old package name `@dsh-spaces/plugin` requires stopping the service and explicitly replacing the package; see [migration steps](https://github.com/klarkxy/dsh-spaces/blob/main/docs/plugin-standard-install.md#first-change-from-the-old-package-name).

## Install from Git source

```powershell
dsh plugin --profile web add github:klarkxy/dsh-spaces --allow-build=dsh-spaces
dsh web
```

In DSH Web, open **Workbench / 工作台** and choose **Initialize Spaces / 初始化 Spaces**. On official Desktop, the host initializes and starts the management service in the background while keeping the main view intact.

No global CLI is required if you substitute `pnpm dlx @deepseek-ai/dsh@0.2.2-rc.5` for `dsh`. Keep the CLI default `autoInstallPeers: false` so the host runtime supplies the shared SDK.

## Lifecycle

- Closing a browser tab or stopping the ordinary Web process does not stop running spaces or the independent Supervisor; use the workbench shutdown action to stop them.
- `dsh plugin --profile web remove dsh-spaces` removes the host entry without deleting spaces or stopping the Supervisor.
- Upgrading Spaces requires three explicit steps: install the newer plugin in the host profile, shut down the service in the workbench, and reopen Spaces. There is no in-app self-update.

[Installation & upgrade guide](https://github.com/klarkxy/dsh-spaces/blob/main/docs/plugin-standard-install.md) · [Fault policy](https://github.com/klarkxy/dsh-spaces/blob/main/docs/let-it-crash.md)
