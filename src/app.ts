import Fastify from 'fastify';
import { FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import { 
  serializerCompiler, 
  validatorCompiler, 
  ZodTypeProvider 
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import 'dotenv/config';
import supabasePlugin from './plugins/supabase.js';
import { extractOpenGraph } from './utils/scrapper.js';

export const app = Fastify().withTypeProvider<ZodTypeProvider>();

app.setValidatorCompiler(validatorCompiler);
app.setSerializerCompiler(serializerCompiler);

app.register(cors, { origin: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] });
app.register(supabasePlugin)

async function checkAdminAuth(request: FastifyRequest, reply: FastifyReply) {
  const authHeader = request.headers.authorization;
  const expectedToken = process.env.ADMIN_TOKEN;

  if (!expectedToken || !authHeader || authHeader !== `Bearer ${expectedToken}`) {
    // reply.status().send() combinado com return impede que a rota continue
    return reply.status(401).send({ 
      error: 'Acesso não autorizado. Apenas o administrador pode realizar alterações.' 
    });
  }
}

app.post('/api/login', {
  schema: {
    body: z.object({
      email: z.string().email(),
      password: z.string(),
    }),
  },
}, async (request, reply) => {
  const { email, password } = request.body;

  const validEmail = process.env.ADMIN_EMAIL;
  const validPassword = process.env.ADMIN_PASSWORD;
  const adminToken = process.env.ADMIN_TOKEN;

  if (email === validEmail && password === validPassword) {
    return reply.send({
      success: true,
      token: adminToken,
      user: { email: validEmail, role: 'admin' },
    });
  }

  return reply.status(401).send({ error: 'E-mail ou senha inválidos.' });
});

app.post('/api/posts', {
  preHandler: checkAdminAuth,
  schema: {
    body: z.object({
      content: z.string().min(1).max(2000),
      author_name: z.string().optional().default('Anônimo'),
      channel: z.string().default('general'),
      parent_id: z.string().uuid().optional(),
      og_url: z.string().url().nullable().optional(),
      og_title: z.string().nullable().optional(),
      og_description: z.string().nullable().optional(),
      og_image: z.string().url().nullable().optional(),
    }),
  },
}, async (request, reply) => {
  const { content, author_name, channel, parent_id, og_url, og_title, og_description, og_image } = request.body;

  const ogData = await extractOpenGraph(content);

  const {data: newPost, error} = await app.supabase
    .from('posts')
    .insert([
      {
        content,
        author_name,
        channel,
        parent_id: parent_id ?? null,
        og_url: ogData.og_url,
        og_title: ogData.og_title,
        og_description: ogData.og_description,
        og_image: ogData.og_image,
      }
    ])
    .select()
    .single();

    if(error){
      return reply.status(500).send({error: error.message})
    }

    return reply.status(201).send(newPost)
})

app.get('/api/posts', {
  schema: {
    querystring: z.object({
      channel: z.string().optional(),
    }),
  },
}, async (request, reply) => {
  const { channel } = request.query;

  // 1. Inicia a query buscando apenas posts principais (ignora comentários)
  let query = app.supabase
    .from('posts')
    .select('*')
    .is('parent_id', null)
    .order('created_at', { ascending: false });

  // 2. Se o frontend enviou um canal na URL (?channel=...), filtra por ele
  if (channel) {
    query = query.eq('channel', channel);
  }

  const { data: posts, error } = await query;

  if (error) {
    return reply.status(500).send({ error: error.message });
  }

  return reply.send(posts);
});

app.get('/api/posts/:id/comments', {
  schema: {
    params: z.object({
      id: z.string().uuid(),
    }),
  },
}, async (request, reply) => {
  const { id } = request.params;

  const { data: comments, error } = await app.supabase
    .from('posts')
    .select('*')
    .eq('parent_id', id)
    .order('created_at', { ascending: true }); // Comentários mais antigos primeiro (ordem cronológica)

  if (error) {
    return reply.status(500).send({ error: error.message });
  }

  return reply.send(comments);
});

// Editar o conteúdo de um post ou comentário
app.patch('/api/posts/:id', {
  preHandler: checkAdminAuth,
  schema: {
    params: z.object({
      id: z.string().uuid(),
    }),
    body: z.object({
      content: z.string().min(1).max(2000),
    }),
  },
}, async (request, reply) => {
  const { id } = request.params;
  const { content } = request.body;

  const { data: updatedPost, error } = await app.supabase
    .from('posts')
    .update({ content }) // 👈 Passa apenas o content
    .eq('id', id)
    .select()
    .single();

  if (error) {
    return reply.status(500).send({ error: error.message });
  }

  return reply.send(updatedPost);
});

app.delete('/api/posts/:id', {
  preHandler: checkAdminAuth,
  schema: {
    params: z.object({
      id: z.string().uuid()
    }),
  },
}, async (request, reply)=>{
  const {id} = request.params;

  const {error} = await app.supabase
    .from('posts')
    .delete()
    .eq('id', id)

  if(error){
    return reply.status(500).send({error: error.message})
  }

  return reply.status(204).send()
})

// app.listen({ port: 3333, host: '0.0.0.0' }).then(() => {
//   console.log('🚀 Backend em memória rodando em http://localhost:3333');
// });

export default app;