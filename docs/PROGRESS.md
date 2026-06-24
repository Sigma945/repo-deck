# RepoDeck — 進度紀錄

最後更新：2026-06-18

## 這是什麼

把任一 repo 分析成「不幻覺、只基於程式碼」的簡報，用
[open-slide](https://github.com/1weiho/open-slide) 渲染播放。RepoDeck 本身**就是**
一個 open-slide workspace（根目錄即 workspace），只補了「repo 分析 + 操作介面」這層。

## 已完成

- **`/explain-repo` skill**（全域，`~/.claude/skills/explain-repo/SKILL.md`）
  分析 README / manifest / 目錄樹 / 進入點 → 生成 `slides/<id>/index.tsx`。
  本地路徑直接讀；GitHub 用 `curl` 遠端讀（不 clone）。
- **CLI 入口**
  - `scripts/explain.mjs`：包 `claude -p` headless 呼叫，串流進度（stream-json）。
  - `npm run explain` / `node scripts/explain.mjs <target>`
  - 全域指令 `explain-repo <target>`（`npm link`，`bin` 在 package.json）——
    無論 cwd 在哪，deck 一律產到此 workspace。
- **GUI**（`scripts/gui.mjs`，純 Node 內建模組，零依賴）
  - 啟動：`npm run gui` 或雙擊 `start-gui.cmd` → http://localhost:8088/
  - 遠端 / 本地輸入框（互斥 + 快速清除 ×）
  - ☑ 完成後自動彈出簡報
  - 分析並生成（即時串流 log）
  - 開啟現有 Deck（下拉 + 開啟鈕 → `npm run dev` 並開該 deck）
  - 刪除 Deck（確認 dialog → 刪 `slides/<id>/`）
- **dev server 生命週期**：同時只會有一個；GUI 啟動時自動回收上一輪殘留的
  dev（按命令列比對，非 pid），所以不會累積。
- **GUI favicon**：`assets/favicon.png`，由 `/favicon.png` route 提供。
- **本地路徑「瀏覽…」按鈕**：`/api/pick-folder` → Windows WinForms FolderBrowserDialog，
  回傳絕對路徑填入輸入框（Windows-only）。
  - **踩過的雷**：`ShowDialog()` 不給 owner 會開在瀏覽器**下一層**（看似沒反應，其實 Alt+Tab
    找得到）→ 需建一個 TopMost owner form 當 `ShowDialog($owner)` 的 owner 強制浮到最上層。
    且 pickFolder 必須用 async `spawn`（非 `spawnSync`）——對話框會卡到使用者選完，
    `spawnSync` 會凍住整個單執行緒 server。
- **Token 監控儀錶板**：
  - `explain.mjs` 在 result event 印 `[metrics] duration_ms / tokens / cost_usd`。
  - GUI `/api/explain` 掃描該行累加；`/api/usage` 回傳本次 GUI 累計 + weekly。
  - 上次執行時長 / 上次 token / GUI 累計（tok + $ + 次數）+ Session% / Weekly% 進度條 + 重置時間。
  - **Session% / Weekly% = 與 `/usage` 相同的即時用量**：發一個 1-token haiku `/v1/messages`
    探測呼叫，讀回應 header `anthropic-ratelimit-unified-{5h,7d}-utilization`（0..1）與
    `-reset`（unix 秒）。OAuth token 取自 `~/.claude/.credentials.json`，需 header
    `anthropic-beta: oauth-2025-04-20`。on-demand（開頁 + 跑完）不輪詢。
  - **踩過的雷**：`claude` 無 `usage` 子命令、`/usage` 只在 TUI 即時抓、`stats-cache.json`
    只有用量無上限且含 cache_read 嚴重灌水 → 一度用自訂預算估 %，與 /usage 對不上而作廢。
    Windows curl 對 POST 會卡 schannel TLS renegotiation（HTTP 000）→ 改用 node 內建 fetch。
  - **探測模型固定用 Haiku（claude-haiku-4-5），不要改 Sonnet**：
    - 訂閱方案的 weekly quota 是分桶的：「All models」（Opus 會吃這個）與「Sonnet only」
      （獨立額外配額）。理論上拿 Sonnet 探測可避免吃 All-models 配額、保留 Opus 額度。
    - **但實測：此 OAuth token 打 Sonnet 一律回 429（rate_limit_error）且不帶任何
      `anthropic-ratelimit-*` header**（連測三次皆然；Haiku 同時都回 200 帶 header）。
      429 沒有 utilization header → 根本讀不到用量。推測訂閱的 OAuth inference 路徑對
      Sonnet 有不同的閘控。
    - 結論：只有 Haiku 穩定回 200 + header；且讀的是 `unified-{5h,7d}`（= 「All models」
      數字，正是儀錶板要顯示的）。探測 ~9 tokens 可忽略；5h 數字跳動主要來自本次對話的
      Opus 工作量，不是探測本身。**維持 Haiku。**

## 已知的 Windows 眉角（都已在程式碼註解）

- `spawn` 用 `shell:true` 時要傳**單一字串命令**，否則參數被 cmd 依空白重拆。
- `claude -p` headless 需 `--permission-mode bypassPermissions`，否則卡在權限批准。
- open-slide dev 印的網址數字被 ANSI 碼包住，比對前要去碼。
- 重啟 server 前，舊的 node 子行程只能 `taskkill /F`（graceful 會被拒）。

## 想做但還沒做（下次接續）

- **降低分析成本（Claude 模型優化）** — 真的要省時再做：
  - 現況：`explain.mjs:36` 的 `claude -p` **沒帶 `--model` / `--effort`** → 用預設
    Opus 4.8（$5 in / $25 out）+ high effort + adaptive thinking。實測 travel_book
    小專案 = 376.5k tok / **$0.79**。
  - 成本落點：376.5k 大多是 cache_read（便宜）；多出來的 $ 集中在 **輸出**（8 個 TSX +
    thinking，按 $25/Mtok）與 **新鮮輸入**（第一次載入的 slide-authoring 參考文件 +
    檔案 + CLAUDE.md，按 $5–6.25/Mtok）。成本不是來自「讀 repo」，而是「用 Opus 高
    effort 寫 8 頁 TSX + 載入排版參考」。
  - 槓桿（依影響排序）：
    1. **釘便宜模型**（最大）：`explain.mjs` 加 `--model claude-sonnet-4-6`（−40% 輸出）
       或 `claude-haiku-4-5`（−80% 輸出，讀+摘要+樣板生成很可能夠）。建議做成
       `EXPLAIN_MODEL` env 覆寫、預設 Sonnet，方便 A/B。
       ⚠️ 先實測：裸 OAuth `/v1/messages` 打 Sonnet 會 429；但 `claude -p --model` 走
       Claude Code 訂閱路由（同 `/model`），通常 OK——動手前先跑一次確認不會 429。
    2. **降 effort**：預設 high 的 thinking token 按輸出價算；降 medium/low 可省。需先確認
       `claude` CLI 暴露的旗標名稱。
    3. 減少載入的參考文件：槓桿小，且 slide-authoring 是 `@open-slide/core` 全域 skill，
       會被 sync 覆蓋，不建議動。
