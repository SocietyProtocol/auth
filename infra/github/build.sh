#!/bin/bash
# Builds the image for x86, before this job has any access to AWS.
set -euo pipefail
docker build --platform linux/amd64 --build-arg "BUILD_ID=$(git rev-parse HEAD)" -t outpost-auth:build .
