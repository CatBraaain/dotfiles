set -euo pipefail

git init -q -b main
git config user.name "Duration Maintainer"
git config user.email "maintainer@example.com"
git config commit.gpgsign false

git --work-tree=baseline add .gitignore src/duration.ts
GIT_AUTHOR_DATE="2024-01-05T10:00:00+09:00" GIT_COMMITTER_DATE="2024-01-05T10:00:00+09:00" git commit -q -m "feat(core): add convert for seconds"
git --work-tree=baseline add README.md
GIT_AUTHOR_DATE="2024-01-06T10:00:00+09:00" GIT_COMMITTER_DATE="2024-01-06T10:00:00+09:00" git commit -q -m "docs(core): add install instructions"
git --work-tree=baseline add package.json
GIT_AUTHOR_DATE="2024-01-07T10:00:00+09:00" GIT_COMMITTER_DATE="2024-01-07T10:00:00+09:00" git commit -q -m "build(core): declare node engine"
rm -rf baseline

git init -q --bare --initial-branch=main .git/remote.git
git remote add origin .git/remote.git
git push -q -u origin main

git add src/duration.ts
