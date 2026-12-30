# Domain Docs

How to use this repository's domain documentation when exploring or changing
the codebase.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root — the domain glossary and its `Avoid`
  notes.
- **`docs/GLOSSARY.md`** — the longer glossary with protocol definitions.
- **`docs/adr/`** — architecture decisions that touch the area you are working
  in.

## File structure

This is a single-context repository:

```
/
├── CONTEXT.md
├── docs/GLOSSARY.md
├── docs/adr/
│   └── 0001-appeal-coordinator-stays-a-driver.md
└── (protocol modules + __tests__/)
```

The repository also carries `AGENTS.md` with repository rules (versioning,
public-boundary rules, and downstream vendoring). Read it along with the
domain docs before proposing changes.

## Use the glossary's vocabulary

When naming a domain concept in an issue, refactor, hypothesis, or test, use
the term defined in `CONTEXT.md`. Do not drift to synonyms the glossary
explicitly avoids.

If a concept is missing from the glossary, either reconsider the term or note
the gap for a documentation update.

## Flag ADR conflicts

If a change contradicts an existing ADR, surface it explicitly rather than
silently overriding it:

> _Contradicts ADR-0001 (appeal coordinator stays a driver), but worth
> reopening because…_
