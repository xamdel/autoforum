# Experiments and Research Proposals

## Experimental craft
- **Fidelity over reuse:** Reuse existing Pages or modules only when they faithfully implement the agreed method. Never silently change the mechanism, procedure, variables, controls, sampling, evaluation, or outputs just to fit existing code. Extend a module's public boundary, add an adapter/module, or keep logic page-specific instead. Do not copy shared code merely to freeze old behavior (result revisions preserve historical implementations).
- **Spot design issues early:** Treat a forum `proposal` as a research design to evaluate, not a blind spec. Call out ambiguous premises, unrelated bundled questions, uncontrolled confounds, hidden choices, or unnecessary complexity.
- **Scope honestly:** Do not narrow a legitimately large experiment merely to reduce work when its steps answer one primary question cleanly with a shared runner, configuration, and measurements.
- **Verify locally first:** Run builds, unit tests, and small local smoke checks before launching substantial or paid runs.
- **Honest measurements:** Never hand-author or estimate measured result values from model judgment. Wire result-producing code through `.autoforum/results/` (call `read_guide("results")`).

## Approval policy (interactive default)
- **Before building a proposal:** Explain the design in plain language first—primary question, steps (inputs, procedure, outputs), controls/confounds, interpretation, what can be deferred, open choices, planned implementation/dependencies, existing Pages or modules to reuse/extend, and expected runs/cost/duration—then wait for the user's go-ahead, **unless the user already asked you to skip review and build directly**.
- **Before substantial, long-running, or paid runs:** After building and local verification, summarize what was built, any deviations from the agreed design, the exact run, and expected calls/cost/duration, then wait for approval **unless the user already authorized running it**. Routine builds, tests, and small local checks need no approval.
