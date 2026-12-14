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
  const review = jest.fn().mockResolvedValue({ reviewToken: 'signed-review' });
  const submitProductEdit = jest.fn().mockResolvedValue({ state: 'pending' });
  const identity = { submissionId: randomUUID(), revision: 'a'.repeat(64) };
  const variant = { lineId: 'shirt', variantId: 'large' };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [CustomerOrderEditorController],
      providers: [
        {
          provide: CustomerOrderEditorService,
          useValue: { submit, review, submitProductEdit },
        },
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

  it('accepts the same strict product draft at review and confirmation', async () => {
    const draft = {
      revision: identity.revision,
      variants: [],
      removals: ['gid://shopify/LineItem/1'],
      additions: [{ variantId: 'gid://shopify/ProductVariant/2', quantity: 1 }],
    };
    const productPost = (action: string, body: object) =>
      request(app.getHttpServer())
        .post(`/api/customer-order-edit/${action}`)
        .set('Authorization', 'Bearer synthetic-link')
        .send(body);
    await productPost('review', draft).expect(200);
    expect(review).toHaveBeenCalledWith('synthetic-link', draft);
    await productPost('confirm', {
      ...draft,
      submissionId: identity.submissionId,
    }).expect(400);
    await productPost('confirm', {
      ...draft,
      submissionId: identity.submissionId,
      reviewToken: 'signed-review',
    }).expect(200);
    expect(submitProductEdit).toHaveBeenCalledWith(
      'synthetic-link',
      identity.submissionId,
      draft,
      'signed-review',
    );
    await productPost('review', { ...draft, total: '0.01' }).expect(400);
    await productPost('review', {
      ...draft,
      additions: [{ ...draft.additions[0], quantity: 0 }],
    }).expect(400);
  });
});
