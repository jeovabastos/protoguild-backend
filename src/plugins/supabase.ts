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
  const supabaseKey = process.env.SUPABASE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    throw new Error('SUPABASE_URL e SUPABASE_KEY são obrigatórias nas variáveis de ambiente.');
  }

  const supabase = createClient(supabaseUrl, supabaseKey);

  // Decora a instância do Fastify com o cliente do Supabase
  fastify.decorate('supabase', supabase);
}

// export default fp(supabasePlugin);

// Extrai a função corretamente para compatibilidade ESM
const plugin = typeof fp === 'function' ? fp(supabasePlugin) : (fp as any).default(supabasePlugin);

export default plugin;