# CreatorFans 自动录播（单账号）

自动检测 CreatorFans 主播开播 → GitHub Actions 云端录制（Playwright 整页录屏 + 页面内取音）→ 合成 H.264/AAC → 音量检查（静音丢弃）→ 上传 Telegram 群。

- 使用说明：`长期使用说明.md`（本地 `D:\lubo\creatorfans\`）
- 主循环：`watchdog.js`（每 8 秒查 `/public/live_stream_slots`，TG bot 命令/按钮，置顶清单）
- 录制：`record.js` + `recorder.js`
- 工作流：`.github/workflows/record.yml`、`watchdog.yml`、`watchdog-guard.yml`、`cookie-check.yml`、`tg-setup.yml`
- 配置：`streamers.json`（longTerm / temp），可在 TG 群发主播链接自动修改

Secrets：`CF_COOKIES`、`GH_PAT`、`TG_BOT_TOKEN`、`TG_CHAT_ID`
