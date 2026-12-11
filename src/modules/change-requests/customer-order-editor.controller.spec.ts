import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CustomerOrderEditorController } from './customer-order-editor.controller';
import { CustomerOrderEditorService } from './customer-order-editor.service';

describe('customer order editor submission', () => {
  let app: INestApplication<Server>;
  const submit = jest.fn().mockResolvedValue({ state: 'confirmed' });
  const identity = { submissionId: randomUUID(), revision: 'a'.repeat(64) };
  const variant = { lineId: 'shirt', variantId: 'large' };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [CustomerOrderEditorController],
      providers: [
        { provide: CustomerOrderEditorService, useValue: { submit } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true }),
    );
    await app.init();
  });

  afterAll(() => app.close());

  beforeEach(() => submit.mockClear());

  function post(body: object) {
    return request(app.getHttpServer())
      .post('/api/customer-order-edit/submit')
      .set('Authorization', 'Bearer synthetic-link')
      .send(body);
  }

  it.each([{ variants: [variant] }, { variants: [] }])(
    'passes a variant-only submission %j',
    async ({ variants }) => {
      await post({ ...identity, variants }).expect(200);
      expect(submit).toHaveBeenCalledWith(
        'synthetic-link',
        identity.submissionId,
        {
          revision: identity.revision,
          variants,
        },
      );
    },
  );

  it.each([
    { variants: [variant], delivery: { street: 'Example Street' } },
    { variants: [variant], phone: '01000000000' },
    { variants: [{ ...variant, quantity: 9 }] },
    {},
  ])(
    'rejects a submission outside the variant contract %j',
    async (changes) => {
      await post({ ...identity, ...changes }).expect(400);
      expect(submit).not.toHaveBeenCalled();
    },
  );
});
