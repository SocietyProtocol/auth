#!/bin/bash
# Asks the server of the login service to deploy a release and waits for the result. Switches staging on first when it sleeps.
# Whoever can read the repo can read its logs, so only the last line of the server's answer is shown here.
# Usage: deploy.sh sha256:<digest>
set -euo pipefail
[[ ${1:-} =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'This is not a release digest (sha256:…)' >&2; exit 2; }
. "$(dirname "$0")/login.sh"
# The servers are described in infra/servers.json in the wiki repo.
case $ENVIRONMENT in
  staging) name=outpost-staging-all ;;
  production) name=outpost-production-login ;;
esac
read -r server state < <(aws ec2 describe-instances --query 'Reservations[].Instances[].[InstanceId, State.Name]' --output text \
  --filters "Name=tag:Name,Values=$name" 'Name=instance-state-name,Values=pending,running,stopping,stopped') ||
  { echo "There is no server $name" >&2; exit 1; }

if [[ $ENVIRONMENT == staging && $state != running ]]; then
  echo 'Staging sleeps. Waking it.'
  [[ $state != stopping ]] || aws ec2 wait instance-stopped --instance-ids "$server"
  aws ec2 start-instances --instance-ids "$server" > /dev/null
fi
for _ in {1..60}; do
  online=$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$server" --query 'InstanceInformationList[0].PingStatus' --output text)
  [[ $online != Online ]] || break
  sleep 5
done
[[ $online == Online ]] || { echo "The server $name does not answer" >&2; exit 1; }

id=$(aws ssm send-command --document-name "outpost-$ENVIRONMENT-auth-deploy" --instance-ids "$server" --timeout-seconds 300 \
  --parameters "release=$1" --query Command.CommandId --output text)
echo "Command $id"
# The server has 5 minutes to take the command, and AWS ends it after 75 more at most (infra/tofu/servers.tf in the wiki
# repo). This waits longer, so that the run shows how it ended.
deadline=$((SECONDS + 85 * 60)) renew=$((SECONDS + 40 * 60)) failed=0 status=Pending
errors=$(mktemp)
while [[ $status =~ ^(Pending|InProgress|Delayed|Cancelling)$ ]]; do
  ((SECONDS < deadline)) ||
    { echo 'No longer waiting, but the server is still at work. See the command in AWS, under Run Command.' >&2; exit 1; }
  sleep 2
  if ((SECONDS >= renew)) && sign_in; then renew=$((SECONDS + 40 * 60)); fi
  if answer=$(aws ssm get-command-invocation --command-id "$id" --instance-id "$server" \
    --query '[Status, StandardOutputContent, StandardErrorContent]' --output json 2> "$errors"); then
    failed=0
    status=$(jq -r '.[0]' <<< "$answer")
    continue
  fi
  failed=$((failed + 1)) # the first ones may only mean that AWS does not know the new command yet
  [[ $failed != 10 ]] || sign_in || true
  [[ $failed != 20 ]] || {
    echo "AWS does not say how the deploy is going. It may still be running. $(sed "s/$AWS_ACCOUNT_ID/…/g" "$errors")" >&2
    exit 1
  }
done
jq -r '.[1:][] | rtrimstr("\n") | split("\n") | last // empty' <<< "$answer"
[[ $status == Success ]] || { echo "Deploy ended with: $status. The full answer is in AWS, under Run Command." >&2; exit 1; }
