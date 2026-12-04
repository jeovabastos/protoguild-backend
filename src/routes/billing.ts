import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import Stripe from 'stripe';

const MAX_MEMBERS = 100;

type PlanKey = 'monthly' | 'yearly';

const PLAN_DEFS: Record<PlanKey, { name: string; days: number; envPrice: string }> = {
  monthly: { name: 'ProtoGuild - acesso mensal (31 dias)', days: 31, envPrice: 'PRICE_MONTHLY_CENTS' },
  yearly: { name: 'ProtoGuild - acesso anual (366 dias)', days: 366, envPrice: 'PRICE_YEARLY_CENTS' },
};

// Os preços vêm do ambiente (em centavos) e são lidos só quando necessários
function getPlan(key: PlanKey) {
  const def = PLAN_DEFS[key];
  const amount = Number.parseInt(process.env[def.envPrice] ?? '', 10);
  if (!Number.isInteger(amount) || amount < 100) {
    throw new Error(`${def.envPrice} ausente ou inválida (use o valor em centavos, ex.: 1990).`);
  }
  return { key, ...def, amount };
}

let stripeClient: Stripe | null = null;
function getStripe(): Stripe {
  if (!stripeClient) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) throw new Error('STRIPE_SECRET_KEY ausente.');
    stripeClient = new Stripe(key);
  }
  return stripeClient;
}

export default async function billingRoutes(app: FastifyInstance) {
  const f = app.withTypeProvider<ZodTypeProvider>();

  // Resolve o decorator só quando a requisição chega (o plugin de auth já carregou até lá)
  const requireUser = (request: FastifyRequest, reply: FastifyReply) => app.requireUser(request, reply);

  // -------------------------------------------------------------------
  // Planos (público) - o front usa para mostrar os preços
  // -------------------------------------------------------------------
  f.get('/api/billing/plans', async (request, reply) => {
    try {
      const plans = (['monthly', 'yearly'] as PlanKey[]).map((k) => {
        const p = getPlan(k);
        return { id: p.key, name: p.name, days: p.days, amount_cents: p.amount };
      });
      return reply.send(plans);
    } catch (err) {
      request.log.error(err);
      return reply.status(500).send({ error: 'Planos indisponíveis no momento.' });
    }
  });

  // -------------------------------------------------------------------
  // Cria a Checkout Session (Pix, pagamento único)
  // -------------------------------------------------------------------
  f.post('/api/billing/checkout', {
    preHandler: requireUser,
    schema: {
      body: z.object({ plan: z.enum(['monthly', 'yearly']) }),
    },
  }, async (request, reply) => {
    const user = request.user!;

    try {
      const plan = getPlan(request.body.plan);

      // Limite de membros: quem já é membro pode renovar mesmo com o fórum cheio
      const { data: ownSub } = await app.supabase
        .from('subscriptions')
        .select('expires_at')
        .eq('user_id', user.id)
        .maybeSingle();

      const hasActive = !!ownSub && new Date(ownSub.expires_at) > new Date();

      if (!hasActive) {
        const { count, error: countError } = await app.supabase
          .from('subscriptions')
          .select('user_id', { count: 'exact', head: true })
          .gt('expires_at', new Date().toISOString());

        if (countError) return reply.status(500).send({ error: countError.message });
        if ((count ?? 0) >= MAX_MEMBERS) {
          return reply.status(409).send({ error: `O fórum atingiu o limite de ${MAX_MEMBERS} membros.` });
        }
      }

      const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:5173';

      const session = await getStripe().checkout.sessions.create({
        mode: 'payment',
        allowed_payment_method_types: ['pix'],
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: 'brl',
              unit_amount: plan.amount,
              product_data: { name: plan.name },
            },
          },
        ],
        client_reference_id: user.id,
        customer_email: user.email ?? undefined,
        metadata: { user_id: user.id, plan: plan.key },
        payment_method_options: { pix: { expires_after_seconds: 3600 } }, // QR Code válido por 1h
        success_url: `${frontendUrl}/c/general?checkout=success`,
        cancel_url: `${frontendUrl}/c/general?checkout=cancel`,
      });

      return reply.send({ url: session.url });
    } catch (err) {
      request.log.error(err);
      return reply.status(502).send({ error: 'Não foi possível iniciar o pagamento. Tente novamente.' });
    }
  });

  // -------------------------------------------------------------------
  // Webhook do Stripe
  // Escopo isolado: aqui o corpo precisa chegar CRU (Buffer) para validar a assinatura,
  // sem afetar o parser JSON das demais rotas.
  // -------------------------------------------------------------------
  app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });

    scope.post('/api/webhooks/stripe', async (request, reply) => {
      const signature = request.headers['stripe-signature'];
      const secret = process.env.STRIPE_WEBHOOK_SECRET;

      if (typeof signature !== 'string' || !secret) {
        return reply.status(400).send({ error: 'Requisição inválida.' });
      }

      let event: Stripe.Event;
      try {
        event = getStripe().webhooks.constructEvent(request.body as Buffer, signature, secret);
      } catch (err) {
        request.log.warn(err, 'stripe webhook: assinatura inválida');
        return reply.status(400).send({ error: 'Assinatura inválida.' });
      }

      // Pix é assíncrono: libera quando a sessão estiver paga, em qualquer um dos dois eventos
      if (
        event.type === 'checkout.session.completed' ||
        event.type === 'checkout.session.async_payment_succeeded'
      ) {
        const session = event.data.object as Stripe.Checkout.Session;

        if (session.payment_status === 'paid') {
          const userId = session.metadata?.user_id;
          const planKey = session.metadata?.plan as PlanKey | undefined;

          if (!userId || !planKey || !PLAN_DEFS[planKey]) {
            request.log.error({ sessionId: session.id }, 'stripe webhook: metadata ausente');
            return reply.send({ received: true }); // 2xx para o Stripe não reenviar algo irrecuperável
          }

          const { data, error } = await app.supabase.rpc('fulfill_payment', {
            p_user_id: userId,
            p_provider_id: session.id,
            p_plan: planKey,
            p_amount_cents: session.amount_total ?? 0,
            p_days: PLAN_DEFS[planKey].days,
          });

          if (error) {
            request.log.error(error, 'stripe webhook: falha ao liberar acesso');
            return reply.status(500).send({ error: 'Falha ao processar.' }); // Stripe tenta de novo
          }

          request.log.info({ sessionId: session.id, firstDelivery: data }, 'stripe webhook: pagamento processado');
        }
      }

      return reply.send({ received: true });
    });
  });
}
