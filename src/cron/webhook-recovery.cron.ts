import prisma from '../libs/database.js';
import { webhookQueue } from '../queue/queue.js';
import { logger } from '../libs/winston.js';

const BATCH_SIZE = 100;
const STALE_AFTER_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 48 * 60 * 60 * 1000;

export async function runWebhookRecovery(): Promise<void> {
  const now = Date.now();
  const events = await prisma.webhookEvent.findMany({
    where: {
      status: 'RECEIVED',
      createdAt: {
        lt: new Date(now - STALE_AFTER_MS),
        gte: new Date(now - MAX_AGE_MS),
      },
    },
    orderBy: { createdAt: 'asc' },
    take: BATCH_SIZE,
    select: { id: true },
  });

  await Promise.all(
    events.map((event) =>
      webhookQueue.add('process-webhook', { webhookEventId: event.id }, { jobId: `wh_${event.id}` })
    )
  );

  logger.info('Webhook recovery enqueued stale events', { count: events.length });
}
