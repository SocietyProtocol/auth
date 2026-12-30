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

id=$(aws ssm send-command --document-name "outpost-$ENVIRONMENT-auth-deploy" --instance-ids "$server" \
  --parameters "release=$1" --query Command.CommandId --output text)
echo "Command $id"
status=Pending
for _ in {1..360}; do
  sleep 5
  status=$(aws ssm get-command-invocation --command-id "$id" --instance-id "$server" --query Status --output text 2>/dev/null || echo Pending)
  [[ $status =~ ^(Pending|InProgress|Delayed)$ ]] || break
done
aws ssm get-command-invocation --command-id "$id" --instance-id "$server" \
  --query '[StandardOutputContent, StandardErrorContent]' --output json | jq -r '.[] | rtrimstr("\n") | split("\n") | last // empty'
[[ $status == Success ]] || { echo "Deploy ended with: $status. The full answer is in AWS, under Run Command." >&2; exit 1; }
