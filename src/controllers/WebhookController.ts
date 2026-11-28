import { PaymentService, WebhookIntakeResult } from '../services/financial/PaymentService.js';
import { PaymobWebhookPayload } from '../schemas/financial/payment.schema.js';
import { asyncHandler } from '../types/asyncHandler.js';
import SuccessResponse from '../responses/successResponse.js';

export class WebhookController {
  constructor(private readonly paymentService: PaymentService) {}

  public handlePaymobWebhook = asyncHandler(async (req, res): Promise<void> => {
    const outcome = await this.paymentService.receiveWebhook(
      req.body as PaymobWebhookPayload,
      String(req.query.hmac || req.headers['hmac'] || '')
    );

    const outcomeMessages: Record<WebhookIntakeResult, string> = {
      ACCEPTED: 'Webhook accepted',
      DUPLICATE: 'Duplicate webhook already processed',
      INVALID_SHAPE: 'Invalid webhook shape',
      SKIPPED: 'Refund/void webhook ignored',
    };

    new SuccessResponse(outcomeMessages[outcome]).send(res);
  });
}
