import { ChangeRequestTemplatesService } from './change-request-templates.service';
import {
  authoredTemplate,
  seededTemplateRegistry,
} from '../../shared/messaging/testing/seeded-template-registry';
import {
  FEATURE_OFF_SENDER,
  type ResolvedSender,
} from '../../shared/ports/sender-resolver.port';
import { CHANGE_BUTTON_LABELS } from '../../shared/messaging/change-request-messaging';
import { toSelectedTemplate } from '../../shared/messaging/template-selector';

function setup() {
  const bases = (['ar', 'en', 'ur', 'es', 'fr', 'tr'] as const).map(
    (language) =>
      authoredTemplate(language, 'standard', {
        isDefault: true,
        isActive: true,
        reviewStatus: 'approved',
        category: 'utility',
        lastSyncedAt: '2026-11-15T00:00:00.000Z',
      }),
  );
  const siblings = bases.map((base) => ({
    ...base,
    key: base.key + '_change',
    isDefault: false,
    changeRequestOfKey: base.key,
    components: {
      body: 'Synthetic order',
      buttons: [
        { kind: 'quick_reply' as const, text: base.preview.confirmButton },
        { kind: 'quick_reply' as const, text: base.preview.cancelButton },
        {
          kind: 'quick_reply' as const,
          text: CHANGE_BUTTON_LABELS[base.language],
        },
      ],
    },
  }));
  const rows = () => [...bases, ...siblings].map((row) => ({ ...row }));
  const persisted = {
    findAll: jest.fn().mockImplementation(() => Promise.resolve(rows())),
    findImageTwins: jest.fn().mockResolvedValue([]),
    findChangeRequestScope: jest
      .fn()
      .mockImplementation((baseKey: string) =>
        Promise.resolve(
          rows().filter(
            (row) => row.key === baseKey || row.changeRequestOfKey === baseKey,
          ),
        ),
      ),
    findImageTwinsInChangeRequestScope: jest.fn().mockResolvedValue([]),
  };
  const senders = { resolve: jest.fn().mockResolvedValue(FEATURE_OFF_SENDER) };
  const connectionTemplates = {
    findForSend: jest.fn().mockResolvedValue({
      status: 'approved',
      category: 'utility',
      lastSyncedAt: '2026-11-15T00:00:00.000Z',
    }),
  };
  const service = new ChangeRequestTemplatesService(
    seededTemplateRegistry(bases),
    senders,
    connectionTemplates as never,
    persisted as never,
  );
  const integration = (orgId = 'org-a') =>
    ({
      orgId,
      defaultLanguage: 'auto',
      codTemplateArAuto: false,
      followUpEnabled: false,
      logoHeaderEnabled: false,
    }) as never;
  return {
    bases,
    siblings,
    persisted,
    senders,
    connectionTemplates,
    service,
    integration,
  };
}

async function flush() {
  for (let index = 0; index < 25; index++) await Promise.resolve();
}

