import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import {
  VerificationAutomationJobType,
  type VerificationAutomationJobPayload,
} from './verification-automation.constants';
import { VerificationAutomationProcessor } from './verification-automation.processor';
import { VerificationAutomationProducer } from './verification-automation.producer';

const SENDER = {
  connectionId: 'connection-1',
  phoneNumberId: 'merchant-phone',
  signupGeneration: 2,
};

function processor(send?: jest.Mock) {
  const deps: unknown[] = Array.from({ length: 15 }, () => ({}));
  return new VerificationAutomationProcessor(
    ...(deps as ConstructorParameters<typeof VerificationAutomationProcessor>),
    ...((send ? [{ send }] : []) as []),
  );
}

function job(data: Partial<VerificationAutomationJobPayload>) {
  return {
    id: 'job-1',
    name: VerificationAutomationJobType.DEPOSIT_REQUEST,
    data: {
      verificationId: 'ver-1',
      orgId: 'org-1',
      scheduledAt: '2026-12-03T10:00:00.000Z',
      ...data,
    },
  } as unknown as Job<VerificationAutomationJobPayload>;
}

describe('deposit request job', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('is queued once per cycle, due now and never retried', async () => {
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    await new VerificationAutomationProducer(
      queue as never,
    ).enqueueDepositRequest({
      verificationId: 'ver-1',
      orgId: 'org-1',
      confirmationCycle: 2,
      repliedAt: '2026-12-03T10:00:00.000Z',
      receivingSender: SENDER,
    });
    expect(queue.add).toHaveBeenCalledWith(
      VerificationAutomationJobType.DEPOSIT_REQUEST,
      expect.objectContaining({
        verificationId: 'ver-1',
        confirmationCycle: 2,
        reply: {
          repliedAt: '2026-12-03T10:00:00.000Z',
          intent: 'confirmed',
          receivingSender: SENDER,
        },
      }),
      expect.objectContaining({
        jobId: 'verification-ver-1-deposit-request-2',
        attempts: 1,
      }),
    );
    expect((queue.add.mock.calls[0] as unknown[])[2]).not.toHaveProperty(
      'delay',
    );
  });

  it('hands the job to the deposit service', async () => {
    const send = jest.fn().mockResolvedValue(undefined);
    await processor(send).process(
      job({
        confirmationCycle: 2,
        reply: {
          repliedAt: '2026-12-03T10:00:00.000Z',
          receivingSender: SENDER,
        },
      }),
    );
    expect(send).toHaveBeenCalledWith({
      verificationId: 'ver-1',
      orgId: 'org-1',
      confirmationCycle: 2,
      repliedAt: '2026-12-03T10:00:00.000Z',
      receivingSender: SENDER,
    });
  });

  it('completes without sending when the job is incomplete or unwired', async () => {
    const send = jest.fn();
    await processor(send).process(job({ reply: { repliedAt: 'x' } }));
    await processor().process(
      job({ confirmationCycle: 1, reply: { repliedAt: 'x' } }),
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('never throws, so BullMQ never retries the send', async () => {
    const send = jest.fn().mockRejectedValue(new Error('db down'));
    await expect(
      processor(send).process(
        job({ confirmationCycle: 1, reply: { repliedAt: 'x' } }),
      ),
    ).resolves.toBeUndefined();
  });
});
