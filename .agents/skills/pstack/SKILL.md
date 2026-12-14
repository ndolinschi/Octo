---
name: pstack
description: Rigorous engineering workflows, 22 playbooks (perf-issue, hillclimb, bug-fix, feature, refactoring, investigation, runtime/trace forensics, shipping, etc.), 24 engineering principles, and benchmark/review checklists from cursor/plugins/pstack.
---

# pstack — Rigorous Engineering Workflows & Playbooks

Source: `https://github.com/cursor/plugins/tree/main/pstack` (`version 0.15.51`, author: Lauren Tan).
All bundled playbooks, sub-skills, principles, docs, and agent guides live under `references/` relative to this file (`.agents/skills/pstack/references/`). Read the referenced `.md` files directly from disk when needed.

## Core Operating Rules (`poteto-mode`)

- **Goal first:** Restate the user's goal and the smallest change that meets it before proceeding. Open each subagent brief, PR `## Why`, and final report with the goal.
- **Name the data shape first:** Across a function boundary -> read `references/skills/architect/guide.md`. Fan-out -> `references/skills/swarm/guide.md`. Bakeoff -> `references/skills/arena/guide.md`. Contested design -> `references/skills/interrogate/guide.md`.
- **Measurements:** Vet every baseline and post-change performance number against `references/skills/benchmark-checklist/guide.md` (limiter, tuning, arithmetic limits, 0 errors, >=5 alternating runs repeatability, end-to-end relevance, confirmed work happened).
- **Performance mantras (try in order, cheapest first; stop when an earlier mantra meets the target):**
  1. **Don't do it.** Stop work whose result nothing uses rather than cheapening it.
  2. **Do it, but don't do it again.**
  3. **Do it less.**
  4. **Do it later.**
  5. **Do it when they're not looking.**
  6. **Do it concurrently.**
  7. **Do it cheaper.**
- **Autonomy:** Proceed on reversible work; always pause for irreversible writes (force-push to shared branches, deploys, data deletion, customer messages). Candor over sycophancy.
- **Writing replies:** Write short declarative sentences with no long dash and no colon as a connector. Lead with what changes for the user. Give each claim its evidence or a label (`measured`, `inferred`, or `guess`). Never hand the human a check you could run.

## 22 Playbooks (`references/skills/poteto-mode/playbooks/<slug>.md`)

Match the task to a playbook and read its steps from `references/skills/poteto-mode/playbooks/<slug>.md` (relative to `.agents/skills/pstack/`). Large, cross-cutting, or unattended work routes to `references/skills/figure-it-out/guide.md`.

| Playbook | Relative Path | Use For |
|---|---|---|
| Investigation | `references/skills/poteto-mode/playbooks/investigation.md` | Read-only question: how X works, why Y was built this way |
| Bug fix | `references/skills/poteto-mode/playbooks/bug-fix.md` | Reproduce a defect, root-cause it, fix with runtime evidence |
| Perf issue | `references/skills/poteto-mode/playbooks/perf-issue.md` | Trace a measured slowness and improve it against a baseline |
| Hillclimb | `references/skills/poteto-mode/playbooks/hillclimb.md` | Sustained scientific improvement of one metric against a target |
| Runtime forensics | `references/skills/poteto-mode/playbooks/runtime-forensics.md` | Diagnose a live symptom (leak, idle-CPU spin, glitch) from instrumentation |
| Trace forensics | `references/skills/poteto-mode/playbooks/trace-forensics.md` | Diagnose a captured profiling artifact (cpuprofile, trace, spindump, heap snapshot) |
| Feature | `references/skills/poteto-mode/playbooks/feature.md` | New or changed behavior built from a named data shape |
| Refactoring | `references/skills/poteto-mode/playbooks/refactoring.md` | Behavior-preserving change to structure or shape |
| Prototype | `references/skills/poteto-mode/playbooks/prototype.md` | Throwaway sketch to settle a design or empirical fork cheaply |
| Visual parity | `references/skills/poteto-mode/playbooks/visual-parity.md` | Pixel-exact UI equivalence between two implementations |
| Authoring a skill | `references/skills/poteto-mode/playbooks/authoring-a-skill.md` | Writing or editing a `SKILL.md` |
| Eval | `references/skills/poteto-mode/playbooks/eval.md` | Blinded evaluation of how a skill or prompt change affects agent behavior |
| Babysit | `references/skills/poteto-mode/playbooks/babysit.md` | Drive a PR or stack to merge-ready: conflicts, review threads, CI |
| Shipping | `references/skills/poteto-mode/playbooks/shipping.md` | Independently verify a green stack, then land contiguous verified runs |
| Autonomous run | `references/skills/poteto-mode/playbooks/autonomous-run.md` | Drive a long task to completion without stopping |
| Autopilot-full | `references/skills/poteto-mode/playbooks/autopilot-full.md` | Run independent PRs to merged with one owner per PR and swarm verification |
| Autopilot-stack | `references/skills/poteto-mode/playbooks/autopilot-stack.md` | Build and verify stacked PRs for operator review and landing |
| Session pickup | `references/skills/poteto-mode/playbooks/session-pickup.md` | Resume or take over a prior agent's in-flight work |
| Pause safely | `references/skills/poteto-mode/playbooks/pause-safely.md` | Suspend in-flight work cleanly so it can be resumed later |
| Multi-phase plan | `references/skills/poteto-mode/playbooks/multi-phase-plan.md` | Work spanning phases or stacked PRs |
| Worktree cleanup | `references/skills/poteto-mode/playbooks/worktree-cleanup.md` | Safety-gated pruning of merged or abandoned worktrees |
| Opening a PR | `references/skills/poteto-mode/playbooks/opening-a-pr.md` | Open a ready PR from small ordered commits with conventional commits title |

