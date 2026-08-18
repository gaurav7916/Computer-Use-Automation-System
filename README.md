## Computer-Use Capability System

A model drives a real legacy UI once. That run is recorded as a typed, versioned artifact. From then on the flow replays deterministically with no model in the loop — and when the screen doesn't match what was recorded, a human takes over **the same live browser session**, finishes the step, and hands control back.

The target is a purpose-built stand-in for the kind of application this actually has to work against: `mock-app/` serves *Meridian Core — Member Services*, a frameset-and-nested-tables core banking screen with `f_ctl01`-style form names, no test ids, no ARIA, and no stable DOM to hold on to. It can be told to inject modal interstitials, transient 5xx errors, validation rejections and session timeouts on demand, which is how the failure paths below are demonstrated rather than asserted.

---

### Setup
Requires **Node ≥ 22.6** (for native TypeScript execution — there is no build step).

```bash
npm install
npx playwright install chromium     # ~130MB, one time
cp .env.example .env                # then add your key
```

`.env` / environment:

| Variable | Needed for | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | the discovery run only | replay never calls a model |
| `ANTHROPIC_MODEL` | optional | defaults to `claude-sonnet-4-5` |
| `APP_USERNAME` / `APP_PASSWORD` | app credentials | injected at call time; never written to an artifact |

---

### The demo path

```bash
npm run demo
```

It starts two tenants of the mock app, then walks twelve scenes: discovery → deterministic replay → a different member → a business outcome → three recoverable conditions → a hard failure from tenant drift → the same run with a tenant override → stability → approval → the agent-facing tool schema. Each scene writes a numbered log plus its own run directory under `evidence/`, and `evidence/SUMMARY.md` tabulates expected against observed exit codes.

Without an API key it still runs end to end using a scripted offline planner (`npm run demo -- --llm mock`), which exercises the same loop, tools, recorder and guard — but **that is a test double, not a discovery run.** For a real one, export the key first.

### Or step through it by hand

```bash
# terminal 1
npm run app                          # http://localhost:8080

# terminal 2 — a model explores and the run is recorded
npm run discover -- \
  --goal "sign in, look up member 12345, and read their current savings balance" \
  --param memberId=12345 \
  --out artifacts/member_savings_lookup.json

# replay it deterministically, no model
npm run replay -- artifacts/member_savings_lookup.json --input memberId=12345
# → SUCCESS   outputs {"savingsBalance":"18340.72"}   exit 0

# same artifact, different member — proves it was parameterised, not memorised
npm run replay -- artifacts/member_savings_lookup.json --input memberId=23456

# a definitive institutional "no" is not a failure
npm run replay -- artifacts/member_savings_lookup.json --input memberId=99999
# → BUSINESS_OUTCOME  PERMISSION_DENIED   exit 10
```

Exit codes are part of the contract so a calling agent can branch without parsing anything: **0** success · **10** business outcome · **20** escalated · **30** failure.

### Injecting failures

The mock app takes control commands on routes that are deliberately **outside the policy allowlist**, so the automation itself can never reach them:

```bash
curl "http://localhost:8080/_control/arm?mode=notice&count=1"     # modal interstitial
curl "http://localhost:8080/_control/arm?mode=error&count=1"      # transient 5xx
curl "http://localhost:8080/_control/arm?mode=expire&count=1"     # session timeout
curl "http://localhost:8080/_control/arm?mode=validation&count=1" # form rejection
curl "http://localhost:8080/_control/arm?mode=slow&count=3"       # latency
curl "http://localhost:8080/_control/reset"
```

Then replay. Each is a different branch of the error taxonomy — the first three recover silently and still exit 0; the fourth returns `VALIDATION_REJECTED` on exit 10.

### Escalation and handoff

```bash
npm run replay -- artifacts/member_savings_lookup.json --input memberId=12345 --headed
```

When a step can't be resolved the run pauses and prints a console URL (`http://localhost:8787/i/...`). Open it: you get a live masked screenshot of the session, a **CONTROL** bar showing who currently holds it, and a Take Control button. Once you hold the lease you can click and type into the same browser the automation was using; the automation physically cannot act, because its lease token was invalidated by the epoch bump. Hand back with *Resume*, and it continues from the step that failed — re-verifying the precondition first, because "I fixed it" is a claim, not a fact.

`--auto-resolve retry_step` answers interventions automatically for CI.

### Multi-tenant

```bash
npm run app:westside                 # :8081 — same product, two labels renamed

# base artifact against the wrong tenant: fails loudly, clicks nothing
npm run replay -- artifacts/member_savings_lookup.json --input memberId=12345 \
  --base-url http://localhost:8081 --policy config/policy.multitenant.json --no-escalation

# with the override layer: succeeds
npm run replay -- artifacts/member_savings_lookup.json --input memberId=12345 \
  --base-url http://localhost:8081 --policy config/policy.multitenant.json \
  --variant tenant:westside
```

### The catalog

```bash
npm run catalog -- list
npm run catalog -- describe member.savings_lookup
npm run catalog -- tools                       # tool schemas for a model
npm run catalog -- invoke member.savings_lookup --input memberId=12345
```

`tools` emits only **approved** capabilities, and `approve` refuses anything that
hasn't been verified by at least one replay.

---

## Tests

```bash
npm test        # 39 tests, no browser and no network required
npm run typecheck
```

The suite covers the parts determinism actually rests on: locator-ladder resolution and its ambiguity behaviour, checkpoint evaluation, policy classification, redaction, lease/control-transfer semantics, input validation, tenant specialisation, and the shape of what the recorder produces.

---

### Layout

```
src/core/          types, policy, lease, checkpoints, redaction, evidence, artifact IO
src/surface/       Surface abstraction, locator ladder, Playwright driver, desktop stub
src/agent/         LLM client, discovery loop, recorder
src/replay/        replay engine, recovery library, outcome library
src/escalation/    intervention store, operator console
src/cli/           discover · replay · catalog
mock-app/          the legacy target application + failure injection
artifacts/         saved capabilities
evidence/          per-run logs, snapshots, masked screenshots, results
REPORT.md          design writeup
```

`artifacts/member.savings_lookup.json` is a **reference artifact**: it is generated by driving the real `Recorder` over synthetic snapshots (`npm run example-artifact`) so it cannot drift from the schema, and it exists so the catalog commands work before you've run a discovery. It is not evidence of a live run — `evidence/` is.

