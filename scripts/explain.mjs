#!/usr/bin/env node
// Wrapper: turn `explain-repo <repo>` into a headless Claude call that ALWAYS
// generates the deck into the RepoDeck open-slide workspace, regardless of cwd.
// The repo target (path / GitHub URL / owner/repo) is optional; default = cwd.
// Requires the `claude` CLI installed and authenticated — that's the analysis engine.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Workspace = the dir containing this script's parent (scripts/ lives in RepoDeck/).
const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const raw = process.argv.slice(2).join(' ').trim();
// A local path (exists on disk relative to where the user ran the command) must be
// absolutized before we chdir into the workspace; remote tokens (URL, owner/repo) pass as-is.
let target = raw;
if (raw && existsSync(resolve(process.cwd(), raw))) {
  target = resolve(process.cwd(), raw);
} else if (!raw) {
  target = process.cwd(); // default: the repo the user is standing in, not the workspace
}
// Headless `claude -p "/explain-repo <arg>"` does NOT reliably pass the arg to the
// skill — it falls back to "current directory". State the target in plain language so
// it can't be missed, while still naming the skill so it triggers.
const prompt = target
  ? `Use the explain-repo skill to analyze this repository and generate the open-slide deck. Target repository: ${target}`
  : `Use the explain-repo skill to analyze the repository in the current directory and generate the open-slide deck.`;

// Build ONE command string. With shell:true, an args array gets re-split by the
// shell on spaces (Windows cmd.exe), so `-p` would only receive the first token —
// quote the prompt ourselves instead. Prompt holds only a repo path/URL, so just
// neutralize any stray double-quote rather than handling full shell escaping.
const safePrompt = prompt.replace(/"/g, "'");
const cmd = `claude --permission-mode bypassPermissions --output-format stream-json --verbose -p "${safePrompt}"`;

// ponytail: EXPLAIN_DRY prints what would run (incl. workspace cwd) — the self-check.
if (process.env.EXPLAIN_DRY) {
  console.log(`cd ${workspace} && ${cmd}`);
  process.exit(0);
}

// --permission-mode bypassPermissions: headless `-p` has no TTY to approve the
//   skill's file reads / curl / slide writes, so without this it hangs on approval.
// stream-json + --verbose: emit progress as it happens instead of only at the end.
// stdin 'ignore': prompt is in argv; a piped-but-empty stdin makes claude block.
const child = spawn(cmd, { stdio: ['ignore', 'pipe', 'inherit'], shell: true, cwd: workspace });

const out = process.stdout;
const brief = (t) => (t.file_path ?? t.command ?? t.url ?? t.path ?? t.pattern ?? '').toString().slice(0, 80);
createInterface({ input: child.stdout }).on('line', (line) => {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === 'assistant') {
    for (const b of ev.message?.content ?? []) {
      if (b.type === 'text' && b.text.trim()) out.write(b.text + '\n');
      else if (b.type === 'tool_use') out.write(`  ● ${b.name} ${brief(b.input ?? {})}\n`);
    }
  } else if (ev.type === 'result') {
    if (ev.result) out.write('\n' + ev.result + '\n');
    // Machine-readable metrics line the GUI scans for. Tokens = every billable
    // bucket (input + output + both cache kinds) so it matches what stats-cache counts.
    const u = ev.usage ?? {};
    const tokens =
      (u.input_tokens ?? 0) + (u.output_tokens ?? 0) +
      (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    out.write(
      `[metrics] duration_ms=${ev.duration_ms ?? 0} tokens=${tokens} ` +
      `cost_usd=${ev.total_cost_usd ?? 0}\n`
    );
  }
});
child.on('close', (code) => process.exit(code ?? 1));
child.on('error', (e) => { console.error(`[spawn error] ${e.message}`); process.exit(1); });
