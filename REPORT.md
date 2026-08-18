# Design Report

## 1. Architecture

The system has one seam that everything else hangs off: **we perceive like a screen reader and act like a human.**

Perception produces a `UISnapshot` — a flat list of nodes carrying an accessibility role, an accessible name, a value, state, bounds, the frame path, the enclosing section, and for table cells the text of the whole row. No CSS selectors, no XPath in the primary path. The name is derived the way an assistive technology derives it, with one addition that matters enormously on this class of application: when there is no `<label>`, the name is taken from the **adjacent table cell**, because that is how a 1998-vintage form actually labels its fields, and it is what the human operator reads.

Actuation goes the other way. Actions are real coordinate mouse and keyboard input against the resolved element's bounds, not `element.click()`. Legacy pages hang behaviour off inline handlers and focus order in ways that programmatic dispatch skips, and coordinate input is also what a desktop driver does — so the two halves of the abstraction are already shaped for the surface that has no DOM at all. A programmatic fallback exists, is used at most once per step, and is recorded in the trace when it fires, because a step that only works via the fallback is a step that is quietly drifting.

The pipeline:

- **Discovery** (`src/agent/loop.ts`) runs an observe → decide → act loop, where the model sees the snapshot and calls tools.
- The **recorder** (`src/agent/recorder.ts`) watches the executed action stream and builds the artifact.
- **Replay** (`src/replay/engine.ts`) executes that artifact with no model.
- The **operator console** (`src/escalation/`) lets a human take the same live session.

A `PolicyGuard` sits in front of every action on all three paths.

Everything is one process. That is deliberate: the defining constraint here is that a human must be able to grab *the same live browser session* the automation was using, and splitting into services first would have meant inventing session affinity before solving the interesting problem. The seams that would move — `EvidenceStore`, `InterventionStore`, the escalation hook, `Surface` — are already interfaces.

One design decision is worth calling out because the obvious alternative is tempting: **the artifact is built by the recorder from what was actually executed, never by asking the model to emit JSON.** A model asked to summarise its own run will produce plausible steps that were never taken. The model's transcript is kept as evidence and referenced by digest; it is not a source of truth.

## 2. Artifact Schema

A capability (`cua.capability/v1`, in `src/core/types.ts`) is a typed function, not a script. `artifacts/member.savings_lookup.json` is the worked example.

**Identity and target** — id, semver, `draft | approved`, and the app family, version, variant and entry-URL pattern it was recorded against.

**Typed contract** — `inputs` with type, description, requiredness and a shape pattern; `outputs` with type and a `sensitive` flag. Parameters are **declared, not inferred**: the operator passes `--param memberId=12345`, and a typed value equal to a declared parameter is recorded as `{kind:'param'}`. A literal that *looks* like an identifier but wasn't declared raises a review warning rather than being silently generalised. Type inference is conservative in the direction that matters for banking — an all-digit value is a `string` unless the field is quantitative, because typing an account number as a number is how a leading zero disappears.

**Steps** — each carries an action, a target ladder, a precondition, a typed value reference (`literal | param | secret`), a derived postcondition, a risk class and an `onFail` disposition. Values are never inline secrets: credentials are `{kind:'secret', secretRef:'APP_PASSWORD'}` and resolve from the secret store at call time.

**Element identification** is a **ladder**, not a selector — ordered rungs from role + exact accessible name scoped to its frame, through normalized-name, name + row context, anchor-relative (*the cell in the row labelled "Savings"*), section + ordinal, and only at the very bottom a DOM hint. Each ladder records a confidence and a written rationale explaining *why* the primary rung was chosen, which is the thing a reviewer actually needs to judge robustness.

The rule that makes this trustworthy: **a rung matching more than one node is a miss, not a coin flip.** It falls through. If the ladder exhausts with ambiguity still unresolved, the run escalates. Two identically-named `Submit` buttons is exactly how a duplicate transaction gets posted, and guessing is never the right answer. Falling through to a lower rung succeeds but emits a drift warning, so the artifact degrades visibly rather than silently.

There is one important special case. A balance cell's accessible name *is* the balance — targeting by name would record a capability that only ever works for the member it was recorded on. Extract targets whose name is data are anchored to their **row label plus column position** instead, which is how a human finds them. A test fails if that regresses.

