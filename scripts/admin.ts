import { closeDb, pool } from '../src/db.js';
import type { UserRole } from '../src/types.js';

interface UserSummary {
  openid: string;
  nickname: string;
  avatar_url: string | null;
  role: UserRole;
  create_time: Date;
}

type AdminCommand =
  | { command: 'list' }
  | { command: 'grant' | 'revoke'; openid: string };

class AdminCliError extends Error {}

function parseCommand(argv: string[]): AdminCommand {
  const [command, rawOpenid] = argv;
  if (command === 'list') return { command };
  if (command !== 'grant' && command !== 'revoke') {
    throw new AdminCliError('用法：npm run admin -- <list|grant|revoke> [openid]');
  }
  const openid = rawOpenid?.trim() ?? '';
  if (!openid || openid.includes('<') || openid.includes('>') || /\s/.test(openid)) {
    throw new AdminCliError('请传入真实微信 openid（不要包含尖括号或空白字符）');
  }
  return { command, openid };
}

async function assertRoleSchema(): Promise<void> {
  const res = await pool.query(
    `SELECT 1
     FROM information_schema.columns
     WHERE table_schema = 'desk' AND table_name = 'users' AND column_name = 'role'`,
  );
  if (res.rowCount === 0) {
    throw new AdminCliError(
      '数据库缺少 desk.users.role。请先部署新版后端并在备份后执行迁移：docker compose run --rm --no-deps api npm run migrate:prod',
    );
  }
}

async function listUsers(): Promise<void> {
  const res = await pool.query<UserSummary>(
    `SELECT openid, nickname, avatar_url, role, create_time
     FROM desk.users
     WHERE deleted_at IS NULL
     ORDER BY create_time DESC`,
  );
  if (res.rows.length === 0) {
    console.log('暂无已注册用户');
    return;
  }
  for (const row of res.rows) {
    console.log(
      JSON.stringify({
        openid: row.openid,
        nickname: row.nickname,
        avatar_url: row.avatar_url,
        role: row.role,
        create_time: new Date(row.create_time).toISOString(),
      }),
    );
  }
}

async function setRole(openid: string, role: 'admin' | 'user'): Promise<void> {
  const res = await pool.query<Pick<UserSummary, 'openid' | 'nickname' | 'role'>>(
    `UPDATE desk.users
     SET role = $2,
         update_time = now()
     WHERE openid = $1 AND deleted_at IS NULL
     RETURNING openid, nickname, role`,
    [openid, role],
  );
  const user = res.rows[0];
  if (!user) {
    throw new AdminCliError(`未找到已注册用户 openid=${openid}，请先用 list 查看并复制完整 openid`);
  }
  const label = role === 'admin' ? '已授予管理员' : '已撤销管理员';
  console.log(`${label}：${user.nickname}（openid=${user.openid}，role=${user.role}）`);
}

async function main(): Promise<void> {
  const parsed = parseCommand(process.argv.slice(2));
  await assertRoleSchema();
  if (parsed.command === 'list') {
    await listUsers();
    return;
  }
  await setRole(parsed.openid, parsed.command === 'grant' ? 'admin' : 'user');
  console.log('角色修改立即生效，不需要重启 API；请重新进入小程序「我的」页面查看。');
}

try {
  await main();
} catch (error: unknown) {
  const message = error instanceof AdminCliError ? error.message : error;
  console.error('管理员命令失败：', message);
  process.exitCode = 1;
} finally {
  await closeDb();
}
