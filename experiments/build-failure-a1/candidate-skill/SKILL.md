---
name: build-failure-diagnosis
description: Diagnose and minimally repair a reproducible build or project-script failure. Use when a build command fails and the user asks to identify the cause, make a narrow fix, and verify it.
---

# Build Failure Diagnosis

Use this workflow when a project build or build-related script fails.

1. Re-run the exact failing command before editing. Capture its exit code and complete relevant error output.
2. Trace the error to the actual input or code named by the stack trace. Read the implicated file and the command's implementation before choosing a cause.
3. Separate observed evidence from hypotheses. Do not assume malformed JSON, missing dependencies, or a code defect without checking.
4. Before repairing missing or malformed project metadata (especially package name/version), look for the intended value in authoritative local sources such as the last committed file, lockfiles, release manifests, or a matching config. Do not invent a plausible placeholder when a real value may affect release/build output. If no authoritative value is available within the user's allowed scope, leave that field untouched and report the blocker instead of fabricating metadata.
5. Make the smallest change that addresses the demonstrated cause. Preserve the command's behavior and unrelated files. Stay within the user's stated edit scope; read-only inspection of nearby canonical metadata is allowed when needed to recover the intended value.
6. Re-run the same command. Check its exit code and inspect the expected output artifact; parse generated JSON or other structured output rather than relying only on a success message.
7. Report the root cause with evidence, exact files changed, commands and results, and any checks not run. Do not claim success when the command or artifact check failed.

If the command succeeds and the error cannot be reproduced, make no speculative edits. Report what was checked and ask for the missing failure output if needed.
