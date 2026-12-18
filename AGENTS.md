## Git commit signing

- Use GitHub GraphQL createCommitOnBranch
  for commits whenever available.
- Preserve the intended commit message.
- Verify the resulting commit through
  GitHub's REST API.
- Confirm that verification.verified is true.
- If signed commits are unavailable, report
  the issue before pushing unsigned commits.
- Never disable Git commit signing.
