#!/bin/bash
# Marks in the image store. "live" names what runs in this environment, so that the store does not delete it when newer
# images come. On staging it also allows the release for production, and "check" looks for that: a release that never
# came up on staging stays off production. Usage: marks.sh live|check sha256:<digest>
set -euo pipefail
[[ ${1:-} =~ ^(live|check)$ && ${2:-} =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Usage: marks.sh live|check sha256:<digest>' >&2; exit 2; }
. "$(dirname "$0")/login.sh"
tested=on-staging-${2#sha256:}
if [[ $1 == check ]]; then
  found=$(aws ecr describe-images --repository-name "${REGISTRY#*/}/release" --image-ids "imageTag=$tested" --query 'imageDetails[0].imageDigest' --output text) || true
  [[ $found == "$2" ]] || { echo 'This release never ran on staging. Take the digest from the summary of a green staging run.' >&2; exit 1; }
  exit
fi
aws ecr get-login-password | docker login --username AWS --password-stdin "${REGISTRY%%/*}" > /dev/null
mark() { docker buildx imagetools create --prefer-index=false --tag "${1%@*}:$2" "$1" > /dev/null || { echo "Could not mark $1" >&2; exit 1; }; }
box=$(docker create --quiet "$REGISTRY/release@$2" none)
for image in $(docker cp "$box:/images.env" - | tar --extract --to-stdout | grep "_IMAGE=${REGISTRY}/" | cut -d= -f2) "$REGISTRY/release@$2"; do
  mark "$image" "live-$ENVIRONMENT"
done
docker rm "$box" > /dev/null
[[ $ENVIRONMENT != staging ]] || mark "$REGISTRY/release@$2" "$tested"