**Postconditions are derived from observation**, not asked for: a URL change becomes a route pattern with the recorded identifier generalised out; a newly appeared control becomes `nodeExists`; new distinctive text becomes `textMatches`; typing becomes `valueMatches`. A step with no observable effect is recorded *and flagged*, because it is usually a mis-click.

**Checkpoint** — a final assertion that the goal was actually achieved, combining route, distinctive text, and the presence of every declared output.

## 3. Determinism & Error Handling

Replay is a pure interpreter. No model, no heuristics, no "try something similar". Every step is precondition → resolve → policy check → act → extract → postcondition, and the result is one of three kinds, which is the distinction the whole design turns on:

**Expected business outcomes** — the application gave a definitive institutional answer. `MEMBER_NOT_FOUND`, `PERMISSION_DENIED`, `VALIDATION_REJECTED`. These return `status: business_outcome` with a typed code and exit **10**. They are not incidents, they are not retried, and they must not page anyone: retrying will not change the answer, and the human on call has the same entitlements the service account does.

**Recoverable conditions** — a modal advisory, a transient 5xx, an expired session. These are handled by bounded recovery routines with explicit trigger conditions and attempt caps, and the run continues to `success`. The attempt is always recorded.

**Hard failures** — an unresolvable target, a failed postcondition, a policy violation, a timeout. These stop, and the failure names the step, what was expected, what was observed, and a hint. Exit **30**.

Two decisions inside that are load-bearing. First, **outcome detectors are polled inside the postcondition wait**, not after it — otherwise every business outcome first spends the full timeout budget being misdiagnosed as a hang. Second, when a human resolves an intervention with "retry this step", replay **re-verifies the precondition before retrying**, because "I fixed it" is a claim and the screen is the evidence.

**Recovery and outcome rules live in per-app-family libraries, not per recording.** An interstitial after the nightly batch is a property of Meridian Core, not of any one capability, so it is curated once and inherited by every capability and every tenant. This also fixes a real problem with pure observation: a happy-path discovery run never *sees* a permission-denied screen, so an artifact built only from what the model walked into would classify it as a hard failure on the first replay that hits it. The model can still add outcomes it does observe, and those win on a code collision.

Replay writes an evidence directory per run: `run.jsonl`, per-step snapshots, masked screenshots, and a structured `result.json`. `--repeat N` gives a stability signal, and the catalog refuses to approve a capability that no replay has ever verified.

## 4. Heterogeneity & Multi-Tenant

*Designed, with the tenant half demonstrated end to end.*

### Heterogeneity

The `Surface` interface is the entire coupling to the technology of a screen. A desktop driver (`src/surface/desktop.stub.ts`, typed and documented but not implemented) satisfies it by mapping UIAutomation on Windows or AX on macOS into the same node shape — those APIs are already role-and-name trees, so the ladder, the recorder, the replay engine, the policy guard and the console work unchanged above it. Where no accessibility tree exists at all, the same shape comes from OCR plus icon matching, at lower confidence, with the ladder degrading to anchor-relative and ordinal rungs. Because perception was never DOM-shaped, none of this is a rewrite. Frames are handled today by naming them in the node's frame path and resolving within scope, so a masthead `<iframe>` on the same page can't produce a cross-frame ambiguity.

### Multi-Tenant

Hundreds of tenants running roughly twenty apps, many of them the same vendor product configured differently, means the unit of reuse cannot be the tenant — it has to be the **app family**. A capability is recorded once against a base variant, and a tenant supplies an **override layer** that restates only the steps that actually differ:

```json
"overrides": {
  "tenant:westside": {
    "steps": {
      "s04": { "target": { ... } }
    }
  }
}
```

Everything unstated is inherited, so a fix to the base recording reaches every tenant at once, and a diff shows exactly what a tenant has customised. Overrides are *authored by review*, not discovered — no amount of watching tenant A tells you what tenant B renamed. The demo shows both halves: the base artifact against the wrong tenant fails loudly and clicks nothing, and the same artifact with the override layer succeeds.

Scaling past that, the next steps I'd take:

