# open-slide — Agent Guide

You are authoring **slides** in this repo. Every slide is arbitrary React code that you write.

## Repo → Deck（本 workspace 的用途）

把任一 repo 分析成一份「不幻覺、只基於程式碼」的簡報，用全域 `/explain-repo` skill：

```
/explain-repo ../some-project                       # 本地路徑
/explain-repo https://github.com/owner/repo         # GitHub（遠端讀，不 clone）
/explain-repo owner/repo                             # 同上簡寫
/explain-repo                                        # 不帶參數 = 當前目錄
```

skill 會：(1) 分析 README / manifest / 目錄樹 / 進入點，(2) 生成 `slides/<repo-id>/index.tsx`（約 8 頁）。
之後 `npm run dev`，首頁點該 deck 即可播放。私有 GitHub repo 需 `GITHUB_TOKEN`。

也可從終端機直接跑（底層呼叫 `claude -p` headless，需已安裝並登入 Claude CLI）：

```
npm run explain                 # 分析當前目錄
npm run explain -- owner/repo   # 指定 repo（注意 --）
node scripts/explain.mjs ../x   # 等價，免 --
```

## Hard rules

- Put your slide under `slides/<kebab-case-id>/`.
- The entry is `slides/<id>/index.tsx`.
- Put slide-specific images/videos/fonts under `slides/<id>/assets/`. For assets reused across decks or themes (logos, avatars), use the global `assets/` folder and import via `@assets/...`.
- Do **not** touch `package.json`, `open-slide.config.ts`, or other slides.
- Do not add dependencies. Use only `react` and standard web APIs.

## Which skill to use

- **Drafting a new deck** — use the `create-slide` skill. It walks through scoping questions, structure, and hand-off.
- **Applying inspector comments** (`@slide-comment` markers in a page) — use the `apply-comments` skill.
- **Creating or extracting a theme** — use the `create-theme` skill. Themes live as markdown under `themes/<id>.md` and are read by `create-slide` before authoring.
- **Resolving "this page" / "this element"** — when the user references the current slide or selection without naming it, consult the `current-slide` skill. It reads the dev server's `node_modules/.open-slide/current.json` to find which slide, page, and inspector-picked element they mean.
- **Any other slide edit** — read the `slide-authoring` skill before writing. It is the technical reference for everything inside `slides/<id>/`: file contract, the 1920×1080 canvas, type scale, palette, layout, assets, self-review checklist, and anti-patterns. `create-slide` and `apply-comments` both defer to it for the *how*.

Keep this file short: hard rules only. All deeper guidance lives in the skills above.

## Updating skills

The skills above are managed by `@open-slide/core`. Do not edit them in place. To pull the latest versions:

```
pnpm up @open-slide/core
pnpm sync:skills
```

`pnpm dev` will also detect drift on startup and offer to sync. `pnpm sync:skills --dry-run` (via `pnpm exec open-slide sync:skills --dry-run`) previews changes without writing.
