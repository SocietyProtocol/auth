#!/bin/bash
# Pushes the image and one release image that names its digest. The digest of that one is what gets deployed.
set -euo pipefail
. "$(dirname "$0")/login.sh"
commit=$(git rev-parse HEAD) # not GITHUB_SHA: the build is from the commit a person named
tag="${commit::12}-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" # tags in the image store cannot be used twice
aws ecr get-login-password | docker login --username AWS --password-stdin "${REGISTRY%%/*}"
push() { # push <name>: prints the image with its digest
  docker push --quiet "$REGISTRY/$1:$tag" > /dev/null
  docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$REGISTRY/$1:$tag" | grep "^$REGISTRY/$1@"
}
docker tag outpost-auth:build "$REGISTRY/auth:$tag"
image=$(push auth)
echo "AUTH_IMAGE=$image" > infra/release/images.env
docker build --quiet --platform linux/amd64 -f infra/release.Dockerfile -t "$REGISTRY/release:$tag" infra/release
release=$(push release)
release=${release#*@}
echo "release=$release" >> "$GITHUB_OUTPUT"
printf 'Release for production, once staging looks right:\n\n```\n%s\n```\n' "$release" >> "$GITHUB_STEP_SUMMARY"
