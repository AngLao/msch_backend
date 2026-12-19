import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

test('公网只发布 35338，管理台只绑定局域网地址且不经过公网 Caddy', () => {
  const compose = readFileSync(resolve('compose.yaml'), 'utf8');
  const caddyfile = readFileSync(resolve('Caddyfile'), 'utf8');
  const caddyDockerfile = readFileSync(resolve('Dockerfile.caddy'), 'utf8');
  const envExample = readFileSync(resolve('.env.example'), 'utf8');

  assert.doesNotMatch(compose, /^\s*- "35338:35338"$/m);
  assert.match(compose, /^\s*- "127\.0\.0\.1:35339:35338"$/m);
  assert.doesNotMatch(compose, /\b443:443\b/);
  assert.match(
    compose,
    /"\$\{ADMIN_BIND_IP:-127\.0\.0\.1\}:\$\{ADMIN_LOCAL_PORT:-9443\}:3200"/,
  );
  assert.doesNotMatch(compose, /0\.0\.0\.0:\$\{ADMIN_LOCAL_PORT/);
  assert.doesNotMatch(compose, /enable_ipv6:\s*true/);
  assert.doesNotMatch(compose, /subnet:\s*fd00:/i);
  assert.match(compose, /^\s{2}edge:\s*$/m);
  assert.match(compose, /network_mode:\s*host/);
  assert.match(compose, /command:\s*\["node",\s*"dist\/src\/edge\.js"\]/);
  assert.match(compose, /EDGE_LISTEN_PORT:\s*"35338"/);
  assert.match(compose, /EDGE_UPSTREAM_PORT:\s*"35339"/);
  assert.match(compose, /PUBLIC_BASE_URL: \$\{PUBLIC_BASE_URL:-https:\/\/anglaoworkshop\.xyz:35338\}/);

  assert.doesNotMatch(caddyfile, /@admin|reverse_proxy admin:3200/);
  assert.match(caddyfile, /reverse_proxy api:3100/);
  assert.match(caddyfile, /proxy_protocol\s*\{/);
  assert.match(caddyfile, /header_up X-Forwarded-For \{http\.request\.remote\.host\}/);
  assert.match(caddyDockerfile, /github\.com\/caddy-dns\/alidns/);
  assert.doesNotMatch(caddyDockerfile, /caddy2-proxyprotocol/);

  assert.match(envExample, /^PUBLIC_BASE_URL=https:\/\/anglaoworkshop\.xyz:35338$/m);
  assert.match(envExample, /^ADMIN_BIND_IP=192\.168\.1\.10$/m);
  assert.match(envExample, /^ADMIN_LOCAL_PORT=9443$/m);
  assert.doesNotMatch(envExample, /^ADMIN_BIND_IP=0\.0\.0\.0$/m);
});
