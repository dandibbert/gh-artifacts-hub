# Artifacts Hub (Cloudflare Workers)

集中展示你 GitHub 账号下各仓库的 **Actions 构建产物** 与 **Release 资产**，按时间轴清晰归档，支持自定义过滤规则与一键 `302` 直链下载（0 字节文件流量经过 Cloudflare，兼容私有仓库）。

## 核心特性

- **单密码登录**：只需配置一次 `APP_PASSWORD`，登录后浏览器保持 30 天免登（HMAC-SHA256 签名 `HttpOnly` Cookie）。
- **默认策略贴合实战**：
  - **包含 Fork 仓库**（不默认忽略 Fork，可在设置里随时关闭）。
  - **默认忽略已归档（Archived）仓库** 和 **已过期的 Actions 产物**。
  - **每天早间自动扫描**：内置 Cron（默认每天北京时间 `08:00`），只拉取当天最近活跃的前 **20** 个仓库，增量合并写入 KV。
  - **完美适配 CF Free 套餐**：使用单次 GraphQL 批量拉取 Releases + 并行拉取 Actions 产物，每次同步约 25 次子请求（远低于免费版 50 次上限），并提供分批补扫历史仓库功能。
- **内置可视化产物过滤引擎**：
  - 一键开启「仅保留各平台可执行文件 / 安装包 / 压缩包」。
  - 快捷预设芯片：一键忽略 `AMD64 / x86_64`、`ARM64`、`32位`、`Windows`、`macOS`、`Linux`、`调试/校验文件`。
  - 支持自定义忽略扩展名、关键词与 `/regex/i` 正则、必含白名单、忽略指定仓库。
  - 规则修改带实时匹配数预览，保存后**立即生效无需重新同步**；主界面可一键临时勾选「显示已忽略」。

---

## 快速部署到 Cloudflare Workers

### 1. 准备 GitHub Fine-grained PAT（只读）

前往 GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**：

- **Repository access**：选择 **All repositories**
- **Repository permissions**：
  - `Actions`：**Read-only**
  - `Contents`：**Read-only**
  - `Metadata`：**Read-only**（默认自动勾选）

### 2. 创建 KV 命名空间并填入 `wrangler.toml`

```bash
npm install
npx wrangler login
npx wrangler kv namespace create ARTIFACT_KV
```

将终端输出的 `id` 替换到 [wrangler.toml](wrangler.toml) 的 `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` 位置。

### 3. 配置两个密钥（仅需一次）

```bash
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put APP_PASSWORD
```

### 4. 部署上线

```bash
npm run deploy
```

部署完成后打开 Workers 域名（或绑定的自定义域名），输入 `APP_PASSWORD` 登录后点击一次「同步近期 20 仓」即可看到产物列表；之后每天早上 `08:00`（UTC `00:00`）会自动增量扫描当天最新活跃的 20 个仓库。

---

## 本地开发与测试

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars 填入 GITHUB_TOKEN 与 APP_PASSWORD

npm run typecheck
npm test
npm run dev
```

如需本地手动触发一次 Cron 任务：

```bash
npx wrangler dev --test-scheduled
curl "http://localhost:8787/__scheduled?cron=0+0+*+*+*"
```

## 调整早间定时扫描时间

在 [wrangler.toml](wrangler.toml) 中修改 `[triggers].crons`（使用 **UTC** 时区）：

- 北京时间 `08:00` → `"0 0 * * *"`（默认）
- 北京时间 `07:00` → `"0 23 * * *"`
- 北京时间 `09:00` → `"0 1 * * *"`
