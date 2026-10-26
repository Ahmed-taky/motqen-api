import { UnrecoverableError, Worker } from 'bullmq';
import type { WebhookJob } from '../queue/queue.js';
import { connection } from '../queue/connection.js';
import { paymentService, webhookEventRepository } from '../state.js';
import { PaymobWebhookPayload } from '../schemas/financial/payment.schema.js';
import { WebhookProcessingError } from '../errors/WebHookError.js';
import { logger } from '../libs/winston.js';

export const webhookWorker = new Worker<WebhookJob>(
  'webhooks',
  async (job) => {
    const event = await webhookEventRepository.findById(job.data.webhookEventId);
    if (!event || ['PROCESSED', 'DUPLICATE', 'SKIPPED'].includes(event.status)) return;

    try {
      await paymentService.processWebhook(event.rawPayload as PaymobWebhookPayload, event.id);
    } catch (error) {
      if (error instanceof WebhookProcessingError && !error.retryable) {
        throw new UnrecoverableError(error.message);
      }
      throw error;
    }
  },
  {
    connection,
    concurrency: 3,
  }
);

webhookWorker.on('failed', (job, error) => {
  const attemptsMade = job?.attemptsMade ?? 0;
  const maxAttempts = job?.opts.attempts ?? 1;
  const context = {
    jobId: job?.id,
    webhookEventId: job?.data.webhookEventId,
    attemptsMade,
    maxAttempts,
    error: error instanceof Error ? error.message : error,
    stack: error instanceof Error ? error.stack : undefined,
  };

  if (attemptsMade >= maxAttempts || error instanceof UnrecoverableError) {
    logger.error('Webhook job failed permanently', context);
  } else {
    logger.warn('Webhook job failed, will retry', context);
  }
});

webhookWorker.on('error', (error) => {
  logger.error('Webhook worker error', {
    error: error instanceof Error ? error.message : error,
    stack: error instanceof Error ? error.stack : undefined,
  });
});