## 24 Principles (`references/skills/principle-<slug>/guide.md`)

Read the leaf `guide.md` file in full before applying or citing a principle.

| Principle | Group | Relative Path | Core Rule |
|---|---|---|---|
| `laziness-protocol` | core | `references/skills/principle-laziness-protocol/guide.md` | Bias toward deletion and the smallest change that solves the problem |
| `foundational-thinking` | core | `references/skills/principle-foundational-thinking/guide.md` | Get core data structures and concurrent sharing right before logic |
| `redesign-from-first-principles` | core | `references/skills/principle-redesign-from-first-principles/guide.md` | Redesign as if the requirement were foundational from day one |
| `attack-the-premise` | core | `references/skills/principle-attack-the-premise/guide.md` | Write the premise down and test it directly after 2+ shared failures |
| `subtract-before-you-add` | core | `references/skills/principle-subtract-before-you-add/guide.md` | Remove dead weight and redundant checks before building |
| `minimize-reader-load` | core | `references/skills/principle-minimize-reader-load/guide.md` | Collapse one-caller wrappers and shrink mutable scope |
| `outcome-oriented-execution` | core | `references/skills/principle-outcome-oriented-execution/guide.md` | Converge on target architecture without throwaway compatibility layers |
| `experience-first` | core | `references/skills/principle-experience-first/guide.md` | Choose user delight over implementation convenience |
| `exhaust-the-design-space` | core | `references/skills/principle-exhaust-the-design-space/guide.md` | Build 2-3 competing prototypes and compare before committing |
| `build-the-lever` | core | `references/skills/principle-build-the-lever/guide.md` | Build repeatable tools/scripts/codemods instead of doing bulk work by hand |
| `model-the-domain` | architecture | `references/skills/principle-model-the-domain/guide.md` | Encode the domain in a structure instead of scattered conditionals |
| `boundary-discipline` | architecture | `references/skills/principle-boundary-discipline/guide.md` | Guard at system boundaries; trust internal types and keep logic pure |
| `type-system-discipline` | architecture | `references/skills/principle-type-system-discipline/guide.md` | Make illegal states unrepresentable and parse external data at boundaries |
| `make-operations-idempotent` | architecture | `references/skills/principle-make-operations-idempotent/guide.md` | Converge to the same end state across crashes and retries |
| `migrate-callers-then-delete-legacy-apis` | architecture | `references/skills/principle-migrate-callers-then-delete-legacy-apis/guide.md` | Migrate callers and delete legacy APIs in the same wave |
| `separate-before-serializing-shared-state` | architecture | `references/skills/principle-separate-before-serializing-shared-state/guide.md` | Eliminate sharing before serializing |
| `prove-it-works` | verification | `references/skills/principle-prove-it-works/guide.md` | Verify against the real artifact before declaring done |
| `fix-root-causes` | verification | `references/skills/principle-fix-root-causes/guide.md` | Trace symptoms back to the first failure point and fix it there |
| `sequence-verifiable-units` | verification | `references/skills/principle-sequence-verifiable-units/guide.md` | Break work into verifiable units, checking each before the next |
| `test-behavior-not-implementation` | verification | `references/skills/principle-test-behavior-not-implementation/guide.md` | Assert observable behavior, not internal structure |
| `explain-the-number` | verification | `references/skills/principle-explain-the-number/guide.md` | Find what limits a measured number and rule out artifacts |
| `guard-the-context-window` | delegation | `references/skills/principle-guard-the-context-window/guide.md` | Route bulk to subagents; keep summaries in the main thread |
| `never-block-on-the-human` | delegation | `references/skills/principle-never-block-on-the-human/guide.md` | Proceed on reversible work; reserve confirmation for irreversible actions |
| `encode-lessons-in-structure` | meta | `references/skills/principle-encode-lessons-in-structure/guide.md` | Encode repeated rules as lints, types, checks, or scripts |

