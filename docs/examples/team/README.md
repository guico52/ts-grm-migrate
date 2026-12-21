# Central generation with SQLite

In a fresh npm workspace copy these files to the root, install ts-grm-migrate, @ts-grm/core and better-sqlite3, and commit the lockfile. Run `SOURCE_SHA=$(git rev-parse HEAD) sh demo.sh` on a trusted, clean checkout with no history. It generates the first checkpoint twice in isolation, replays it, checks the source and writes a verified plan. The source revision is supplied by the caller. For subsequent changes replace root with the protected baseline from `tgm central-history --json`. Keep each generated directory intact.

Copy one YAML sample into your CI configuration and set TGM_BASELINE from the protected history. The checks expect the generation job to have already added the proposed migration. The report contains statement classes, lines and risk levels when the model differs. Use a disposable worker without deployment credentials because model imports execute project code. Serialize publication with the publisher API and recheck the head before updating the protected branch.

The optional pre-push script checks the working tree and never edits Git. Install it only in a consumer repository without an existing hook, or call it from your existing hook. It cannot enforce which commit is pushed. CI checks the actual checkout. Git handles source conflicts.

Use post-merge as an optional reminder after pulling. It also works as post-rewrite or post-checkout and never imports new code.
