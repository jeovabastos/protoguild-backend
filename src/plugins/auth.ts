import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

export interface RoleInfo {
  id: string;
  name: string;
  color: string | null;
  position: number;
  permissions: string[];
}

export interface AuthUser {
  id: string;
  email: string | null;
  displayName: string;
  avatarUrl: string | null;
  roles: Omit<RoleInfo, 'permissions'>[];
  permissions: string[];
  subscriptionExpiresAt: string | null;
}

type AuthHook = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
  }
  interface FastifyInstance {
    /** preHandler: exige login (JWT do Supabase) e preenche request.user */
    requireUser: AuthHook;
    /** preHandler: exige login + uma permissão específica */
    requirePermission: (permission: string) => AuthHook;
  }
}

/** '*' (cargo admin) libera tudo */
export function hasPermission(user: AuthUser | null | undefined, permission: string): boolean {
  if (!user) return false;
  return user.permissions.includes('*') || user.permissions.includes(permission);
}

async function authPlugin(fastify: FastifyInstance) {
  fastify.decorateRequest('user', null);

  async function loadUser(token: string): Promise<AuthUser | null> {
    // Valida o JWT no servidor do Supabase Auth
    const { data, error } = await fastify.supabase.auth.getUser(token);
    if (error || !data.user) return null;
    const authUser = data.user;

    const [profileRes, assignedRes, defaultRes, subRes] = await Promise.all([
      fastify.supabase.from('profiles').select('display_name, avatar_url').eq('id', authUser.id).maybeSingle(),
      fastify.supabase.from('user_roles').select('roles(id, name, color, position, permissions)').eq('user_id', authUser.id),
      fastify.supabase.from('roles').select('id, name, color, position, permissions').eq('is_default', true),
      fastify.supabase.from('subscriptions').select('expires_at').eq('user_id', authUser.id).maybeSingle(),
    ]);

    const roleMap = new Map<string, RoleInfo>();
    const addRole = (r: RoleInfo | null | undefined) => {
      if (r) roleMap.set(r.id, r);
    };

    // Cargos atribuídos manualmente
    const assigned = (assignedRes.data ?? []) as unknown as { roles: RoleInfo | RoleInfo[] | null }[];
    for (const row of assigned) {
      const list = Array.isArray(row.roles) ? row.roles : [row.roles];
      list.forEach(addRole);
    }

    // Cargos padrão (todo usuário logado)
    ((defaultRes.data ?? []) as unknown as RoleInfo[]).forEach(addRole);

    // Assinatura ativa => cargo "member" (calculado na hora, sem cron para expirar)
    const sub = subRes.data as { expires_at: string } | null;
    if (sub && new Date(sub.expires_at) > new Date()) {
      const { data: memberRole } = await fastify.supabase
        .from('roles')
        .select('id, name, color, position, permissions')
        .eq('name', 'member')
        .maybeSingle();
      addRole(memberRole as unknown as RoleInfo | null);
    }

    const roles = [...roleMap.values()].sort((a, b) => b.position - a.position);
    const permissions = [...new Set(roles.flatMap((r) => r.permissions ?? []))];

    const profile = profileRes.data as { display_name: string; avatar_url: string | null } | null;

    return {
      id: authUser.id,
      email: authUser.email ?? null,
      displayName:
        profile?.display_name ??
        (authUser.user_metadata?.full_name as string | undefined) ??
        (authUser.email ? authUser.email.split('@')[0] : 'Usuário'),
      avatarUrl: profile?.avatar_url ?? null,
      roles: roles.map(({ permissions: _p, ...rest }) => rest),
      permissions,
      subscriptionExpiresAt:
        sub && new Date(sub.expires_at) > new Date() ? sub.expires_at : null,
    };
  }

  async function authenticate(request: FastifyRequest): Promise<AuthUser | null> {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) return null;
    return loadUser(header.slice('Bearer '.length));
  }

  const requireUser: AuthHook = async (request, reply) => {
    const user = await authenticate(request);
    if (!user) {
      return reply.status(401).send({ error: 'Faça login para continuar.' });
    }
    request.user = user;
  };

  const requirePermission =
    (permission: string): AuthHook =>
    async (request, reply) => {
      const user = await authenticate(request);
      if (!user) {
        return reply.status(401).send({ error: 'Faça login para continuar.' });
      }
      if (!hasPermission(user, permission)) {
        return reply.status(403).send({ error: 'Você não tem permissão para fazer isso.' });
      }
      request.user = user;
    };

  fastify.decorate('requireUser', requireUser);
  fastify.decorate('requirePermission', requirePermission);
}

// Mesma compatibilidade ESM que você já usa no plugin do supabase
const plugin = typeof fp === 'function' ? fp(authPlugin) : (fp as any).default(authPlugin);

export default plugin;
