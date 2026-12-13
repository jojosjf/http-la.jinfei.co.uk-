# Panini checklist 监控

定时打开 <https://www.paniniamerica.net/checklist.html>，逐级读取
Sport → Year → Brand → Program 下拉里的选项，和上次的记录（`state/seen.json`）对比，
出现新的组合就发邮件。由 GitHub Actions 每 6 小时运行一次
（`.github/workflows/checklist-monitor.yml`）。

## 启用步骤

1. 给发信用的 Gmail 开启两步验证，然后在 <https://myaccount.google.com/apppasswords>
   生成一个"应用专用密码"（16 位）。
2. 在 GitHub 仓库 **Settings → Secrets and variables → Actions → New repository secret** 添加：
   - `SMTP_USER`：发信的 Gmail 地址
   - `SMTP_PASS`：上一步的应用专用密码
   - `MAIL_TO`：收信地址（不填则发给 `SMTP_USER` 自己）
3. 把本分支合并到默认分支（定时任务只在默认分支上生效）。
4. 在 **Actions → Panini checklist monitor → Run workflow** 手动跑一次。
   第一次运行会记录当前所有 checklist 作为基准，并发一封"监控已启动"的邮件。

## 可选设置

在 **Settings → Secrets and variables → Actions → Variables** 里添加：

| 变量 | 作用 | 默认 |
|---|---|---|
| `SPORTS` | 只监控部分 Sport，逗号分隔，如 `Basketball,Football` | 全部 |
| `YEARS_PER_SPORT` | 每个 Sport 只看最新的几个年份 | `2` |

检查频率改 workflow 里的 `cron`。

## 本地运行

```bash
cd checklist-monitor
npm ci && npx playwright install chromium
DRY_RUN=1 node monitor.mjs      # 只打印邮件内容，不实际发送
```

运行失败（比如页面改版、读不到下拉数据）时脚本会以非零状态退出，
GitHub 会给仓库所有者发"workflow 失败"的通知邮件，不会悄悄漏报。
