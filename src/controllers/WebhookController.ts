import { Request, Response } from 'express';
import { IPaymentProvider } from '../providers/interfaces/IPaymentProvider.js';
import { PaymobWebhookPayload, paymobWebhookSchema } from '../schemas/financial/payment.schema.js';
import { webhookEventRepository } from '../state.js';
import { webhookQueue } from '../queue/queue.js';
import { logger } from '../libs/winston.js';

export class WebhookController {
  constructor(private readonly paymentProvider: IPaymentProvider) {}

  public handlePaymobWebhook = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = req.body as PaymobWebhookPayload;
      const providerEventId = body?.obj?.id;
      if (providerEventId === undefined || providerEventId === null) {
        res.status(400).json({ error: 'Missing transaction id' });
        return;
      }

      const hmacHeader = req.query.hmac || req.headers['hmac'] || '';
      const rawBody = JSON.stringify(body);

      if (!this.paymentProvider.verifyWebhookSignature(rawBody, String(hmacHeader))) {
        logger.warn('Rejected Paymob webhook with invalid HMAC', {
          providerEventId: String(providerEventId),
        });
        res.status(403).json({ error: 'Unauthorized' });
        return;
      }

      const parsed = paymobWebhookSchema.safeParse(req.body);
      const webhookEvent = await webhookEventRepository.create({
        providerEventId: String(providerEventId),
        provider: 'PAYMOB',
        eventType: 'TRANSACTION',
        status: parsed.success ? 'RECEIVED' : 'FAILED',
        rawPayload: body,
        failureReason: parsed.success ? undefined : 'INVALID_SHAPE',
      });
      const event = webhookEvent.event!;

      if (!parsed.success) {
        await webhookEventRepository.update(event.id, {
          status: 'FAILED',
          failureReason: 'INVALID_SHAPE',
        });
        res.status(200).send('Invalid shape');
        return;
      }

      if (
        !webhookEvent.created &&
        (event.status === 'PROCESSED' || event.status === 'DUPLICATE' || event.status === 'SKIPPED')
      ) {
        res.status(200).send('DUPLICATED');
        return;
      }

      if (parsed.data.obj.is_refunded === true || parsed.data.obj.is_voided === true) {
        await webhookEventRepository.update(event.id, {
          status: 'SKIPPED',
          processedAt: new Date(),
        });
        logger.info('Ignored Paymob refund/void webhook', {
          providerEventId: String(providerEventId),
        });
        res.status(200).json({ status: 'success' });
        return;
      }

      try {
        await webhookQueue.add(
          'process-webhook',
          { webhookEventId: event.id },
          { jobId: `wh_${event.id}` }
        );
      } catch (error) {
        logger.error('Failed to enqueue Paymob webhook', {
          webhookEventId: event.id,
          providerEventId: String(providerEventId),
          error: error instanceof Error ? error.message : error,
        });
        res.status(500).json({ error: 'Failed to queue webhook' });
        return;
      }

      res.status(200).json({ status: 'success' });
    } catch (e) {
      logger.error('Error accepting Paymob webhook', {
        error: e instanceof Error ? e.message : e,
        stack: e instanceof Error ? e.stack : undefined,
      });
      if (!res.headersSent) res.status(500).json({ error: 'Webhook intake failed' });
    }
  };
}
