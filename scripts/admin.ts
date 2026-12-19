import { closeDb, pool } from '../src/db.js';
import type { UserRole } from '../src/types.js';

interface UserSummary {
  openid: string;
  nickname: string;
  avatar_url: string | null;
  role: UserRole;
  created_at: Date;
}

type AdminCommand =
  | { command: 'list' }
  | { command: 'grant' | 'revoke' | 'grant-boss' | 'revoke-boss'; openid: string };

const ROLE_COMMANDS = new Set(['grant', 'revoke', 'grant-boss', 'revoke-boss']);
const ROLE_BY_COMMAND: Record<
  'grant' | 'revoke' | 'grant-boss' | 'revoke-boss',
  'user' | 'admin' | 'boss'
> = {
  grant: 'admin',
  revoke: 'user',
  'grant-boss': 'boss',
  'revoke-boss': 'user',
};

class AdminCliError extends Error {}

function parseCommand(argv: string[]): AdminCommand {
  const [command, rawOpenid] = argv;
  if (command === 'list') return { command };
  if (!command || !ROLE_COMMANDS.has(command)) {
    throw new AdminCliError(
      '用法：npm run admin -- <list|grant|revoke|grant-boss|revoke-boss> [openid]',
    );
  }
  const openid = rawOpenid?.trim() ?? '';
  if (!openid || openid.includes('<') || openid.includes('>') || /\s/.test(openid)) {
    throw new AdminCliError('请传入真实微信 openid（不要包含尖括号或空白字符）');
  }
  return {
    command: command as 'grant' | 'revoke' | 'grant-boss' | 'revoke-boss',
    openid,
  };
}

async function assertRoleSchema(): Promise<void> {
  const res = await pool.query(
    `SELECT 1
     FROM information_schema.columns
     WHERE table_schema = 'desk' AND table_name = 'users' AND column_name = 'role'`,
  );
  if (res.rowCount === 0) {
    throw new AdminCliError(
      '数据库缺少 desk.users.role。请先部署新版后端，并在备份后按 workflow 仓库 docs/backend/SERVER.md 初始化或重建数据库结构（db:init:prod / db:reset:prod -- --yes）',
    );
  }
}

async function listUsers(): Promise<void> {
  const res = await pool.query<UserSummary>(
    `SELECT openid, nickname, avatar_url, role, created_at
     FROM desk.users
     WHERE deleted_at IS NULL
     ORDER BY created_at DESC`,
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
        created_at: new Date(row.created_at).toISOString(),
      }),
    );
  }
}

async function setRole(openid: string, role: 'admin' | 'user' | 'boss'): Promise<void> {
  const res = await pool.query<Pick<UserSummary, 'openid' | 'nickname' | 'role'>>(
    `UPDATE desk.users
     SET role = $2,
         updated_at = now()
     WHERE openid = $1 AND deleted_at IS NULL
     RETURNING openid, nickname, role`,
    [openid, role],
  );
  const user = res.rows[0];
  if (!user) {
    throw new AdminCliError(`未找到已注册用户 openid=${openid}，请先用 list 查看并复制完整 openid`);
  }
  const label =
    role === 'boss'
      ? '已授予老板'
      : role === 'admin'
        ? '已授予管理员'
        : '已撤销管理员/老板';
  console.log(`${label}：${user.nickname}（openid=${user.openid}，role=${user.role}）`);
}

async function main(): Promise<void> {
  const parsed = parseCommand(process.argv.slice(2));
  await assertRoleSchema();
  if (parsed.command === 'list') {
    await listUsers();
    return;
  }
  await setRole(parsed.openid, ROLE_BY_COMMAND[parsed.command]);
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
