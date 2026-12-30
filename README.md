<p align="center"><img src="assets/oppi-logo.svg" alt="oppi logo" width="160"></p>

# oppi

oppi is [Pi](https://github.com/earendil-works/pi) 1.2.0 plus one Pi extension (`extension/oppi.ts`). The extension
replaces Pi's four tools and adds five notes to Pi's prompt. Each change comes from a finding in the Harness Leaderboard
trajectories. Pi is installed exactly as the leaderboard installs it, from the same lockfile (`lock/`).

The model, compaction, reasoning replay, sessions and JSON output all stay Pi's. On the leaderboard, Pi is
already among the cheapest harnesses and replays reasoning, so oppi starts from it and changes only the tools
and the prompt.

## What changes, and why

| finding (leaderboard trajectories) | Pi 1.2.0 | oppi |
|---|---|---|
| Harnesses that kill background processes fail service tasks: openclaw passes 0–6% vs 45–87% for other harnesses; deepseek-harness `nohup` 2/49 vs `setsid` 19/20 | On timeout, kills the whole process group, background jobs included. A server started with `&` and no redirect dies of SIGPIPE once the call returns (tests: `bg_server_no_redirect`, `timeout_keeps_bg`) | Output goes to a file, not a pipe. A command that runs past the timeout is not stopped: the call returns its log path and the command keeps running, so the work is not lost (test: `timeout_continues`). An abort stops the foreground: SIGINT to the group, which background jobs ignore, then SIGKILL to what is left. Servers survive in both tests |
| Commands with no time limit eat the budget: one pi `tesseract` call used 1,641 of 1,800 s | No default timeout | 300 s default (`OPPI_BASH_TIMEOUT`), stated in the tool description and the prompt. At the timeout the call returns the log path and the command keeps running in the background, so the timeout does not restart the work; the result says how to poll the log and how to stop it. A command is stopped at 2 × the timeout (never less than the default), so a dead loop cannot run forever; the background jobs it started survive (tests: `timeout_continues`, `timeout_cap`) |
| Truncation side matters: last error in the tail in 66% of long outputs, first error in the head in 33% | Keeps only the last 2,000 lines / 50 KB | Keeps 1/3 head and 2/3 tail of 12,000 chars, cut on line boundaries. The marker gives counts, the saved full-output path, and `grep -n` / `sed -n` hints |
| Progress bars waste tokens | Every `\r` frame is kept | Each line keeps only the text after its last `\r` |
| Images without filenames make the model guess which image is which | `Read image file [image/png]` | `Image /app/chart.png [image/png]` |
| A bare "success" after an edit leads to re-reads (15–27% vs 9–12% when a diff is returned) | `Successfully replaced 2 block(s) in m.py.` | The new lines with their new-file line numbers and one context line (capped at 800 chars, `OPPI_EDIT_SNIPPET_CHARS`) |
| Edits failed more often than with other harnesses, mostly on indentation; pi names only the first missing edit | pi's error names the first miss only | Every edit whose oldText is not in the file is named, with the closest lines in the file and their line numbers; the error says the file is unchanged |
| More `cat`/`sed` reads and one tool call per model call: extra turns | pi's prompt steers reads to its read tool | The prompt asks for the read tool over whole sections, independent calls in one response, and long jobs, tests and builds in the background (nohup), so a command never waits out the timeout |
| Multi-edit saves calls (pi and openclaw ≈1.6 edits per call) | `edits[]` | Kept, with a shorter schema and a prompt line asking for one call per file |
| Silent or vague argument errors (qwen-code `read_file {"path"}` → `""`) | Rejects `file_path`, `cmd`, `old_string`, `timeoutSeconds` (ignored silently) | Accepts these aliases. A missing argument is reported with every parameter the tool takes |
| Fixed overhead per call drives cost (pi 2.0k tokens vs 5.6–21.8k) | System prompt + tools ≈ 1,480 tokens (includes a Pi-documentation block) | The prompt stays Pi's: preamble, tool list, the guidelines of every loaded extension, docs, AGENTS.md, `<skills>`, cwd. oppi adds five note lines (≈140 tokens) as the `addendum` section. An earlier draft replaced the whole prompt to reach ≈820 tokens, but a returned `systemPrompt` drops every section, the skills list included, so oppi keeps Pi's |
| Instructions that override the task (kimi-code's date reminder) | — | The prompt says to prefer the task's own facts (dates, versions, paths, data). No date injection, no web tools |
| Persona chatter or questions to a user who isn't there | — | "No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary." |
| A run that ends on a failed or truncated request settles and waits for the user, ending the task mid-work | Settles after its retries (or after the one compact-and-retry on a length stop); no further continuation | At the `agent_before_settle` boundary, oppi asks for one more request when the last assistant message stopped with "error" or "length", with a custom message explaining what happened. The stop reason comes from `turn_end`, because Pi omits a failed attempt from the projection. Bounded per user turn (`OPPI_MAX_AUTO_CONTINUE`, default 3); an abort and a context overflow error are never continued. A run that ends on a tool result, with no reply at all (session 01a2c59e: 3 minutes of silence after a tool result, then a manual `/continue`), is continued too: the projection tail is a tool result, so the next request never came back |
| A model in a loop runs the same tool call again and again: session 01a2baa0 ran the same three greps for 476 turns (2 h) until the user asked "are you in dead loop?" | No loop detection; the user has to stop it | A call whose arguments and result are already in the last 24 calls gave nothing new. When 4 calls in a row do that, the result carries a note; from 6, oppi sends a steering message that names the call and says it is a loop, then at each doubling. A new result breaks the run, so a repeat between progress is not a loop. A bash command with `sleep` in it is a poll: 8 and 16 (test: `loop_steer`) |
| A reasoning model ends the turn on thinking only: no text and no tool call, so the run settles mid-work | Settles; the user has to type `/continue` | Same boundary: a `stop` with no text block and no tool call is continued with "Your last reply had no text and no tool call." (33 such stops in 30 days on this machine, 29 of them followed by a manual `/continue`) |
| Tools the model doesn't have (codex `apply_patch`) | Prompt says "you may have access to other custom tools" | Pi builds the tool list from the tools the session selected (the four, plus any extension tool); oppi adds no tools of its own |
| Streamed tool updates can blow the sandbox's 64 MiB output cap (the leaderboard's oh-my-pi note) | `tool_execution_update` events on every output chunk | No streamed updates |

Kept from Pi: the prompt (preamble, tool list, extension guidelines, docs, AGENTS.md, skills, cwd),
reasoning replay (never dropped), sessions and compaction, the read tool's limits and its
text-only notice (`[Current model does not support images…]`), and the edit matching and errors.

## Use

```bash
cd lock && npm ci --ignore-scripts && cd ..     # Pi 1.2.0 from the leaderboard's lockfile
bin/oppi --print "fix the failing test"         # any pi flag works; it is pi --extension extension/oppi.ts
```

### As a Pi package

oppi is also a Pi package (`package.json`, `pi.extensions`), so an existing Pi install can load it:

```bash
pi -e git:github.com/huggingface/oppy           # one run, nothing saved
pi install --local git:github.com/huggingface/oppy@v0.1.0   # this project only (.pi/settings.json)
pi install npm:@huggingface/oppi@0.1.0          # once published: npm publish --access public
```

oppi replaces Pi's tools and adds notes to Pi's prompt, so a personal (global) `pi install` changes every Pi session;
prefer `-e` or `--local`. Pi's own packages are `peerDependencies` (`"*"`): Pi provides them to extensions.

Settings (environment): `OPPI_BASH_TIMEOUT` (seconds, default 300), `OPPI_MAX_OUTPUT_CHARS` (default 12000), `OPPI_EDIT_SNIPPET_CHARS` (default 800),
`OPPI_OUTPUT_DIR` (default `/tmp/oppi-output`), `OPPI_MAX_AUTO_CONTINUE` (auto-continuations per user turn after a
failed or truncated run, default 3).

### Harbor

```bash
PYTHONPATH=/path/to/oppi harbor run --agent-import-path oppi_harbor:Oppi -m openai/<model> \
  --ak model_api=openai-completions --ae OPENAI_BASE_URL=... --ae OPENAI_API_KEY=... -p <tasks>
```

`oppi_harbor:Oppi` is Harbor's Pi adapter with the lockfile install and the extension.
`oppi_harbor:PiLocked` is the same install without the extension, the baseline used in the tests.
`HLB_CONTEXT_WINDOW`, `HLB_MAX_OUTPUT_TOKENS` and `HLB_INPUT_MODALITIES` (agent env) set the model entry,
as on the leaderboard.

### Harness Leaderboard

`integrations/hlb/oppi.patch` registers oppi as a hidden harness (`released: false`):
- `hlb/data/oppi.ts`: the extension.
- `HFOppi` in `hlb/harbor_ext/agents.py`: `HFPi`, plus the upload and `--extension`.
- `"oppi": _pi` in `hlb/wiring.py`.
- Entries in `harnesses.json` and `harness_settings.json`, the regenerated `docs/harness-settings.md`, and oppi added to the harness tests.

The leaderboard's own tests pass with the patch applied. See `integrations/hlb/README.md`.

## Tests

- `tests/scenarios.py`: drives the same scripted tool calls through pi and oppi in a Linux container
  (`tests/docker/Dockerfile`, Pi from the lock) against `tests/mock_llm.py`, and prints what the model saw.
- `tests/harbor/`: Harbor job configs for pi vs oppi on TB-Lite tasks against a local model, plus results.
