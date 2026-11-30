import { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

// Tipagem global do Fastify para reconhecer o decorator .supabase
declare module 'fastify' {
  interface FastifyInstance {
    supabase: SupabaseClient;
  }
}

async function supabasePlugin(fastify: FastifyInstance) {
  const supabaseUrl = process.env.SUPABASE_URL;
  // IMPORTANTE: aqui deve ser a chave service_role (nunca a anon, nunca no front)
  const supabaseKey = process.env.SUPABASE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    throw new Error('SUPABASE_URL e SUPABASE_KEY são obrigatórias nas variáveis de ambiente.');
  }

  // No servidor não há sessão para guardar nem token para renovar
  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  fastify.decorate('supabase', supabase);
}

// Extrai a função corretamente para compatibilidade ESM
const plugin = typeof fp === 'function' ? fp(supabasePlugin) : (fp as any).default(supabasePlugin);

export default plugin;
