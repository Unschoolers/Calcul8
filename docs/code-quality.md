# Code quality

ESLint is the CI authority for JavaScript, TypeScript and Vue production code.
SonarJS adds maintainability checks without requiring a SonarQube account.
The recommended SonarQube for IDE extension (formerly SonarLint) provides
editor feedback; its full ruleset is not the CI ruleset.

## Thresholds

| Rule | Limit | Severity |
| --- | --- | --- |
| Cyclomatic complexity | 20 per function | Warning (temporary) |
| Cognitive complexity | 15 per function | Warning |
| Source lines per file | 1,000 | Warning |
| Source lines per function | 100 | Warning |
| Nested blocks | 4 | Warning |
| Function parameters | 5 | Warning |
| Unused variables/parameters (JavaScript) | 0 | Error |
| Unused variables/parameters (TypeScript/Vue) | 0 | Warning (temporary) |
| Explicit any | 0 | Warning |
| Identical conditions | 0 | Error |
| Empty catch blocks | 0 | Error |
| Unused suppression directives | 0 | Error |

Line budgets omit blank lines and comments. Vue essential and TypeScript
recommended rules also apply. Do not add blanket disables or hide errors.
When a genuine exception is justified, document the rationale for review.

## Scope and execution

Run `npm run lint:install` once, then `npm run lint` from the repository root.
The dedicated GitHub Actions job runs the same checks, reports errors as
failures, and retains its report. Existing web/API/realtime checks stay intact.
During the initial rollout, cyclomatic complexity and TypeScript unused-variable
findings are temporarily non-blocking. The limits and reporting remain unchanged.
The last strict audit identified 80 complexity violations and 9 TypeScript
unused-variable findings. Resolve this debt in domain-focused follow-up changes,
then restore both rules to error severity. Other lint errors remain blocking.
Warnings are not a reason to bypass application CI or other required checks.

Tests, fixtures, mocks, third-party code, generated contracts and build outputs
are excluded from lint, not from existing verification or security checks.
The handwritten shared TypeScript contracts remain in scope. Android native
code retains its existing Android lint workflow.

The lint dependencies are isolated to avoid changing application dependency
resolution. The lint lockfile is committed. Both local installation and CI use npm ci for reproducible dependency resolution.

## Rollout

Keep the repository-wide quality rollout in one draft pull request targeting
`main`, with incremental, domain-focused commits. Verify the complete diff
against `main` using application CI and the lint audit. Do not merge while
required checks fail; preserve existing tests and avoid mechanical method
splitting or suppressions that merely hide violations.
