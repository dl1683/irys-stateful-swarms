"""Read a unified diff, keeping only the lines a pull request adds."""
from __future__ import annotations

import os
import re
import urllib.request
from pathlib import Path

PR_URL = re.compile(r"^https://github\.com/([\w.-]+)/([\w.-]+)/pull/(\d+)/?$")
HUNK = re.compile(r"^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def load_diff(source: str) -> str:
    """Return diff text from a GitHub pull request URL or a local file."""
    match = PR_URL.match(source)
    if not match:
        return Path(source).read_text(encoding="utf-8", errors="replace")
    owner, repo, number = match.groups()
    headers = {"Accept": "application/vnd.github.v3.diff", "User-Agent": "pr-review-swarm"}
    token = os.getenv("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(
        f"https://api.github.com/repos/{owner}/{repo}/pulls/{number}", headers=headers)
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read().decode("utf-8", errors="replace")


def added_lines(diff: str) -> dict[str, list[tuple[int, str]]]:
    """Map each changed file to its added (line number, text) pairs."""
    files: dict[str, list[tuple[int, str]]] = {}
    path = None
    old_left = new_left = line_no = 0
    for line in diff.split("\n"):
        if old_left <= 0 and new_left <= 0:  # between hunks
            if line.startswith("+++ "):
                target = line[4:].split("\t")[0].strip()
                path = None if target == "/dev/null" else target.removeprefix("b/")
                continue
            hunk = HUNK.match(line)
            if hunk:
                old_left = int(hunk.group(1) or 1)
                line_no = int(hunk.group(2))
                new_left = int(hunk.group(3) or 1)
            continue
        if line.startswith("\\"):  # "No newline at end of file"
            continue
        if line.startswith("-"):
            old_left -= 1
            continue
        if line.startswith("+"):
            if path:
                files.setdefault(path, []).append((line_no, line[1:]))
        else:
            old_left -= 1
        new_left -= 1
        line_no += 1
    return files
