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

test('后台语音流路由不压缩不缓冲，离线资产随镜像复制且默认关闭', () => {
  const compose = readFileSync(resolve('compose.yaml'), 'utf8');
  const caddyfile = readFileSync(resolve('Caddyfile'), 'utf8');
  const envExample = readFileSync(resolve('.env.example'), 'utf8');
  const dockerfile = readFileSync(resolve('Dockerfile'), 'utf8');
  const dockerignore = readFileSync(resolve('.dockerignore'), 'utf8');

  assert.match(caddyfile, /handle \/voice\/stream\/\*/);
  assert.match(caddyfile, /flush_interval -1/);
  assert.match(caddyfile, /compression off/);
  assert.match(caddyfile, /handle \{/);
  assert.match(caddyfile, /encode zstd gzip/);

  assert.match(dockerfile, /^COPY assets \.\/assets$/m);
  assert.doesNotMatch(dockerignore, /^\s*assets\/?\s*$/m);

  assert.match(envExample, /^VOICE_STREAM_ENABLED=0$/m);
  assert.match(envExample, /^VOICE_STREAM_LEAD_MS=300$/m);
  assert.match(envExample, /^VOICE_STREAM_CHUNK_FRAMES=8$/m);
  assert.match(compose, /VOICE_STREAM_ENABLED: \$\{VOICE_STREAM_ENABLED:-0\}/);
  assert.match(compose, /VOICE_STREAM_ASSETS_DIR: \/app\/assets\/voice-stream/);
});