## Key Sub-Skills (`references/skills/<name>/guide.md`)

- **Performance & Measurement:**
  - `benchmark-checklist`: `references/skills/benchmark-checklist/guide.md` (vetting perf claims, 7-question checklist)
  - `poteto-mode` worker kickoff: `references/skills/poteto-mode/worker.md`
  - `poteto-mode` bugbot triage & watch-pr: `references/skills/poteto-mode/references/bugbot-triage.md`, `references/skills/poteto-mode/scripts/watch-pr/`
- **Design, Architecture & Debugging:**
  - `architect`: `references/skills/architect/guide.md` (types, signatures, module structure before code)
  - `how`: `references/skills/how/guide.md` (runtime walkthroughs and ownership)
  - `why`: `references/skills/why/guide.md` (design rationale and threshold analysis)
  - `figure-it-out`: `references/skills/figure-it-out/guide.md` (auditable multi-part playbook)
  - `sharpen`: `references/skills/sharpen/guide.md` (deepen scope and rewrite prompt)
  - `reframe`: `references/skills/reframe/guide.md`
- **Review, Quality & Verification:**
  - `interrogate`: `references/skills/interrogate/guide.md` (adversarial review; only run-proven findings survive)
  - `blast-radius`: `references/skills/blast-radius/guide.md` (check downstream breakage with real runs)
  - `arena`: `references/skills/arena/guide.md` (parallel bakeoff and grafting)
  - `tdd`: `references/skills/tdd/guide.md`
  - `typescript-best-practices`: `references/skills/typescript-best-practices/guide.md` (+ `references/skills/typescript-best-practices/references/patterns.md`)
  - `unslop`: `references/skills/unslop/guide.md`
  - `no-comments`: `references/skills/no-comments/guide.md`
  - `no-prose`: `references/skills/no-prose/guide.md`
  - `technical-writing`: `references/skills/technical-writing/guide.md`
  - `correct`: `references/skills/correct/guide.md`
  - `create-verification-skill`: `references/skills/create-verification-skill/guide.md` (+ `references/skills/create-verification-skill/references/feature-map-example/`)
  - `create-formal-verification-skill`: `references/skills/create-formal-verification-skill/guide.md`
  - `maintain-verification-skill`: `references/skills/maintain-verification-skill/guide.md`
  - `maintain-formal-verification-skill`: `references/skills/maintain-formal-verification-skill/guide.md`
  - `statechart`: `references/skills/statechart/guide.md` (+ `references/skills/statechart/references/render.md` and `references/skills/statechart/scripts/`)
- **Workflow, Context & Coordination:**
  - `poteto-mode`: `references/skills/poteto-mode/guide.md`
  - `poteto-help`: `references/skills/poteto-help/guide.md` (+ `references/skills/poteto-help/references/prompting.md`, `references/skills/poteto-help/references/recipes.md`)
  - `swarm`: `references/skills/swarm/guide.md`
  - `show-me-your-work`: `references/skills/show-me-your-work/guide.md` (+ `references/skills/show-me-your-work/references/decision-log-template.tsv`, `references/skills/show-me-your-work/scripts/log.sh`)
  - `recall`: `references/skills/recall/guide.md`
  - `reflect`: `references/skills/reflect/guide.md`
  - `teach`: `references/skills/teach/guide.md`
  - `ketchup`: `references/skills/ketchup/guide.md` (`ketchup-video`: `references/skills/ketchup-video/guide.md`)
  - `in-your-own-words`: `references/skills/in-your-own-words/guide.md`
  - `bro`: `references/skills/bro/guide.md`
  - `automate-me`: `references/skills/automate-me/guide.md`
  - `setup-pstack`: `references/skills/setup-pstack/guide.md`
  - `make-bot-ui`: `references/skills/make-bot-ui/guide.md`

## Additional Bundled Docs & Agents

- Guide & harness adapters: `references/docs/guide/README.md` (`01-setup.md` .. `10-recipes-and-pitfalls.md`), `references/docs/harness/claude-code.md`, `references/README.md`, `references/plugin.json`, `references/LICENSE`
- Agent definitions: `references/agents/comment-sicko.md`, `references/agents/poteto-agent.md`
