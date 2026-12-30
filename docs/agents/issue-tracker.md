# Issue tracker: GitHub

Issues and specifications for this repository live as GitHub issues. Use the
`gh` CLI for all operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a
  heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --comments`; filter comments with
  `jq` and fetch labels when needed.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments`.
- **Comment on an issue**: `gh issue comment <number> --body "..."`.
- **Edit labels**: `gh issue edit <number> --add-label "..."` /
  `--remove-label "..."`.
- **Close**: `gh issue close <number> --comment "..."`.

Infer the repository from `git remote -v`; `gh` resolves it automatically
inside a clone.

GitHub shares one number space across issues and pull requests, so a bare
`#42` may be either. Resolve it with `gh pr view 42` and fall back to
`gh issue view 42`.
