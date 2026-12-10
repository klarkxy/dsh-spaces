# Standard plugin install

支持 **Node.js 24.9.0 及以上版本**，与官方 DSH 宿主 engines 下限一致。新安装默认固定官方 DSH **`0.2.2-rc.5`**（普通空间最低兼容 `0.2.0-rc.2`），新安装的托管工具链默认 Node 26.10.0，已有受支持工具链保留不自动替换。故障政策见 [let it crash](let-it-crash.md)。

当前推荐通过 Git 根地址 `github:klarkxy/dsh-spaces` 或 [GitHub Releases](https://github.com/klarkxy/dsh-spaces/releases) 归档安装（`dsh-spaces@0.5.0` 尚未在公共 npm 公开，仅存占位版本 `0.0.0-stage`）。待 npm 正式发布后也支持通过 `dsh-spaces@<精确版本>` 安装预构建包，发布流程见 [npm 发布](npm-publishing.md)。

## Git source install

需要 Git、受支持的 Node.js/npm 和兼容的 DSH CLI。也可以在宿主插件管理页直接填写 `github:klarkxy/dsh-spaces`（仓库根目录，不加 `&path:` 子目录）。

```powershell
# 裸包名批准适用于 npm 发布的 pnpm 10.29.2；原生 pnpm 12.21.0 需使用 pnpm 报告的含提交号 Git 键
dsh plugin --profile web add github:klarkxy/dsh-spaces --allow-build=dsh-spaces
dsh web
```

- 固定提交安装使用 `github:klarkxy/dsh-spaces#<完整提交号>`。
- 无全局 `dsh` 时，可将上述 `dsh` 替换为 `pnpm dlx @deepseek-ai/dsh@0.2.2-rc.5`。
- 试用隔离环境可先在当前终端设置 `$env:DSH_HOME = Join-Path $env:TEMP "dsh-spaces-try"`。
- 只需在一个已有 Web profile 安装完整入口；工作台新建的普通空间自动获得轻量 view bridge。
- 普通 Web 中打开左侧 **工作台 / Workbench** 并点击 **初始化 Spaces / Initialize Spaces**；官方 Desktop 打开应用时后台初始化并启动管理服务，子空间仍需手动点击启动。
- Browser 基础能力、模板与 `.dshspace` 分享导入及 Spaces 内置 Blueprint 工作流均已移除；既有磁盘上的 Browser 空间数据保留在原处，独立发布的 Blueprint 包不受影响。Spaces 不扫描、接管或修改非工作台创建的 profile。

## Local archive alternative

需要离线交付归档或审阅打包产物时，可从本地检出构建 tarball（可选维护者流程，`DSH_PACK_DEST` 可指定不含空格的绝对输出目录）：

```powershell
git clone https://github.com/klarkxy/dsh-spaces.git
cd dsh-spaces
pnpm install --frozen-lockfile
pnpm run pack:plugin
dsh plugin --profile web add <打印的完整包路径>
```

## Local linked development

仓库根目录同时支持 Git 安装和本地开发链接。以下命令构建并将仓库根目录链接到 `.sandbox/dsh-link-home` 下的独立 `spaces-dev` profile，不写真实 `~/.dsh` 或 `profiles/web`：

```powershell
pnpm install
pnpm run dev:web
```

- 仅准备链接不启动：`pnpm run dev:link`。
- 可选环境变量：`DSH_SPACES_WEB_HOME` 指定独立开发 Home，`DSH_TEST_BIN` 指定目标 DSH CLI 的 `lib/bin.js`。
- 链接生效后，前端改动经 `pnpm run build`（或 `pnpm run dev:watch`）热更新；子空间服务端桥接改动需重启对应空间；Supervisor 改动需重启服务或重新打开 Desktop。
- 已知限制：`link:` 包从检出的 `node_modules` 解析 `@deepseek-ai/*` 对等依赖，固定到与检出开发依赖不同 DSH 版本的子空间在开发模式下可能无法正确加载。

## Upgrade

### First change from the old package name

主包已从 `@dsh-spaces/plugin` 改名为 `dsh-spaces`。已有旧名安装需显式换名，不能将两个包同时装在同一 profile：

1. 在旧版工作台正常停止 Spaces 服务，确认停止后关闭宿主。
2. 在同一 DSH Home 下移除旧包并安装新包，再正常打开宿主（空间数据与注册信息保留在原处；旧版 `spaces-hub` profile 已不再使用，也不会被删除）。

```powershell
dsh plugin --profile web remove @dsh-spaces/plugin
dsh plugin --profile web add github:klarkxy/dsh-spaces --allow-build=dsh-spaces
```

若配置中手写过模块名，将 `@dsh-spaces/plugin` 改为 `dsh-spaces`。普通空间内此前误装的旧包已不再提供工作台内“清理管理插件”按钮，需按普通 profile 使用官方 `dsh plugin --profile <name> remove @dsh-spaces/plugin` 移除。本地开发 Home 同理，将 `web` 换为 `spaces-dev`。

### Updates under the current name

升级分三步独立用户操作（无应用内自我更新，无自动组件交接）：

1. 通过官方插件命令安装新提交或新 tarball 到宿主 profile。
2. 在工作台正常停止 Spaces 服务。
3. 重新打开 Spaces。

卸载宿主入口：`dsh plugin --profile web remove dsh-spaces`（仅移除宿主 bundle 记录，不删除既有空间数据或隐式停止 Supervisor）。

## Operators

```powershell
pnpm run pack:plugin
pnpm run check:plugin-package
pnpm run dev:web
pnpm run validate:plugin-install -- --preflight
pnpm run validate:plugin-install
```

`pnpm run validate:plugin-install` 默认验证预构建 tarball；设置 `DSH_TEST_PLUGIN_SPEC=dsh-spaces@<精确版本>` 验证 npm 安装，设置 `github:klarkxy/dsh-spaces#<完整提交号>` 验证 Git 根安装。完整安装验收会启动真实 Web 与 Playwright，勿与其他 GUI 验收并行；首次运行前需执行 `pnpm exec playwright install chromium`。常用环境变量：`DSH_TEST_BIN`、`DSH_TEST_RC2_BIN`、`DSH_TEST_OUTPUT`、`DSH_TEST_PLAYWRIGHT`、`DSH_TEST_PNPM_CJS`、`DSH_PACK_DEST`。
