# PR Review Swarm

Three reviewer agents (bugs, security, tests) review a pull request and write to one
blackboard that persists between runs, built on this repository's `Blackboard` and
`GeminiCaller`.

- Every finding must quote a line the PR adds. Others are dropped.
- Run it again after new commits to see new, still open and no-longer-present findings.
- A review with a failed agent call is marked incomplete and is not saved.

## Run

```bash
pip install -e .
export GEMINI_API_KEY=your-key
python -m src.pr_review https://github.com/OWNER/REPO/pull/1
```

Set `GITHUB_TOKEN` for private repositories. The diff is sent to the Gemini API.

## Test

```bash
pytest tests/test_pr_review.py
```

## Limits

- "No longer in the diff" means the quoted line is gone, not that the fix is verified.
- A fix made on another line leaves the finding open.
- Reviews added lines only, without the rest of the repository.
- Prints the review; it does not post comments to GitHub.
