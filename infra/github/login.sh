#!/bin/bash
# Sourced. Swaps the job's GitHub identity for an hour with the deploy role of the login service in $ENVIRONMENT. The AWS command line does
# the rest from these variables, so no action from someone else sees the token. Names follow infra/tofu in the wiki repo.
[[ $ENVIRONMENT =~ ^(staging|production)$ ]] || { echo 'ENVIRONMENT must be staging or production' >&2; exit 2; }
[[ -n ${AWS_REGION:-} && -n ${AWS_ACCOUNT_ID:-} ]] ||
  { echo 'The repo variable AWS_REGION or the repo secret AWS_ACCOUNT_ID is missing. See docs/runbooks/github-setup.md in the wiki repo' >&2; exit 1; }
export AWS_ROLE_ARN=arn:aws:iam::$AWS_ACCOUNT_ID:role/outpost-$ENVIRONMENT-auth-deploy
export REGISTRY=${REGISTRY:-$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/outpost/auth} # another one only in the rehearsal
AWS_WEB_IDENTITY_TOKEN_FILE=$(mktemp)
export AWS_WEB_IDENTITY_TOKEN_FILE
sign_in() { # again before the hour is over, in a step that may take longer
  rm -rf ~/.aws/cli/cache # or it goes on with the hour that has already begun
  curl --fail --silent --show-error --retry 5 --header "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
    "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=sts.amazonaws.com" | jq --raw-output --exit-status .value > "$AWS_WEB_IDENTITY_TOKEN_FILE"
}
sign_in
