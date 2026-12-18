import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

test('部署配置只发布 35338 入站端口并经同端口 HTTPS 提供管理台', () => {
  const compose = readFileSync(resolve('compose.yaml'), 'utf8');
  const caddyfile = readFileSync(resolve('Caddyfile'), 'utf8');
  const envExample = readFileSync(resolve('.env.example'), 'utf8');

  assert.match(compose, /^\s*- "35338:35338"$/m);
  assert.doesNotMatch(compose, /\b443:443\b/);
  assert.doesNotMatch(compose, /\b9443\b|ADMIN_LOCAL_PORT/);
  assert.match(compose, /PUBLIC_BASE_URL: \$\{PUBLIC_BASE_URL:-https:\/\/anglaoworkshop\.xyz:35338\}/);

  assert.match(caddyfile, /@admin path \/admin\*/);
  assert.match(caddyfile, /reverse_proxy admin:3200/);
  assert.match(caddyfile, /reverse_proxy api:3100/);

  assert.match(envExample, /^PUBLIC_BASE_URL=https:\/\/anglaoworkshop\.xyz:35338$/m);
  assert.doesNotMatch(envExample, /^ADMIN_LOCAL_PORT=/m);
});
