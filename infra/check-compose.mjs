// Reads `docker compose config --format json` and checks what every service must have.
import { readFileSync } from 'node:fs';

const { services, networks } = JSON.parse(readFileSync(0, 'utf8'));
const complain = (name, wrong) => {
  if (!wrong.length) return;
  console.error(`${name} ${wrong.join(', ')}`);
  process.exitCode = 1;
};
for (const [name, s] of Object.entries(services)) {
  const wrong = [];
  if (s.ports) wrong.push('publishes a port');
  if (!s.mem_limit) wrong.push('has no memory limit');
  if (!s.pids_limit) wrong.push('has no limit for processes');
  if (!s.logging?.options?.['max-size']) wrong.push('has no log rotation');
  if (name !== 'migrate' && !s.healthcheck) wrong.push('has no health check');
  if (!s.read_only) wrong.push('has a writable file system');
  if (!s.cap_drop?.includes('ALL') || s.cap_add) wrong.push('has more rights than it needs');
  if (!s.security_opt?.includes('no-new-privileges:true')) wrong.push('may gain rights');
  if (!/@sha256:/.test(s.image)) wrong.push('has an image without a digest');
  // check.sh gives every service this setting. In this output "$" is written as "$$"
  if (s.environment.SPECIAL !== `$$b"c'd`) wrong.push('changes special characters in secrets');
  complain(name, wrong);
}
// Nobody but one service and the database is in the same network, and none of these leads out.
for (const network of Object.keys(services.postgres.networks)) {
  const others = Object.keys(services).filter(
    (name) => services[name].networks?.[network] !== undefined,
  );
  const wrong = [];
  if (others.length !== 2) wrong.push(`is shared by ${others.join(', ')}`);
  if (!networks[network].internal) wrong.push('has a way out');
  complain(`network ${network}`, wrong);
}