- **Canonicalise** accessible names per-app-family (a learned `Customer Number → memberId` map) so the common case needs no override at all.
- **Fingerprint** a screen on entry to confirm the artifact matches the build in front of it.
- Treat the recovery and outcome libraries as the shared asset they already are — one new interstitial fixed once, for everyone.

## 5. Escalation & Handoff

Escalation is a **session lease**, not a pause flag. Exactly one holder at a time (`automation | operator | none`) and a monotonically increasing epoch. When a human takes control the epoch bumps and the automation's token is dead — not "asked politely to stop", but structurally unable to act, which is the only version of this that is safe when the shared resource is a browser session logged into a core banking system. Reads are lease-free, so an operator can watch a run before deciding to own it.

The flow: replay hits something it can't resolve, opens an intervention with the step, the failure, a masked screenshot and the nearest candidates it *did* see, and blocks. The operator console (same process, same browser) shows the live session and a **CONTROL** bar naming the current holder. The operator takes control, acts directly in the same session — through the same policy guard, with every action recorded and attributed — and then resolves: *retry the step*, *I finished this step, continue*, *the whole task is done*, or *abort*. On resume the automation reacquires a fresh lease and re-verifies the precondition before continuing.

The same machinery serves discovery: a model that gets stuck three turns in a row, or walks into an irreversible control, escalates to the same console, and if the human completes the flow the capability is still recorded — flagged as human-assisted so it isn't approved without a look.

## 6. Safety

**Allowlist, deny-by-default.** Origins and route patterns are explicit and wildcard-free, in a reviewable config file. The mock app's failure-injection routes sit deliberately *outside* the allowlist, which is a small proof that the automation can't reach what it isn't given.

**Risk is classified by the accessible name a human reads**, not by URL or element id, because that is the thing that survives a vendor upgrade. `Confirm and Open Account` is `irreversible`; `Look Up` is `state_changing`; an unnamed button on a legacy screen is assumed to change something. Discovery **blocks** irreversible controls outright — an exploring model should never be the thing that posts a wire. Replay **escalates** them for a human decision unless the step carries explicit prior approval. An operator may proceed, and it is flagged in the record as such.

**A policy violation is a hard stop, never a silent skip.** In a multi-step account opening, skipping a step produces a worse state than halting does.

**Secrets and PII.** Credentials are injected at call time and appear in artifacts only as named references. Redaction happens at exactly two chokepoints — the logger and the evidence writer — never at call sites, so there is no way to add a new log line that leaks. It covers registered secret values plus pattern scanning for tax ids, card numbers, emails and bearer tokens. Screenshots are masked **in-page before capture**, so the raw pixels never exist on disk. Account *identifiers* are masked; *balances are not*, because the balance is the output being proven and masking it would destroy the evidence — that distinction is a deliberate judgement, and it's the sort of thing that should be a per-deployment policy setting.

## 7. Cuts

**Approval workflow.** Capabilities are born `draft`, and the catalog refuses to emit or invoke an unapproved one — but "approval" is a CLI command and a stability counter, not a reviewer identity, a diff view, or an audit trail of who approved what. That's the next thing I'd build, and it's mostly product surface rather than new mechanism.

**Canonicalisation.** The cross-tenant story is override layers, which is honest but linear in tenants. The learned name-mapping that would make the common case free is designed in section 4 and not built.

**Desktop.** Typed, documented, and shaped for, but a stub. I'd rather ship a seam I've argued for than a driver I couldn't test.

**Concurrency.** One session per process. Multi-tenant scheduling, session pooling and per-tenant rate limits are real work that doesn't change any of the ideas here.

**Verification honesty.** The container I built this in had no network access, so Playwright never ran here. The 39 tests, the erasable-syntax check across every source file, and the full HTTP exercise of the mock app all pass; the browser-driven paths were written but first executed on the reviewer's machine. `npm run demo` is what proves them, and its summary table reports expected against observed for every scene rather than asking anyone to take my word for it.

**Things I deliberately didn't do.** No vision-model element picking — it's non-deterministic in exactly the place determinism is the product. No self-healing replay that asks a model to fix a broken step at runtime — that converts a loud, diagnosable failure into a quiet, unauditable one, which is the wrong trade when the blast radius is someone's account.
