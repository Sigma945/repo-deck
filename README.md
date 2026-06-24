# RepoDeck

把任一 repo 分析成一份「**不幻覺、只基於程式碼**」的簡報，並用 [open-slide](https://github.com/1weiho/open-slide) 渲染播放。

RepoDeck 本身**就是**一個 open-slide workspace（根目錄即 workspace），在上面補了「repo 分析 + 操作介面」這一層：一個全域 Claude Code skill（`/explain-repo`）、一個 CLI 包裝、一個零依賴的本地 Web GUI。

---

## 它做什麼

餵一個 repo（本地路徑或 GitHub），它會：

1. 分析 `README` / 套件 manifest（`package.json`、`pyproject.toml`…）/ 目錄樹 / 進入點。
2. 產生一份約 8 頁的簡報 `slides/<repo-id>/index.tsx`（標題頁 + 6 個固定段落：這是什麼 / 解決的問題 / 主要功能 / 架構 / 技術棧 / 如何使用）。
3. 每一句話都以程式碼/檔案裡的事實為依據；沒有證據的段落寫「資訊不足」，**不臆測、不幻覺**。

產物就是一個自包含的 `index.tsx`（所有頁面、文字、版面都在裡面），用 open-slide 播放。

---

## 需求

- **Node.js**（18+）
- **Claude Code CLI** 已安裝並登入 —— 這是分析引擎（底層呼叫 `claude -p` headless）。
- 平台：以 **Windows** 為主（GUI 的資料夾選擇、行程管理用 PowerShell）。其他平台可跑 CLI 與 dev server。
- 私有 GitHub repo 需設 `GITHUB_TOKEN`。

## 安裝

```bash
npm install
```

（要在任何目錄都能用全域 `explain-repo` 指令的話：`npm link`。）

---

## 用法一：GUI（推薦）

```bash
npm run gui          # 或在 Windows 雙擊 start-gui.cmd
```

開啟 <http://localhost:8088/>，提供：

- **分析並生成 Deck**：輸入遠端 repo（GitHub URL 或 `owner/repo`）或本地絕對路徑（可用「瀏覽…」開原生資料夾選擇視窗），即時串流分析進度，可勾選「完成後自動彈出簡報」。
- **開啟現有 Deck**：下拉選 deck → 啟動 dev server 並開該頁。按鈕是 toggle：
  - 同一個 deck 再點 → **關閉** 背景 dev server。
  - 換選別的 deck 再點 → 沿用同一個 server，直接開新 deck。
  - 勾「**區網分享**」→ 以 `--host` 啟動，產生同網路同事可開的連結。
- **刪除 Deck**：移除 `slides/<id>/`。
- **Token 監控儀錶板**：上次執行時長 / token / 本次 GUI 累計成本，以及 Session（5h）與 Weekly 用量 %（與 Claude Code `/usage` 同來源）。

## 用法二：CLI

```bash
npm run explain                 # 分析當前目錄
npm run explain -- owner/repo   # 指定 GitHub repo（注意 --）
node scripts/explain.mjs ../some-project   # 本地路徑，免 --
explain-repo https://github.com/owner/repo # 全域指令（需先 npm link）
```

無論 cwd 在哪，deck 一律產到此 workspace 的 `slides/` 底下。

## 用法三：直接在 Claude Code 裡

```
/explain-repo ../some-project
/explain-repo https://github.com/owner/repo
/explain-repo owner/repo
/explain-repo                    # 不帶參數 = 當前目錄
```

---

## 播放與分享

```bash
npm run dev                 # 啟動 dev server（localhost）
npm run dev -- --host       # 綁 0.0.0.0，同網路同事可連（會印出 Network 網址）
npm run build               # 打包成可部署的靜態檔
npm run preview             # 預覽打包結果
```

播放操作：方向鍵 / PageUp / PageDown 翻頁；`F` 進全螢幕，Esc 離開。

---

## 專案結構

```
scripts/explain.mjs     # CLI：包 `claude -p` headless，串流 stream-json 進度
scripts/gui.mjs         # 本地 Web GUI（純 Node 內建模組，零依賴，port 8088）
slides/<id>/index.tsx   # 每個 deck 一個自包含 React 檔（分析輸出，已被 .gitignore）
slides/getting-started/ # open-slide 內建範例 deck
assets/                 # 跨 deck 共用資產（GUI favicon 等）
CLAUDE.md / AGENTS.md   # 代理人指南與硬規則
docs/PROGRESS.md        # 進度紀錄、踩過的雷、待辦
```

> 分析輸出的 deck（`slides/<repo-id>/`）已在 `.gitignore` 排除，不會進版控；只有內建的 `getting-started` 範例會保留。

---

## 成本說明

分析用的 headless session 使用 Claude Code 的預設模型（Opus 4.8）。小專案實測約數十萬 token、不到 $1。要省成本可在 `scripts/explain.mjs` 設定較便宜的模型 —— 細節與槓桿見 `docs/PROGRESS.md`。

## 致謝

渲染、播放、匯出皆由 [open-slide](https://github.com/1weiho/open-slide)（`@open-slide/core`）負責；RepoDeck 只加上 repo 分析與操作介面這層。
