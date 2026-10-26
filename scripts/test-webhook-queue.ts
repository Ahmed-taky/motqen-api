import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import environment from '../src/configs/environment.js';
import prisma from '../src/libs/database.js';
import { webhookController, feeRuleRepository, paymobProvider } from '../src/state.js';
import { webhookQueue } from '../src/queue/queue.js';
import { webhookWorker } from '../src/workers/webhook.worker.js';
import { runWebhookRecovery } from '../src/cron/webhook-recovery.cron.js';
import type { PaymobWebhookPayload } from '../src/schemas/financial/payment.schema.js';

const TEST_PREFIX = `webhook-queue-${Date.now()}`;
const testIds = { users: [] as string[], orders: [] as string[] };
const results: Array<{ scenario: string; status: 'PASS' | 'FAIL'; evidence: string }> = [];

const app = express();
app.use(express.json());
app.post('/paymob', webhookController.handlePaymobWebhook);

function sign(payload: Record<string, any>): string {
  const obj = payload.obj;
  const safe = (value: unknown) => (value === null || value === undefined ? '' : String(value));
  const sourceData = obj.source_data ?? {};
  const fields = [
    obj.amount_cents,
    obj.created_at,
    obj.currency,
    obj.error_occured,
    obj.has_parent_transaction,
    obj.id,
    obj.integration_id,
    obj.is_3d_secure,
    obj.is_auth,
    obj.is_capture,
    obj.is_refunded,
    obj.is_standalone_payment,
    obj.is_voided,
    typeof obj.order === 'object' ? obj.order?.id : obj.order,
    obj.owner,
    obj.pending,
    sourceData.pan,
    sourceData.sub_type,
    sourceData.type,
    obj.success,
  ]
    .map(safe)
    .join('');

  return crypto.createHmac('sha512', environment.paymob.hmacSecret!).update(fields).digest('hex');
}

