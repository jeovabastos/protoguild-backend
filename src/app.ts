import Fastify from 'fastify';
import cors from '@fastify/cors';
import {
  serializerCompiler,
  validatorCompiler,
  ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import 'dotenv/config';
import billingRoutes from './routes/billing.js';
import supabasePlugin from './plugins/supabase.js';
import authPlugin, { hasPermission } from './plugins/auth.js';
import { extractOpenGraph } from './utils/scrapper.js';

export const app = Fastify().withTypeProvider<ZodTypeProvider>();

app.setValidatorCompiler(validatorCompiler);
app.setSerializerCompiler(serializerCompiler);

app.register(cors, { origin: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] });
app.register(supabasePlugin);
app.register(authPlugin); // depende do supabasePlugin (registrado antes)
app.register(billingRoutes);

// Resolve o decorator no momento da requisição (o plugin ainda não carregou aqui)
const requireUser: typeof app.requireUser = (request, reply) => app.requireUser(request, reply);

// ---------------------------------------------------------------------
// Usuário logado
// ---------------------------------------------------------------------
app.get('/api/me', { preHandler: requireUser }, async (request, reply) => {
  const user = request.user!;
  return reply.send({
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    roles: user.roles,
    permissions: user.permissions,
    subscriptionExpiresAt: user.subscriptionExpiresAt,
  });
});

// ---------------------------------------------------------------------
// Leitura pública
// ---------------------------------------------------------------------
app.get('/api/posts', {
  schema: {
    querystring: z.object({
      channel: z.string().optional(),
    }),
  },
}, async (request, reply) => {
  const { channel } = request.query;

  // Apenas posts principais (ignora comentários)
  let query = app.supabase
    .from('posts')
    .select('*')
    .is('parent_id', null)
    .order('created_at', { ascending: false });

  if (channel) {
    query = query.eq('channel', channel);
  }

  const { data: posts, error } = await query;

  if (error) {
    return reply.status(500).send({ error: error.message });
  }

  return reply.send(posts);
});

// Post único (necessário para abrir links diretos /c/:channel/p/:id)
app.get('/api/posts/:id', {
  schema: {
    params: z.object({ id: z.string().uuid() }),
  },
}, async (request, reply) => {
  const { id } = request.params;

  const { data, error } = await app.supabase
    .from('posts')
    .select('*')
    .eq('id', id)
    .maybeSingle();

  if (error) return reply.status(500).send({ error: error.message });
  if (!data) return reply.status(404).send({ error: 'Post não encontrado.' });

  return reply.send(data);
});

app.get('/api/posts/:id/comments', {
  schema: {
    params: z.object({ id: z.string().uuid() }),
  },
}, async (request, reply) => {
  const { id } = request.params;

  const { data: comments, error } = await app.supabase
    .from('posts')
    .select('*')
    .eq('parent_id', id)
    .order('created_at', { ascending: true });

  if (error) {
    return reply.status(500).send({ error: error.message });
  }

  return reply.send(comments);
});

// ---------------------------------------------------------------------
// Escrita (exige login + permissão do cargo)
// ---------------------------------------------------------------------
app.post('/api/posts', {
  preHandler: requireUser,
  schema: {
    body: z.object({
      content: z.string().min(1).max(2000),
      channel: z.string().default('general'),
      parent_id: z.string().uuid().optional(),
    }),
  },
}, async (request, reply) => {
  const user = request.user!;
  const { content, parent_id } = request.body;
  let channel = request.body.channel;

  if (parent_id) {
    // Comentário
    if (!hasPermission(user, 'comment.create')) {
      return reply.status(403).send({ error: 'Apenas membros podem comentar.' });
    }

    const { data: parent, error: parentError } = await app.supabase
      .from('posts')
      .select('id, channel, parent_id')
      .eq('id', parent_id)
      .maybeSingle();

    if (parentError) return reply.status(500).send({ error: parentError.message });
    if (!parent) return reply.status(404).send({ error: 'Post original não encontrado.' });
    if (parent.parent_id) {
      return reply.status(400).send({ error: 'Não é possível responder a um comentário.' });
    }

    channel = parent.channel; // comentário sempre herda o canal do post
  } else if (!hasPermission(user, 'post.create')) {
    return reply.status(403).send({ error: 'Apenas membros podem criar posts.' });
  }

  const ogData = await extractOpenGraph(content);

  const { data: newPost, error } = await app.supabase
    .from('posts')
    .insert([
      {
        content,
        channel,
        parent_id: parent_id ?? null,
        author_id: user.id,
        author_name: user.displayName, // vem do perfil, não do cliente
        og_url: ogData.og_url,
        og_title: ogData.og_title,
        og_description: ogData.og_description,
        og_image: ogData.og_image,
      },
    ])
    .select()
    .single();

  if (error) {
    return reply.status(500).send({ error: error.message });
  }

  return reply.status(201).send(newPost);
});

app.patch('/api/posts/:id', {
  preHandler: requireUser,
  schema: {
    params: z.object({ id: z.string().uuid() }),
    body: z.object({ content: z.string().min(1).max(2000) }),
  },
}, async (request, reply) => {
  const user = request.user!;
  const { id } = request.params;
  const { content } = request.body;

  const { data: post, error: fetchError } = await app.supabase
    .from('posts')
    .select('id, author_id')
    .eq('id', id)
    .maybeSingle();

  if (fetchError) return reply.status(500).send({ error: fetchError.message });
  if (!post) return reply.status(404).send({ error: 'Post não encontrado.' });

  const isOwner = post.author_id === user.id;
  const allowed =
    hasPermission(user, 'post.edit_any') || (isOwner && hasPermission(user, 'post.edit_own'));

  if (!allowed) {
    return reply.status(403).send({ error: 'Você não pode editar esta publicação.' });
  }

  // Recalcula o preview de link, já que o conteúdo mudou
  const ogData = await extractOpenGraph(content);

  const { data: updatedPost, error } = await app.supabase
    .from('posts')
    .update({
      content,
      og_url: ogData.og_url,
      og_title: ogData.og_title,
      og_description: ogData.og_description,
      og_image: ogData.og_image,
    })
    .eq('id', id)
    .select()
    .single();

  if (error) {
    return reply.status(500).send({ error: error.message });
  }

  return reply.send(updatedPost);
});

app.delete('/api/posts/:id', {
  preHandler: requireUser,
  schema: {
    params: z.object({ id: z.string().uuid() }),
  },
}, async (request, reply) => {
  const user = request.user!;
  const { id } = request.params;

  const { data: post, error: fetchError } = await app.supabase
    .from('posts')
    .select('id, author_id')
    .eq('id', id)
    .maybeSingle();

  if (fetchError) return reply.status(500).send({ error: fetchError.message });
  if (!post) return reply.status(404).send({ error: 'Post não encontrado.' });

  const isOwner = post.author_id === user.id;
  const allowed =
    hasPermission(user, 'post.delete_any') || (isOwner && hasPermission(user, 'post.delete_own'));

  if (!allowed) {
    return reply.status(403).send({ error: 'Você não pode excluir esta publicação.' });
  }

  // Apaga os comentários do post antes (caso não exista ON DELETE CASCADE na tabela)
  await app.supabase.from('posts').delete().eq('parent_id', id);

  const { error } = await app.supabase.from('posts').delete().eq('id', id);

  if (error) {
    return reply.status(500).send({ error: error.message });
  }

  return reply.status(204).send();
});

export default app;
