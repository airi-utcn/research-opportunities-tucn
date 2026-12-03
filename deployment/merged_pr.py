"""Allow publication only for the exact commit of a PR merged into main."""

import json
import os
import re
from urllib.request import Request, urlopen


class GitHubAPI:
    def get(self, path):
        request = Request(os.environ.get("GITHUB_API_URL", "https://api.github.com") + path, headers={
            "Authorization": "Bearer " + os.environ["GH_TOKEN"],
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        })
        with urlopen(request, timeout=30) as response:
            return json.load(response)

    def pages(self, path):
        for page in range(1, 101):
            items = self.get(f"{path}?per_page=100&page={page}")
            if not isinstance(items, list):
                raise ValueError("Unexpected GitHub API response")
            yield from items
            if len(items) < 100:
                return
        raise ValueError("GitHub pagination limit exceeded")


def merged_pr(api, repository, commit):
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
        raise ValueError("Invalid repository")
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Invalid commit")
    prefix = f"/repos/{repository}"
    for linked in api.pages(f"{prefix}/commits/{commit}/pulls"):
        number = int(linked["number"])
        pull = api.get(f"{prefix}/pulls/{number}")
        base = pull.get("base") or {}
        if (
            pull.get("merged") is True
            and pull.get("merge_commit_sha") == commit
            and base.get("ref") == "main"
            and (base.get("repo") or {}).get("full_name", "").lower() == repository.lower()
        ):
            return number
    return None


def main():
    number = merged_pr(GitHubAPI(), os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_SHA"])
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"eligible={str(number is not None).lower()}\n")
    print(f"Production publication allowed for merged PR #{number}." if number is not None else
          "No eligible merged PR at this commit. Production publication skipped.")


if __name__ == "__main__":
    main()