async function waitFor<T>(getValue: () => Promise<T | null>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await getValue();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function createOrder(finalPrice = 100) {
  const [location, subSpecialization] = await Promise.all([
    prisma.location.findFirst({ select: { id: true } }),
    prisma.subSpecialization.findFirst({ select: { id: true } }),
  ]);
  if (!location || !subSpecialization) {
    throw new Error('Development DB needs at least one Location and SubSpecialization.');
  }

  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const user = await prisma.user.create({
    data: {
      phoneNumber: `+201${String(Date.now()).slice(-9)}${Math.floor(Math.random() * 9)}`,
      firstName: TEST_PREFIX,
      middleName: 'queue',
      lastName: suffix,
    },
  });
  testIds.users.push(user.id);
  const clientProfile = await prisma.clientProfile.create({ data: { userId: user.id } });
  const order = await prisma.order.create({
    data: {
      title: TEST_PREFIX,
      description: 'Webhook queue integration test',
      clientProfileId: clientProfile.id,
      locationId: location.id,
      subSpecializationId: subSpecialization.id,
      orderStatus: 'PRICE_AGREED',
      finalPrice,
    },
  });
  testIds.orders.push(order.id);
  const specialReference = `${order.id}_${suffix}`;
  await prisma.paymentIntention.create({
    data: { orderId: order.id, specialReference, amount: BigInt(finalPrice * 100) },
  });
  return { order, specialReference };
}

function webhookPayload(
  providerEventId: string,
  specialReference: string,
  overrides: Partial<PaymobWebhookPayload['obj']> = {}
) {
  return {
    type: 'TRANSACTION',
    obj: {
      id: providerEventId,
      success: true,
      amount_cents: 10_000,
      currency: 'EGP',
      order: { id: `paymob-${providerEventId}`, merchant_order_id: specialReference },
      data: { txn_response_code: 'APPROVED', message: 'approved' },
      ...overrides,
    },
  } as PaymobWebhookPayload;
}

async function send(body: PaymobWebhookPayload, hmac = sign(body)): Promise<request.Response> {
  return request(app).post('/paymob').set('hmac', hmac).send(body);
}

async function eventFor(providerEventId: string) {
  return waitFor(async () => {
    return prisma.webhookEvent.findUnique({ where: { providerEventId } });
  });
}

async function run(name: string, scenario: () => Promise<string>) {
  try {
    results.push({ scenario: name, status: 'PASS', evidence: await scenario() });
  } catch (error) {
    results.push({
      scenario: name,
      status: 'FAIL',
      evidence: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
}

async function cleanUp(): Promise<void> {
  const payments = await prisma.payment.findMany({
    where: { orderId: { in: testIds.orders } },
    select: { id: true },
  });
  await prisma.activityLog.deleteMany({
    where: {
      OR: [
        { entityId: { startsWith: TEST_PREFIX } },
        { entityId: { in: [...testIds.orders, ...payments.map((payment) => payment.id)] } },
      ],
    },
  });
  await prisma.paymentAttempt.deleteMany({ where: { orderId: { in: testIds.orders } } });
  await prisma.escrowHold.deleteMany({ where: { orderId: { in: testIds.orders } } });
  await prisma.payment.deleteMany({ where: { orderId: { in: testIds.orders } } });
  await prisma.paymentIntention.deleteMany({ where: { orderId: { in: testIds.orders } } });
  await prisma.webhookEvent.deleteMany({ where: { providerEventId: { startsWith: TEST_PREFIX } } });
  await prisma.order.deleteMany({ where: { id: { in: testIds.orders } } });
  await prisma.user.deleteMany({ where: { id: { in: testIds.users } } });
}

const originalQueueAdd = webhookQueue.add.bind(webhookQueue);
const originalFindActive = feeRuleRepository.findActive.bind(feeRuleRepository);
const originalInitiateRefund = paymobProvider.initiateRefund.bind(paymobProvider);

async function main(): Promise<void> {
  if (environment.nodeEnv !== 'development') {
    throw new Error('This script only runs with NODE_ENV=development.');
  }
  if (!process.env.DATABASE_URL?.includes('motqen')) {
    throw new Error('This script requires the configured Motqen development database.');
  }
  if (!environment.paymob.hmacSecret) {
    throw new Error('PAYMOB_HMAC_SECRET must be configured.');
  }
  await prisma.$connect();
  if (!(await feeRuleRepository.findActive())) {
    throw new Error('Development DB needs an active fee rule for payment webhook tests.');
  }

  // Keep retries fast in this script only; production queue defaults remain 5 seconds.
  webhookQueue.add = ((name: string, data: any, options: any = {}) =>
    originalQueueAdd(name, data, {
      attempts: 3,
      backoff: { type: 'fixed', delay: 50 },
      ...options,
    })) as typeof webhookQueue.add;

  await run('a. valid payment', async () => {
    const { order, specialReference } = await createOrder();
    const providerEventId = `${TEST_PREFIX}-valid`;
    assert.equal((await send(webhookPayload(providerEventId, specialReference))).status, 200);
    const event = await eventFor(providerEventId);
    await waitFor(async () =>
      (await prisma.webhookEvent.findUnique({ where: { id: event.id } }))?.status === 'PROCESSED'
        ? true
        : null
    );
    const [paidOrder, payments, escrows, processedEvent] = await Promise.all([
      prisma.order.findUniqueOrThrow({ where: { id: order.id } }),
      prisma.payment.count({ where: { orderId: order.id } }),
      prisma.escrowHold.count({ where: { orderId: order.id } }),
      prisma.webhookEvent.findUniqueOrThrow({ where: { id: event.id } }),
    ]);
    assert.equal(paidOrder.orderStatus, 'PAID');
    assert.equal(payments, 1);
    assert.equal(escrows, 1);
    assert.equal(processedEvent.status, 'PROCESSED');
    return '200; order PAID; payment=1; escrow=1; event=PROCESSED';
  });

  await run('b. concurrent and sequential duplicate', async () => {
    const { order, specialReference } = await createOrder();
    const body = webhookPayload(`${TEST_PREFIX}-duplicate`, specialReference);
    const [first, second] = await Promise.all([send(body), send(body)]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const third = await send(body);
    assert.equal(third.status, 200);
    await waitFor(async () =>
      (await prisma.payment.count({ where: { orderId: order.id } })) === 1 ? true : null
    );
    assert.equal(await prisma.escrowHold.count({ where: { orderId: order.id } }), 1);
    return `responses=${first.status}/${second.status}/${third.text || third.status}; payment=1; escrow=1`;
  });

  await run('c. invalid signature', async () => {
    const { order, specialReference } = await createOrder();
    const providerEventId = `${TEST_PREFIX}-bad-hmac`;
    const response = await send(
      webhookPayload(providerEventId, specialReference),
      'not-a-valid-signature'
    );
    assert.equal(response.status, 403);
    assert.equal(await prisma.webhookEvent.count({ where: { providerEventId } }), 0);
    return '403; webhookEvent rows=0';
  });

  await run('d. missing obj.id', async () => {
    const { specialReference } = await createOrder();
    const response = await send(
      {
        type: 'TRANSACTION',
        obj: { order: { id: 'missing-id', merchant_order_id: specialReference } },
      } as PaymobWebhookPayload,
      'bad'
    );
    assert.equal(response.status, 400);
    assert.equal(
      await prisma.webhookEvent.count({
        where: {
          rawPayload: { path: ['obj', 'order', 'merchant_order_id'], equals: specialReference },
        },
      }),
      0
    );
    return '400; matching webhookEvent rows=0';
  });

  await run('e. amount mismatch', async () => {
    const { order, specialReference } = await createOrder();
    const providerEventId = `${TEST_PREFIX}-amount`;
    const response = await send(
      webhookPayload(providerEventId, specialReference, { amount_cents: 9_999 })
    );
    assert.equal(response.status, 200);
    const event = await eventFor(providerEventId);
    await waitFor(async () =>
      (await prisma.webhookEvent.findUnique({ where: { id: event.id } }))?.status === 'FAILED'
        ? true
        : null
    );
    const [unchanged, job] = await Promise.all([
      prisma.order.findUniqueOrThrow({ where: { id: order.id } }),
      webhookQueue.getJob(`wh_${event.id}`),
    ]);
    assert.equal(unchanged.orderStatus, 'PRICE_AGREED');
    assert.equal(job?.attemptsMade, 1);
    return 'event FAILED (AMOUNT_MISMATCH); order PRICE_AGREED; attempts=1';
  });

  await run('f. unsuccessful payment', async () => {
    const { order, specialReference } = await createOrder();
    const providerEventId = `${TEST_PREFIX}-unsuccessful`;
    const response = await send(
      webhookPayload(providerEventId, specialReference, { success: false })
    );
    assert.equal(response.status, 200);
    const event = await eventFor(providerEventId);
    await waitFor(async () =>
      (await prisma.webhookEvent.findUnique({ where: { id: event.id } }))?.status === 'PROCESSED'
        ? true
        : null
    );
    const [attempts, unchanged, job] = await Promise.all([
      prisma.paymentAttempt.count({ where: { webhookEventId: event.id } }),
      prisma.order.findUniqueOrThrow({ where: { id: order.id } }),
      webhookQueue.getJob(`wh_${event.id}`),
    ]);
    assert.equal(attempts, 1);
    assert.equal(unchanged.orderStatus, 'PRICE_AGREED');
    assert.equal(job?.attemptsMade, 1);
    return 'attempt=1; event PROCESSED; order unchanged; attempts=1';
  });

  await run('g. transient fee-rule failure', async () => {
    const { order, specialReference } = await createOrder();
    let calls = 0;
    feeRuleRepository.findActive = (async () => {
      calls += 1;
      if (calls <= 2) throw new Error('transient fee rule lookup failure');
      return originalFindActive();
    }) as typeof feeRuleRepository.findActive;
    const providerEventId = `${TEST_PREFIX}-transient`;
    try {
      assert.equal((await send(webhookPayload(providerEventId, specialReference))).status, 200);
      const event = await eventFor(providerEventId);
      await waitFor(async () =>
        (await prisma.webhookEvent.findUnique({ where: { id: event.id } }))?.status === 'PROCESSED'
          ? true
          : null
      );
      const job = await webhookQueue.getJob(`wh_${event.id}`);
      assert.equal(calls, 3);
      assert.equal(job?.attemptsMade, 3);
      assert.equal(await prisma.payment.count({ where: { orderId: order.id } }), 1);
      return 'fee lookup calls=3; BullMQ attempts=3; payment=1';
    } finally {
      feeRuleRepository.findActive = originalFindActive;
    }
  });

  await run('h. enqueue failure and recovery', async () => {
    const { order, specialReference } = await createOrder();
    const providerEventId = `${TEST_PREFIX}-recovery`;
    webhookQueue.add = (async () => {
      throw new Error('simulated enqueue outage');
    }) as typeof webhookQueue.add;
    try {
      assert.equal((await send(webhookPayload(providerEventId, specialReference))).status, 500);
    } finally {
      webhookQueue.add = ((name: string, data: any, options: any = {}) =>
        originalQueueAdd(name, data, {
          attempts: 3,
          backoff: { type: 'fixed', delay: 50 },
          ...options,
        })) as typeof webhookQueue.add;
    }
    const event = await eventFor(providerEventId);
    assert.equal(event.status, 'RECEIVED');
    await prisma.webhookEvent.update({
      where: { id: event.id },
      data: { createdAt: new Date(Date.now() - 6 * 60 * 1000) },
    });
    await runWebhookRecovery();
    await waitFor(async () =>
      (await prisma.webhookEvent.findUnique({ where: { id: event.id } }))?.status === 'PROCESSED'
        ? true
        : null
    );
    assert.equal(await prisma.payment.count({ where: { orderId: order.id } }), 1);
    return 'initial 500 and RECEIVED; recovery enqueued; event PROCESSED; payment=1';
  });

  await run('i. refund/void ignored', async () => {
    const { order, specialReference } = await createOrder();
    const providerEventId = `${TEST_PREFIX}-void`;
    assert.equal(
      (await send(webhookPayload(providerEventId, specialReference, { is_voided: true }))).status,
      200
    );
    const event = await eventFor(providerEventId);
    assert.equal(
      (await prisma.webhookEvent.findUniqueOrThrow({ where: { id: event.id } })).status,
      'SKIPPED'
    );
    assert.equal(await prisma.payment.count({ where: { orderId: order.id } }), 0);
    assert.equal(await webhookQueue.getJob(`wh_${event.id}`), null);
    return '200; event SKIPPED; no job; payment=0';
  });

  await run('j. duplicate payment refund', async () => {
    const { order, specialReference } = await createOrder();
    const existingEvent = await prisma.webhookEvent.create({
      data: {
        providerEventId: `${TEST_PREFIX}-existing-payment`,
        provider: 'PAYMOB',
        eventType: 'TRANSACTION',
        status: 'PROCESSED',
        rawPayload: {},
      },
    });
    await prisma.payment.create({
      data: {
        orderId: order.id,
        webhookEventId: existingEvent.id,
        idempotencyKey: `${TEST_PREFIX}-payment-key`,
        externalReferenceId: 'original-payment',
        amount: 10_000n,
        currency: 'EGP',
      },
    });
    await prisma.order.update({ where: { id: order.id }, data: { orderStatus: 'PAID' } });
    await prisma.paymentIntention.update({ where: { specialReference }, data: { isPaid: true } });
    let refundCalls = 0;
    paymobProvider.initiateRefund = (async () => {
      refundCalls += 1;
      return { success: true, refundId: 'test-refund' };
    }) as typeof paymobProvider.initiateRefund;
    const providerEventId = `${TEST_PREFIX}-duplicate-payment`;
    try {
      assert.equal((await send(webhookPayload(providerEventId, specialReference))).status, 200);
      const event = await eventFor(providerEventId);
      await waitFor(async () =>
        (await prisma.webhookEvent.findUnique({ where: { id: event.id } }))?.status === 'FAILED'
          ? true
          : null
      );
      assert.equal(refundCalls, 1);
      assert.equal((await webhookQueue.getJob(`wh_${event.id}`))?.attemptsMade, 1);
      return 'event FAILED/DUPLICATE_PAYMENT; refund calls=1; attempts=1';
    } finally {
      paymobProvider.initiateRefund = originalInitiateRefund;
    }
  });
}

try {
  await main();
} catch (error) {
  results.push({
    scenario: 'test setup',
    status: 'FAIL',
    evidence: error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
} finally {
  webhookQueue.add = originalQueueAdd as typeof webhookQueue.add;
  feeRuleRepository.findActive = originalFindActive;
  paymobProvider.initiateRefund = originalInitiateRefund;
  await cleanUp().catch((error) => console.error('Cleanup failed:', error));
  await Promise.all([webhookWorker.close(), webhookQueue.close(), prisma.$disconnect()]).catch(
    (error) => {
      results.push({
        scenario: 'connection shutdown',
        status: 'FAIL',
        evidence: error instanceof Error ? (error.stack ?? error.message) : String(error),
      });
    }
  );
  console.table(results);
}

if (results.some((result) => result.status === 'FAIL')) process.exitCode = 1;
