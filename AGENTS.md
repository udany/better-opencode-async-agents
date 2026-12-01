
## Important Documentation References

The following documentation files from `@docs/` are particularly important for understanding and working with this project:

### Core Development Documents (MUST READ if you need to develop plugins!)
- **`sdk.mdx`** - Software Development Kit documentation, essential for understanding the development framework and APIs
- **`server.mdx`** - Server architecture and configuration, critical for backend development and deployment
- **`tools.mdx`** - Available tools and utilities, important for development workflow and automation
- **`custom-tools.mdx`** - Custom tool development and integration, key for extending functionality

These documents should be referenced frequently when:
- Setting up development environment
- Understanding project architecture
- Extending or modifying functionality
- Troubleshooting issues
- Planning new features

All documentation files are sourced from: `https://github.com/anomalyco/opencode/tree/dev/packages/web/src/content/docs`

* Using ToDo tool is ESSENTIAL!!!

## Development Constraints

### One instance per directory, and only that instance announces
**Measured 2026-11-30 and 2026-12-01**: one OpenCode process serves several directories and sets the plugin up once per directory, and it delivers **every** session event to **all** of those instances. A single turn was therefore announced three times within 1 ms — the parent holding sessions in `E:\Dev\udany-karaoke`, `C:\Users\UDany` and `E:\Obsidian\Pythia` gave three instances one event each, and each resolved the task from the shared task file and notified.

Two rules keep it to one notice:

- `src/instance-registry.ts` keeps one instance per directory on `globalThis`, because a module-level variable is reset by exactly the event that creates the duplicate. A second `setup` for a directory stops the first instance's server and manager before taking over.
- A task records the `directory` that launched it, and an event is only acted on by the instance that owns that directory (`resolveEventTask`). A record without a directory is matched through its parent session's directory; when the owner cannot be established the event is ignored, because a missing notice is recoverable and a duplicate is not.

Splitting the work this way matters: the first rule removes two instances for one directory, the second removes one instance speaking for another directory's task. Either alone leaves duplicates.

A duplicate already alive when a new build loads was registered by the old code and cannot be stopped from inside; one process restart clears it.

### A rebuild can reload a running plugin
**Measured 2026-11-28**: after `bun run build`, a running OpenCode 2 instance can dispose the plugin and set it up again in the same process — the trace showed `events.subscription.disposed`, `plugin.setup` and `manager.constructed` within 2 ms, no restart, same pid. The same build in a second instance produced no reload, so the trigger is not established; do not rely on either behaviour.

Two consequences, both true whether or not a reload fires:

- **A new manager starts with an empty task list**, so a child that was already running is unknown to it. Tasks are reloaded from disk when an event or a tool names them (`resolveTask` in `events.ts`), which is why a child launched before a rebuild still reaches its parent when it finishes.
- **The running code is whatever `dist/` holds at that moment.** `dist/` is gitignored, so a source fix that was never rebuilt is invisible at runtime and keeps behaving like the old code. `bun run build` also writes `dist/build-info.json`, and the plugin prints it at setup:

```
[bgagent] better-opencode-async-agents@0.10.0 08775da built 2026-11-28T21:37:08.608Z
```

If that line names an older commit than the fix you are testing, the fix is not running. Read it in the server log (`opencode serve --print-logs`) rather than assuming.

Steps to test plugin changes:
1. Make code changes
2. Run `bun run build`
3. Check the plugin's setup line names the build you just made
4. Test the updated functionality

### Verifying that a parent is notified
`bun scripts/verify-notifications.mjs [smoke|wipe|steer]` boots its own `opencode serve` in `.temp/lab` with its own task file, runs small agents against it and checks the parent conversation for the notice. It exits non-zero on failure and leaves `trace.jsonl` beside the log. Run it after any change to completion, notification or session-deletion handling.

### What the plugin host does not provide
Two facts cost a day of blindness, and both are invisible until measured:

- **No synchronous `node:fs`.** `appendFileSync` and `writeFileSync` are `undefined` inside the plugin host; a write that depends on them fails silently. `Bun.write(fullPath, content)` works.
- **`console.warn` is dropped.** `console.log` reaches the server log (`opencode serve --print-logs`), `console.warn` does not — so a failure reported with `warn` looks like a failure that never happened.

### Tracing a run
Set `BGAGENT_TRACE` to a file path and the plugin records one JSON line per lifecycle event: subscription start and end, every event received, the task lookup and its result, the outcome it classified, the notification decision and its reason, and every place tasks are dropped. `BGAGENT_STORAGE_DIR` moves the task records somewhere else, which is how a test run avoids the user's real tasks.

<!--MRP-META-PROMPT-->
## MRP (Model Routine Protocol)

This project uses MRP to manage repeatable agent routines. Before writing a script from scratch, check `mrp list` for existing routines.

**When to use MRP:**
- You're about to run a build, test, lint, or deploy step -> check `mrp list` first
- You've run the same command 2+ times this session -> create a routine with `mrp create`
- A routine failed -> review the output, then judge with `mrp judge`
- You need to modify a routine's script -> edit the file directly, then `mrp edit <id> --commit`

**Quick reference:**
```
mrp list                        - see available routines
mrp run <id>                    - execute a routine
mrp judge <id> "<run_id>" --status success|failure|partial --reason "..."
mrp show <id>                   - view details and run history
mrp create --name <n> --goal "<g>" --non-goals "<ng>" --success-criteria "<id:text>"
mrp --help                      - all commands
```
<!-- Generated by MRP CLI. Do not edit this section - it will be overwritten by mrp update. -->
<!--/MRP-META-PROMPT-->
