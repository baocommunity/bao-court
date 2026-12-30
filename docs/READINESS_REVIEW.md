# Whole-package readiness review — v0.13.0

Historical readiness snapshot recorded at the v0.13.0 tag. It is kept as a
record of the review questions and the follow-up actions that were open at that
point; current claims and gate results are in `README.md`, `EVALUATION.md`,
`CROSS_CHECK.md`, and the protocol paper.

## Review scope

The review examined the paper, normative documents, proof artifacts,
typechecked source, test suite, simulation, and reproducibility contract as a
submission package. It used three perspectives:

1. **External reader** — is the contribution clear, scoped, and honest about
   what is proven versus implemented?
2. **Reproducibility reviewer** — can an outsider regenerate the committed
   numbers and verify the claim index from a clean checkout?
3. **Adversarial methods reviewer** — are the open obligations, limitations,
   and measurement assumptions stated without overclaiming?

## Findings retained

- The paper's claim taxonomy and the `CROSS_CHECK.md` evidence index are the
  right structure: every headline number should map to a committed artifact or
  command.
- Reproduction is strongest inside the default suite and simulation. The
  statistical corpora, mutation campaigns, formal artifacts, and multi-process
  runs have their own commands and are deliberately outside the single-command
  contract; heavy toolchains (Lean, Quint) may be absent on a reviewer host.
- The remaining operational gaps are hosting concerns: independent operators,
  production key custody, live rail execution, and contract-enforced phase
  deadlines. They are tracked in the paper's open-obligation table rather than
  obscured by the test counts.
- Report figures must be refreshed from artifacts whenever a release is cut;
  stale suite counts in prose are treated as documentation defects.

## Follow-up discipline

When a review finding is fixed, the fix lands with a regression test or an
artifact update and a note in the relevant document. Open findings stay in the
paper's or threat model's obligation table with a stated owner and trigger.