describe('request-scoped readiness reads', () => {
  it('reads each base template once, never the whole catalog, and re-reads after an approval changes', async () => {
    const f = setup();
    const keys = f.bases.map((base) => base.key);
    const first = await f.service.readiness(f.integration());
    expect(first.ready).toBe(true);
    expect(first.variants.map((row) => row.language)).toEqual([
      'ar',
      'en',
      'ur',
      'es',
      'fr',
      'tr',
    ]);
    expect(f.persisted.findAll).not.toHaveBeenCalled();
    expect(f.persisted.findImageTwins).not.toHaveBeenCalled();
    expect(
      f.persisted.findChangeRequestScope.mock.calls
        .map(([key]) => key as string)
        .sort(),
    ).toEqual([...keys].sort());
    expect(
      f.persisted.findImageTwinsInChangeRequestScope,
    ).not.toHaveBeenCalled();
    f.siblings[0].isActive = false;
    const second = await f.service.readiness(f.integration());
    expect(second.ready).toBe(false);
    expect(second.variants[0].ready).toBe(false);
    expect(f.persisted.findChangeRequestScope).toHaveBeenCalledTimes(12);
    expect(
      f.persisted.findImageTwinsInChangeRequestScope,
    ).not.toHaveBeenCalled();
  });

  it('reads each branded variant once when a usable banner exists', async () => {
    const f = setup();
    const store = Object.assign(f.integration(), {
      logoHeaderEnabled: true,
      logoBannerUrl: 'https://example.com/logo.png',
    });
    await f.service.readiness(store);
    expect(
      f.persisted.findImageTwinsInChangeRequestScope,
    ).toHaveBeenCalledTimes(6);
  });

  it('bounds sender reads to four and preserves output order when they finish out of order', async () => {
    const f = setup();
    let active = 0;
    let maximum = 0;
    const release: (() => void)[] = [];
    f.senders.resolve.mockImplementation(() => {
      active++;
      maximum = Math.max(maximum, active);
      return new Promise<ResolvedSender>((resolve) =>
        release.push(() => {
          active--;
          resolve(FEATURE_OFF_SENDER);
        }),
      );
    });
    const result = f.service.readiness(f.integration());
    await flush();
    expect(f.senders.resolve).toHaveBeenCalledTimes(4);
    release
      .splice(0)
      .reverse()
      .forEach((resolve) => resolve());
    await flush();
    expect(f.senders.resolve).toHaveBeenCalledTimes(6);
    release
      .splice(0)
      .reverse()
      .forEach((resolve) => resolve());
    expect((await result).variants.map((row) => row.language)).toEqual([
      'ar',
      'en',
      'ur',
      'es',
      'fr',
      'tr',
    ]);
    expect(maximum).toBe(4);
  });

  it('does not retain a failed read for the next evaluation', async () => {
    const f = setup();
    f.persisted.findChangeRequestScope.mockRejectedValueOnce(
      new Error('synthetic unavailable'),
    );
    await expect(f.service.readiness(f.integration())).rejects.toThrow(
      'synthetic unavailable',
    );
    expect((await f.service.readiness(f.integration())).ready).toBe(true);
  });

  it('keeps merchant connection approvals scoped to their organization during concurrent reads', async () => {
    const f = setup();
    f.senders.resolve.mockImplementation(({ orgId }: { orgId: string }) =>
      Promise.resolve({
        kind: 'merchant_own',
        reason: 'own_number',
        connectionId: `connection-${orgId}`,
        units: 1,
      }),
    );
    f.connectionTemplates.findForSend.mockImplementation(
      (orgId: string, connectionId: string) => {
        expect(connectionId).toBe(`connection-${orgId}`);
        return Promise.resolve({
          status: orgId === 'org-a' ? 'approved' : 'paused',
          category: 'utility',
          lastSyncedAt: '2026-11-15T00:00:00.000Z',
        });
      },
    );
    const [first, second] = await Promise.all([
      f.service.readiness(f.integration('org-a')),
      f.service.readiness(f.integration('org-b')),
    ]);
    expect(first.ready).toBe(true);
    expect(second.ready).toBe(false);
    expect(f.persisted.findChangeRequestScope).toHaveBeenCalledTimes(12);
    expect(
      f.persisted.findImageTwinsInChangeRequestScope,
    ).not.toHaveBeenCalled();
  });

  it('keeps send-time selection fresh between individual sends', async () => {
    const f = setup();
    const base = toSelectedTemplate(f.bases[0]);
    expect(
      (await f.service.selectVariant(base, f.integration(), FEATURE_OFF_SENDER))
        .ready,
    ).toBe(true);
    f.siblings[0].isActive = false;
    expect(
      (await f.service.selectVariant(base, f.integration(), FEATURE_OFF_SENDER))
        .ready,
    ).toBe(false);
    expect(f.persisted.findChangeRequestScope).toHaveBeenCalledTimes(2);
    expect(f.persisted.findChangeRequestScope).toHaveBeenCalledWith(
      f.bases[0].key,
    );
    expect(f.persisted.findAll).not.toHaveBeenCalled();
  });

  it('reads the whole catalog only for a selection without a registry key', async () => {
    const f = setup();
    const base = { ...toSelectedTemplate(f.bases[0]), registryKey: undefined };
    await f.service.selectVariant(base, f.integration(), FEATURE_OFF_SENDER);
    expect(f.persisted.findChangeRequestScope).not.toHaveBeenCalled();
    expect(f.persisted.findAll).toHaveBeenCalledTimes(1);
  });
});
