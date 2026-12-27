<p align="center">
  <img src="packages/website/public/logo.svg" width="64" height="64" alt="Paseo logo">
</p>

<h1 align="center">Paseo</h1>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="https://github.com/getpaseo/paseo/stargazers">
    <img src="https://img.shields.io/github/stars/getpaseo/paseo?style=flat&logo=github" alt="GitHub stars">
  </a>
  <a href="https://github.com/getpaseo/paseo/releases">
    <img src="https://img.shields.io/github/v/release/getpaseo/paseo?style=flat&logo=github" alt="GitHub release">
  </a>
  <a href="https://x.com/moboudra">
    <img src="https://img.shields.io/badge/%40moboudra-555?logo=x" alt="X">
  </a>
  <a href="https://discord.gg/jz8T2uahpH">
    <img src="https://img.shields.io/badge/Discord-555?logo=discord" alt="Discord">
  </a>
  <a href="https://www.reddit.com/r/PaseoAI/">
    <img src="https://img.shields.io/badge/Reddit-555?logo=reddit" alt="Reddit">
  </a>
</p>

> ### 🛠️ Juns's Custom Fork / 个人增强分支说明
>
> 本仓库为个人维护的 Paseo 增强分支（上游官方仓库：[getpaseo/paseo](https://github.com/getpaseo/paseo)，官方网站：[paseo.sh](https://paseo.sh)；本分支基于 2026-10-27 确认的官方 `main` 提交 `9e4aab16cc74f945f9bb676fcab3d8a9a8b686ca`，并保留必要的个人定制）。
>
> **个人定制与采用的官方能力：**
>
> 1. **官方元数据生成**：使用官方 structured-agent 管线及隔离的 `omp-metadata` 配置；已退休 fork 专用 HTTP 实现。
> 2. **分栏拖拽按帧合并防掉帧**：使用 `requestAnimationFrame` 合并高频鼠标事件，减少左右拖拽分栏时的重复渲染。
> 3. **Hermes 图标**：普通内置图标采用官方实现；外置 Bot provider 继续保留自己的图标注册。
> 4. **无图标项目会话首字与专属底色**：无自定义 Logo 的项目，侧边栏图标不再千篇一律显示单一仓库名首字，而是自动按当前会话标题提取首字（完整支持汉字与 Emoji），并按会话分配专属底色；有 Logo 的项目 100% 保持原有图标。
> 5. **旧会话恢复与额度查询**：旧模型失效时仍可读取历史，恢复会话时尊重手工配置的模型；历史只读加载后释放 ACP 进程。Desktop 启动的 Node 子进程使用已有环境代理，解决直连受限时额度请求超时的问题。
> 6. **Hermes 后台自动续接**：接收协商后的后台 turn 生命周期，使状态、停止和每轮完成提醒准确。需配合支持 `hermes.backgroundTurns: 1` 的 Hermes ACP；本机 Hermes 补丁独立维护，不随 Paseo 安装包分发。
>
> **实验性独立分支（以 MR/PR 形式在远端单独留存）：**
>
> - [`feat/intent-aware-image-previews`](https://github.com/Juns-g/paseo/tree/feat/intent-aware-image-previews)：区分 Agent 排错截图与成果图，长图自动折叠为紧凑横条，防止霸屏（独立分支备查，主干不打包）。
>
> **本地使用指南（与官方命令保持一致）：**
>
> - 本地桌面运行：`npm run dev:desktop`
> - 本地后台服务运行：`npm run dev:server`
> - 本地构建 macOS 专属 App：`npm run build:desktop`
> - 官方原版命令与起步指南：请参阅下文 [Getting Started](#getting-started) 或 [官方文档](https://paseo.sh/docs)。

<p align="center">
  <strong>The agentic development environment</strong><br>
  Run many coding agents at once, on any machine. From your desk and from your phone.
</p>

<p align="center">
  <img src="assets/readme-screenshots/desktop.png" alt="Paseo on a Mac: workspaces grouped by status, an agent chat, a browser, a terminal, and the changes for a pull request" width="100%">
</p>

<p align="center">
  <img src="assets/readme-screenshots/iphone.png" alt="Paseo on an iPhone: the workspace list, an agent chat, a diff, and a terminal" width="100%">
</p>

Paseo is an open source environment for working with coding agents. Start them, see what each one is doing, review their changes, and merge, all in one place.

- **Your agents and subscriptions:** Paseo runs Claude Code, Codex, Copilot, OpenCode, Pi, Cursor, Antigravity, Mistral Vibe, Muse Code, and many other agents as you installed them, with your skills and configuration. Switch providers at any time.
- **Many agents at once:** Give each task its own [workspace](https://paseo.sh/docs/workspaces) and Git worktree, so agents do not overwrite each other's work.
- **Orchestration:** An agent in Paseo can create worktrees, start other agents, and send them messages, across providers.
- **Review and merge:** Read diffs, edit files, use terminals, check your app in the built-in browser, and merge pull requests, in split panes that you arrange.
- **Native mobile apps:** Start agents, use terminals, review changes, and merge from iOS or Android, wherever you are.
- **Any machine:** Run agents on your laptop, a server at home, or the cloud. Connect directly, through SSH or Tailscale, or through the optional end-to-end encrypted relay.
- **Automation:** Use the [CLI](#cli), the [TypeScript SDK](#typescript-sdk), or the [MCP server](https://paseo.sh/docs/mcp). [Paseo Hub](https://paseo.sh/docs/hub) starts agents on your machines from a GitHub issue, a Slack message, or a schedule.
- **Voice:** Dictate a task or talk it through in voice mode.
- **Private:** No telemetry, tracking, or forced login. Your code stays on your machine.

## Sponsors

<!-- Sponsors: follow the instructions in packages/website/src/data/sponsors.ts. -->
<table>
  <tr valign="top">
    <td align="center" width="50%"><a href="https://hoplite.sh/?utm_source=paseo&utm_medium=readme&utm_campaign=sponsor"><picture><source media="(prefers-color-scheme: dark)" srcset="packages/website/public/sponsors/hoplite-on-dark.svg"><img src="packages/website/public/sponsors/hoplite-on-light.svg" alt="Hoplite" height="56"></picture></a><br><sub>Hoplite runs swarms of coding agents in the cloud.</sub></td>
    <td align="center" width="50%"><a href="https://encore.dev/?utm_source=paseo&utm_medium=readme&utm_campaign=sponsor"><picture><source media="(prefers-color-scheme: dark)" srcset="packages/website/public/sponsors/encore-on-dark.svg"><img src="packages/website/public/sponsors/encore-on-light.svg" alt="Encore" height="56"></picture></a><br><sub>Encore lets AI agents ship to production safely, at scale, in your own cloud.</sub></td>
  </tr>
  <tr valign="top">
    <td align="center" width="50%"><a href="https://logits.com/?utm_source=paseo&utm_medium=readme&utm_campaign=sponsor"><picture><source media="(prefers-color-scheme: dark)" srcset="packages/website/public/sponsors/logits-on-dark.svg"><img src="packages/website/public/sponsors/logits-on-light.svg" alt="Logits" height="56"></picture></a><br><sub>Logits is a neolab that trains custom models and offers optimized inference for enterprises.</sub></td>
    <td align="center" width="50%"><a href="https://my.host/?utm_source=paseo&utm_medium=readme&utm_campaign=sponsor"><picture><source media="(prefers-color-scheme: dark)" srcset="packages/website/public/sponsors/myhost-on-dark.svg"><img src="packages/website/public/sponsors/myhost-on-light.svg" alt="my.host" height="56"></picture></a><br><sub>my.host offers fast, affordable VPS servers, ready for your AI agents via MCP.</sub></td>
  </tr>
  <tr valign="top">
    <td align="center" width="50%"><a href="https://coreload.com/?utm_source=paseo&utm_medium=readme&utm_campaign=sponsor"><picture><source media="(prefers-color-scheme: dark)" srcset="packages/website/public/sponsors/coreload-on-dark.svg"><img src="packages/website/public/sponsors/coreload-on-light.svg" alt="Coreload" height="56"></picture></a><br><sub>Agent-scale CI. 2× faster & 14× cheaper than GitHub. Independently verified #1 on runnersbench.com.</sub></td>
    <td align="center" valign="middle" width="50%"><a href="https://paseo.sh/sponsor">Become a sponsor</a></td>
  </tr>
</table>

## Terminals

Open terminals beside your agents, on the machine where the workspace runs. The same terminals are open on your phone.

<p align="center">
  <img src="assets/readme-screenshots/desktop-terminal.png" alt="Terminals in Paseo on a Mac: an editor, a test run, and a development server in split panes" width="100%">
</p>

## Plugins

Your agents can change Paseo itself. Ask for a screen, a theme, or an integration, and the agent builds it as a plugin. It works on desktop, web, iOS, and Android, and installs without a restart.

Plugins can add:

- **UI:** screens, sidebar items, workspace panels, Command Center items, slash commands, composer pills, attachment sources, timeline items, and themes.
- **Agent behavior:** change configuration, environment, and MCP servers, answer permission requests, and follow up when a turn ends.
- **Providers:** add a coding agent as a provider.

To install a plugin from the registry, run `paseo plugin add owner/slug`. You can also install one from Git or a local directory.

**[Browse plugins](https://paseo.sh/plugins)** · **[Plugin docs](https://paseo.sh/docs/plugins)**

Plugins run with access to your daemon machine and inside connected clients. Install only code that you trust.

## Getting Started

Paseo runs a server called the daemon on the machine where your agents work. The desktop, mobile, and web apps and the CLI connect to it.

### Prerequisites

You need at least one agent CLI installed and configured with your credentials:

- [Claude Code](https://docs.anthropic.com/en/docs/claude-code)
- [Codex](https://github.com/openai/codex)
- [GitHub Copilot](https://github.com/features/copilot/cli/)
- [OpenCode](https://github.com/anomalyco/opencode)
- [Pi](https://pi.dev)
- [Antigravity](https://paseo.sh/docs/providers/antigravity)
- [Mistral Vibe](https://paseo.sh/docs/providers/mistral-vibe)
- [Muse Code](https://paseo.sh/docs/providers/muse-code)
- [fx](https://paseo.sh/docs/providers/fx)
- [Hoplite](https://paseo.sh/docs/providers/hoplite)

Paseo also runs Cursor, Gemini CLI, and many other agents. See [Supported providers](https://paseo.sh/docs/providers) for the full list and setup steps.

### Desktop app (recommended)

Download it from [paseo.sh/download](https://paseo.sh/download) or the [GitHub releases page](https://github.com/getpaseo/paseo/releases). The app starts the daemon for you.

To connect from your phone, open **Settings → your host → Pair Device**.

### Server

On a server, a VM, or any machine without the desktop app, install the CLI and start the daemon:

```bash
npm install -g @getpaseo/cli
paseo
```

Paseo starts, then asks whether to enable the end-to-end encrypted relay for device pairing. If you decline, connect over SSH, Tailscale, or direct TCP.

For full setup and configuration, see:

- [Docs](https://paseo.sh/docs)
- [Remote access](https://paseo.sh/docs/server/remote-access)
- [Configuration reference](https://paseo.sh/docs/configuration)

### Docker

Run the Paseo daemon and self-hosted web UI in Docker:

```bash
docker run -d --name paseo \
  -p 6767:6767 \
  -e PASEO_PASSWORD=change-me \
  -v "$PWD/paseo-home:/home/paseo" \
  -v "$PWD:/workspace" \
  ghcr.io/getpaseo/paseo:latest
```

Open `http://localhost:6767` after it starts. Extend the base image with the agent CLIs you use, then provide credentials through environment variables or the persistent `/home/paseo` volume. See the [Docker documentation](https://paseo.sh/docs/server/docker) for full setup details.

## CLI

Start, follow, and direct agents from the terminal or a script.

```bash
paseo run --provider claude "implement user authentication"

# choose a model and work in a new worktree
paseo run --provider codex/gpt-5.5 --new-workspace worktree --new-branch feature-x "implement feature X"

paseo ls                           # list running agents
paseo attach abc123                # stream live output
paseo send abc123 "also add tests" # follow-up task

# run on a remote daemon; --cwd is a path on that host
paseo run --host workstation.local:6767 --cwd /workspace "run the full test suite"
```

See the [CLI guide](https://paseo.sh/docs/cli) and the [full command reference](https://paseo.sh/docs/reference/cli).

## TypeScript SDK

The desktop and mobile apps are clients of the same server API that is open to you. Use it from TypeScript with `@getpaseo/client`:

```ts
import { createPaseoClient } from "@getpaseo/client";

const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
await client.connect();

const agent = await client.agents.create({
  config: { provider: "codex/gpt-5.5" },
  cwd: "/Users/me/dev/storefront",
  prompt: "Review the current diff and name the riskiest change.",
});

const result = await agent.waitForFinish();
console.log(result.lastMessage);

await client.close();
```

See the [SDK quickstart](https://paseo.sh/docs/sdk), [recipes](https://paseo.sh/docs/sdk/recipes), and [API reference](https://paseo.sh/docs/reference/sdk).

## Skills

[Skills](https://paseo.sh/docs/skills) teach your agents to work with other agents through Paseo.

```bash
npx skills add getpaseo/paseo
```

Then use them in any agent conversation:

- `/paseo`: manage agents, workspaces, and schedules.
- `/paseo-handoff`: transfer a task and its context to another agent. For example, plan with Claude Code, then hand off the implementation to Codex.
- `/paseo-advisor`: get a second opinion on your current work.
- `/paseo-committee`: get two independent analyses of a difficult problem.

## Development

Packages in this monorepo:

- `packages/server`: Paseo daemon (agent process orchestration, WebSocket API, MCP server)
- `packages/app`: Expo client (iOS, Android, web)
- `packages/cli`: `paseo` CLI for daemon and agent workflows
- `packages/desktop`: Electron desktop app
- `packages/relay`: Relay transport and encryption used by the daemon and clients
- `packages/website`: Marketing site and documentation (`paseo.sh`)

Common commands:

```bash
# run all local dev services
npm run dev

# run individual surfaces
npm run dev:server
npm run dev:app
npm run dev:desktop
npm run dev:website

# build the server stack
npm run build:server

# repo-wide checks
npm run typecheck
```

## Support Paseo

Paseo is an independent project used by tens of thousands of developers daily, shaped by the community and funded by the people who use it. Support the work on [GitHub Sponsors](https://github.com/sponsors/boudra). Companies can [sponsor Paseo](https://paseo.sh/sponsor#spot) monthly and have their logo shown at the top of this README and on the paseo.sh homepage and docs.

## Related projects

- [getpaseo/paseo-relay](https://github.com/getpaseo/paseo-relay): the official distributed relay, written in Elixir
- [paseo-vscode](https://marketplace.visualstudio.com/items?itemName=hinnes.paseo-vscode): a VS Code extension

## License

Apache-2.0
