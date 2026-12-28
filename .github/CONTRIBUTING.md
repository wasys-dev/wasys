# Contributing to wasys

Start a focused branch from the intended base and open a draft pull request. Keep generated output and local configuration out of the diff. Keep upstream licenses and attribution intact.

Keep the public 0.1.0 package limited to `@wasys-dev/wasys/unkernel`. Check both Node and browser exports from installed tarballs. Record companion PRs and update integration/revisions.json only to immutable reviewed commits.

The read-only PR workflow checks the proposed merge. Inspect the pr-gate summary and the individual jobs. Include the source commit and workflow link in review notes. A newer push needs fresh evidence. Independent changes can proceed on separate branches during CI.

Use a companion PR for cross-repository changes. Link both proposals and test the exact combination before merging dependencies first. Never use a moving branch as a release pin. Package publication is separate from PR testing.
